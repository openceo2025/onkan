/**
 * 音程検出ラボの画面制御（T-603 baseline）。
 *
 * この層がやること:
 * - 一度のマイク許可のまま、17半音の昇順出題を最後まで回す。
 * - detector.js の onEvent / onFrame を購読して core.js へ渡す。
 * - JSONL / CSV を端末へ保存する。
 *
 * この層がやらないこと:
 * - 期待音を detector / engine へ渡すこと。期待音は core.js の採点側だけが持つ。
 * - attack 時刻、timing grade、PCM 録音、WAV export（すべて T-605）。
 */
(function () {
  "use strict";

  var core = window.OnkanPitchLabCore;
  var detector = window.onkanPitchDetector;

  // 検出後に自動で次の音へ進むまでの待ち時間。
  // 直後の retrigger と減衰を同じ take に収め、次の take が前の音の尾を拾わないようにする。
  var AUTO_ADVANCE_SETTLE_MS = 800;
  var EVENT_LOG_LIMIT = 40;

  var els = {};
  var state = {
    session: null,
    running: false,
    saved: false,
    autoAdvance: true,
    autoAdvanceTimer: null,
    unsubscribeEvent: null,
    unsubscribeFrame: null,
    unsubscribeAttack: null,
    unsubscribePitch: null,
    recording: false,
    recordedAudio: null,
    eventLog: []
  };

  function q(id) {
    return document.getElementById(id);
  }

  function setText(node, value) {
    if (node) node.textContent = value === null || value === undefined || value === "" ? "-" : String(value);
  }

  function setNotice(message, kind) {
    if (!els.notice) return;
    els.notice.textContent = message || "";
    els.notice.className = "lab-notice" + (kind ? " " + kind : "");
  }

  function fixed(value, digits) {
    return typeof value === "number" && isFinite(value) ? value.toFixed(digits) : "-";
  }

  // ---- 五線譜 ----

  var LETTER_STEPS = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 };
  // 五線の下から E4 G4 B4 D5 F5。E4 を基準に 1 度あたり 10px。
  var STAFF_LINE_Y = [140, 120, 100, 80, 60];
  var E4_DIATONIC = 4 * 7 + LETTER_STEPS.E;
  var NOTE_X = 216;

  function diatonicStep(noteName) {
    var match = /^([A-G])(#?)(-?\d+)$/.exec(noteName || "");
    if (!match) return null;
    var position = Number(match[3]) * 7 + LETTER_STEPS[match[1]];
    return { step: position - E4_DIATONIC, sharp: match[2] === "#" };
  }

  function renderStaff(noteName) {
    if (!els.staff) return;
    var parsed = diatonicStep(noteName);
    var parts = [];
    parts.push('<svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid meet" role="img">');
    parts.push('<text class="treble-clef" x="16" y="152">𝄞</text>');
    for (var i = 0; i < STAFF_LINE_Y.length; i += 1) {
      parts.push('<line class="staff-line" x1="76" x2="304" y1="' + STAFF_LINE_Y[i] + '" y2="' + STAFF_LINE_Y[i] + '" />');
    }

    if (parsed) {
      var y = 140 - parsed.step * 10;
      // 五線の下へ出た音には加線を引く（C4 以下）。
      for (var below = -2; below >= parsed.step; below -= 2) {
        var ledgerY = 140 - below * 10;
        parts.push('<line class="ledger-line" x1="' + (NOTE_X - 26) + '" x2="' + (NOTE_X + 26) + '" y1="' + ledgerY + '" y2="' + ledgerY + '" />');
      }
      // 第3線(B4)より下なら符幹を上向きにする。
      if (parsed.step < 4) {
        parts.push('<line class="note-stem" x1="' + (NOTE_X + 14) + '" x2="' + (NOTE_X + 14) + '" y1="' + y + '" y2="' + (y - 58) + '" />');
      } else {
        parts.push('<line class="note-stem" x1="' + (NOTE_X - 14) + '" x2="' + (NOTE_X - 14) + '" y1="' + y + '" y2="' + (y + 58) + '" />');
      }
      if (parsed.sharp) {
        parts.push('<text class="note-accidental" x="' + (NOTE_X - 62) + '" y="' + (y + 12) + '">♯</text>');
      }
      parts.push('<ellipse class="note-head" cx="' + NOTE_X + '" cy="' + y + '" rx="15" ry="10.5" transform="rotate(-16 ' + NOTE_X + ' ' + y + ')" />');
    }

    parts.push("</svg>");
    els.staff.innerHTML = parts.join("");
  }

  // ---- 出題表示 ----

  function renderTrial() {
    if (!state.session) return;
    var progress = state.session.getProgress();

    if (progress.finished) {
      renderStaff(null);
      setText(els.targetNote, "完了");
      setText(els.instruction, "全 " + progress.total + " 問が終わりました。保存してください。");
      setText(els.progress, progress.total + " / " + progress.total);
      setText(els.sessionStatus, state.saved ? "保存済み" : "完了");
      return;
    }

    renderStaff(progress.expected_note);
    setText(els.targetNote, progress.expected_note);
    setText(els.instruction, progress.expected_note + " を1回弾いてください。");
    setText(els.progress, progress.position + " / " + progress.total + "、" + progress.repeat + "周目");
    setText(els.sessionStatus, state.running ? "評価中" : "未開始");
  }

  function resetPitchCard() {
    els.pitchCard.className = "lab-card";
    setText(els.pitchState, "待機");
    setText(els.pitchRaw, null);
    setText(els.pitchEffective, null);
    setText(els.pitchFrequency, null);
    setText(els.pitchCandidateMargin, null);
    setText(els.pitchOctaveMargin, null);
    setText(els.pitchLatency, null);
  }

  var RESULT_LABEL = {
    exact: "正解",
    octave_error: "オクターブ誤り",
    other_error: "別の音",
    ambiguous: "判定保留",
    no_output: "無出力",
    clipped: "入力大（clipped）",
    out_of_range: "音域外",
    invalid: "無効"
  };

  function renderPitchCard(take) {
    els.pitchCard.className = "lab-card result-" + take.result;
    setText(els.pitchState, RESULT_LABEL[take.result] || take.result);
    setText(els.pitchRaw, take.raw_detected_note);
    setText(els.pitchEffective, take.effective_detected_note);
    setText(els.pitchFrequency, take.frequency_hz === null ? null : fixed(take.frequency_hz, 1) + " Hz");
    setText(els.pitchCandidateMargin, fixed(take.candidate_margin, 3));
    setText(els.pitchOctaveMargin, fixed(take.octave_margin, 3));
    setText(els.pitchLatency, take.prompt_to_pitch_ms === null ? null : fixed(take.prompt_to_pitch_ms, 0) + " ms");
  }

  function renderScore() {
    if (!state.session) return;
    var summary = state.session.getSummary();
    setText(els.scoreScored, summary.primary_scored);
    setText(els.scoreExact, summary.exact_recall === null ? null : (summary.exact_recall * 100).toFixed(1) + "%");
    setText(els.scoreOctave, summary.counts.octave_error);
    setText(els.scoreOther, summary.counts.other_error);
    setText(els.scoreCoverage, summary.coverage === null ? null : (summary.coverage * 100).toFixed(1) + "%");
    setText(
      els.scoreWorst,
      summary.worst_group ? summary.worst_group.expected_note + " " + (summary.worst_group.exact_recall * 100).toFixed(0) + "%" : null
    );
  }

  function pushEventLog(line) {
    state.eventLog.unshift(line);
    if (state.eventLog.length > EVENT_LOG_LIMIT) state.eventLog.pop();
    if (!els.eventLog) return;
    els.eventLog.innerHTML = state.eventLog.map(function (entry) {
      return "<li>" + entry.replace(/[<>&]/g, function (ch) {
        return ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : "&amp;";
      }) + "</li>";
    }).join("");
  }

  // ---- take の確定と前進 ----

  function clearAutoAdvance() {
    if (state.autoAdvanceTimer) {
      window.clearTimeout(state.autoAdvanceTimer);
      state.autoAdvanceTimer = null;
    }
  }

  function advance() {
    clearAutoAdvance();
    if (!state.session || state.session.isFinished()) return;
    var take = state.session.commitTake();
    if (take) {
      renderPitchCard(take);
      pushEventLog(take.trial_id + " " + take.expected_note + " -> " + (take.raw_detected_note || "-") + " [" + take.result + "]");
    }
    state.session.next();
    state.saved = false;
    beginNextTake();
    renderScore();
    renderTrial();
  }

  function beginNextTake() {
    if (!state.session || state.session.isFinished()) return;
    state.session.beginTake(now());
  }

  function now() {
    return window.performance && window.performance.now ? window.performance.now() : Date.now();
  }

  // ---- 検出器の購読 ----

  function handleEvent(event) {
    if (!state.session || !state.running || state.session.isFinished()) return;
    pushEventLog(fixed(event.timestamp_ms, 0) + "ms " + event.type + " " + (event.raw_note || "-") + (event.answerable ? "" : " (rejected)"));

    var draft = state.session.observeEvent(event);
    if (!draft || !draft.pitch_event) return;
    if (draft.pitch_event !== event) return;

    // 最初の pitch が来た時点でカードを更新し、落ち着いてから確定する。
    els.pitchCard.className = "lab-card";
    setText(els.pitchState, "解析中");
    setText(els.pitchRaw, event.raw_note);
    setText(els.pitchEffective, event.effective_note);

    if (!state.autoAdvance) return;
    clearAutoAdvance();
    state.autoAdvanceTimer = window.setTimeout(advance, AUTO_ADVANCE_SETTLE_MS);
  }

  // 第1段。音名を持たないので、ここでは時刻だけを見せる。
  function handleAttack(attack) {
    if (!state.session || !state.running || state.session.isFinished()) return;
    pushEventLog(fixed(attack.timestamp_ms, 0) + "ms attack #" + attack.attack_id);
    state.session.observeAttack(attack);
    els.attackCard.className = "lab-card";
    setText(els.attackState, attack.clipping ? "入力大" : "検出");
    setText(els.attackId, attack.attack_id);
    setText(els.attackTime, fixed(attack.timestamp_ms, 1) + " ms");
    setText(els.attackToPitch, null);
  }

  // 第2段。attack_id で第1段と結ぶ terminal pitch。
  function handleTerminalPitch(pitch) {
    if (!state.session || !state.running || state.session.isFinished()) return;
    pushEventLog(
      fixed(pitch.timestamp_ms, 0) + "ms pitch #" + pitch.attack_id + " " +
      pitch.status + " " + (pitch.raw_note || "-") + " " + fixed(pitch.latency_ms, 0) + "ms"
    );
    state.session.observeTerminalPitch(pitch);
    setText(els.attackToPitch, fixed(pitch.latency_ms, 1) + " ms");
    if (pitch.status !== "resolved") {
      setText(els.attackState, "確定できず（" + (pitch.reject_reason || pitch.status) + "）");
    }
  }

  function handleFrame(frame) {
    if (!state.session || !state.running) return;
    if (!state.session.isFinished()) state.session.observeFrame(frame);

    setText(els.diagState, frame.state);
    setText(els.diagReject, frame.reject_reason);
    setText(els.diagRms, fixed(frame.rms, 5));
    setText(els.diagNoiseFloor, fixed(frame.noise_floor, 5));
    setText(els.diagStartGate, fixed(frame.start_gate, 5));
    setText(
      els.diagRunnerUp,
      frame.runner_up_frequency_hz ? fixed(frame.runner_up_frequency_hz, 1) + " Hz / " + fixed(frame.runner_up_score, 3) : null
    );

    els.calibrationState.textContent = "校正: " + (frame.calibrating ? "調整中" : "利用可能");
    els.calibrationState.className = "chip " + (frame.calibrating ? "chip-warn" : "chip-ok");
  }

  // ---- セッション ----

  function readContext() {
    var distance = parseFloat(els.distance.value);
    return {
      instrument: els.instrument.value.trim(),
      timbre: els.timbre.value.trim(),
      dynamics: els.dynamics.value.trim(),
      distance_m: isFinite(distance) ? distance : null,
      environment: els.environment.value.trim(),
      device_label: els.deviceLabel.value.trim()
    };
  }

  function startSession() {
    clearAutoAdvance();
    var octave = Number(els.octave.value) || 0;
    var tuning = detector.setTuning({ octave: octave });

    state.session = core.createSession({
      mode: els.mode.value,
      // capability は detector が実際に開始できた経路をそのまま写す。ここで昇格させない。
      capability: detector.getCapability ? detector.getCapability() : { mode: "legacy_pitch_only" },
      context: readContext(),
      tuning: { octave: tuning.octave, sensitivity: tuning.sensitivity, note_length: tuning.noteLength },
      browser: {
        user_agent: navigator.userAgent,
        secure_context: !!window.isSecureContext,
        screen: { width: window.screen.width, height: window.screen.height, dpr: window.devicePixelRatio || 1 }
      },
      audio: audioMetadata()
    });
    state.saved = false;
    state.eventLog = [];

    if (!state.session.getSessionRecord().comparable) {
      setNotice("オクターブ補正が0以外です。このセッションは正式KPIへ入れられません。", "");
    }
    beginNextTake();
    resetPitchCard();
    renderScore();
    renderTrial();
  }

  function audioMetadata() {
    var status = detector.getStatus();
    return {
      sample_rate: window.sharedAudioContext ? window.sharedAudioContext.sampleRate : null,
      track_settings: status.inputSettings || {},
      requested_constraints: {
        channelCount: 1,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      }
    };
  }

  // ---- マイク ----

  function startMic() {
    setNotice("マイクを初期化しています…");
    els.micToggle.disabled = true;

    // 診断購読は core が作る設定だけで行う。期待音は一切渡さない。
    var options = core.buildDetectorOptions({ frameIntervalMs: 100 });
    detector.setDiagnostics(options.diagnostics);
    detector.attachVisualizer(els.eq, null);

    return detector.init().then(function (ready) {
      els.micToggle.disabled = false;
      if (!ready) {
        setNotice("マイクを開始できませんでした。", "error");
        return;
      }
      state.running = true;
      state.unsubscribeEvent = detector.onEvent(handleEvent);
      state.unsubscribeFrame = detector.onFrame(handleFrame);
      if (detector.onAttack) state.unsubscribeAttack = detector.onAttack(handleAttack);
      if (detector.onPitch) state.unsubscribePitch = detector.onPitch(handleTerminalPitch);
      renderCapability();
      els.micToggle.textContent = "停止";
      setNotice(detector.getInputNotice());
      describeInputDevice();
      startSession();
    }).catch(function (err) {
      els.micToggle.disabled = false;
      setNotice(err.message, "error");
    });
  }

  function describeInputDevice() {
    var settings = detector.getStatus().inputSettings;
    if (!settings || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      setText(els.inputDevice, "device: -");
      return;
    }
    navigator.mediaDevices.enumerateDevices().then(function (devices) {
      var match = devices.filter(function (device) {
        return device.kind === "audioinput" && device.deviceId === settings.deviceId;
      })[0];
      els.inputDevice.textContent = "device: " + ((match && match.label) || settings.deviceId || "unknown");
    }).catch(function () {
      setText(els.inputDevice, "device: -");
    });
  }

  // capability は detector が実際に開始できた経路をそのまま出す。
  // full でないときは、タイミングを測っていないことを画面上で隠さない。
  function renderCapability() {
    var capability = detector.getCapability ? detector.getCapability() : null;
    var twoStage = !!(capability && capability.twoStage);
    els.capabilityMode.textContent = "capability: " + (capability ? capability.mode : "-");
    els.capabilityMode.className = "chip " + (twoStage ? "chip-ok" : "chip-warn");
    if (els.recordAudio) els.recordAudio.disabled = !twoStage;
    if (els.exportWav) els.exportWav.disabled = true;
    if (els.attackCard) els.attackCard.className = twoStage ? "lab-card" : "lab-card lab-card-disabled";
    if (!twoStage) {
      setText(els.attackState, "利用不可");
      if (capability && capability.message) setNotice(capability.message, "error");
    } else {
      setText(els.attackState, "待機");
    }
  }

  function toggleRecording() {
    if (!detector.startRecording || !detector.stopRecording) return;
    if (!state.recording) {
      if (!detector.startRecording()) {
        setNotice("録音を開始できませんでした。二段階検出が有効な場合のみ録音できます。", "error");
        return;
      }
      state.recording = true;
      els.recordAudio.textContent = "録音停止";
      els.exportWav.disabled = true;
      setNotice("録音中です。生PCMのまま保持し、加工はしません。");
      return;
    }
    state.recording = false;
    els.recordAudio.textContent = "録音開始";
    els.recordAudio.disabled = true;
    detector.stopRecording().then(function (recorded) {
      els.recordAudio.disabled = false;
      if (!recorded || !recorded.samples.length) {
        setNotice("録音データがありませんでした。", "error");
        return;
      }
      state.recordedAudio = recorded;
      els.exportWav.disabled = false;
      setNotice(
        "録音を保持しました: " + (recorded.samples.length / recorded.sampleRate).toFixed(1) + "秒" +
        (recorded.truncated ? "（上限で打ち切り）" : "") + "。WAV保存できます。"
      );
    }).catch(function (err) {
      els.recordAudio.disabled = false;
      setNotice(err.message, "error");
    });
  }

  function exportWav() {
    if (!state.recordedAudio || !state.session) return;
    var recorded = state.recordedAudio;
    var buffer = core.encodeWav(recorded.samples, recorded.sampleRate);
    var name = core.buildRecordingFileName(state.session.getSessionRecord(), recorded.sampleRate);
    download(name, buffer, "audio/wav");
    setNotice("WAVを保存しました: " + name);
  }

  function stopMic() {
    clearAutoAdvance();
    state.running = false;
    if (state.unsubscribeEvent) state.unsubscribeEvent();
    if (state.unsubscribeFrame) state.unsubscribeFrame();
    if (state.unsubscribeAttack) state.unsubscribeAttack();
    if (state.unsubscribePitch) state.unsubscribePitch();
    state.unsubscribeEvent = null;
    state.unsubscribeFrame = null;
    state.unsubscribeAttack = null;
    state.unsubscribePitch = null;
    state.recording = false;
    els.micToggle.textContent = "マイク開始";
    setText(els.sessionStatus, state.saved ? "保存済み" : "停止");
    els.calibrationState.textContent = "校正: -";
    els.calibrationState.className = "chip";
    return detector.stop();
  }

  // ---- 保存 ----

  function download(filename, content, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function saveSession() {
    if (!state.session) return;
    var verdict = core.validateSession(state.session);
    if (!verdict.valid) {
      setNotice("記録の検証に失敗しました: " + verdict.errors.join(" / "), "error");
      return;
    }
    var id = state.session.getSessionRecord().session_id;
    download("pitch-lab-" + id + ".jsonl", state.session.toJsonl(), "application/x-ndjson");
    download("pitch-lab-" + id + ".csv", state.session.toCsv(), "text/csv");
    state.saved = true;
    setText(els.sessionStatus, "保存済み");
    setNotice("JSONLとCSVを保存しました。");
  }

  // ---- 操作 ----

  function commitWith(action) {
    if (!state.session || state.session.isFinished()) return;
    clearAutoAdvance();
    var take = action();
    if (take) {
      renderPitchCard(take);
      pushEventLog(take.trial_id + " " + take.expected_note + " -> " + take.result + (take.invalid_reason ? " (" + take.invalid_reason + ")" : ""));
    }
    state.session.next();
    state.saved = false;
    beginNextTake();
    renderScore();
    renderTrial();
  }

  function bindControls() {
    els.micToggle.addEventListener("click", function () {
      if (state.running) stopMic(); else startMic();
    });

    els.next.addEventListener("click", advance);
    els.noOutput.addEventListener("click", function () {
      commitWith(function () { return state.session.markNoOutput(); });
    });
    els.invalid.addEventListener("click", function () {
      var reason = window.prompt("無効理由: " + core.INVALID_REASONS.join(" / "), "wrong_key_pressed");
      if (reason === null) return;
      commitWith(function () { return state.session.markInvalid(reason); });
    });
    els.retry.addEventListener("click", function () {
      if (!state.session) return;
      clearAutoAdvance();
      state.session.retry();
      resetPitchCard();
      setNotice("同じ音の診断takeを開始しました。確定済みの結果は置き換えません。");
    });
    els.undo.addEventListener("click", function () {
      if (!state.session) return;
      clearAutoAdvance();
      var undone = state.session.undo();
      state.session.beginTake(now());
      resetPitchCard();
      setNotice(undone ? "未確定の操作を戻しました。" : "確定済みのtakeは戻せません。");
    });
    els.save.addEventListener("click", saveSession);
    els.recordAudio.addEventListener("click", toggleRecording);
    els.exportWav.addEventListener("click", exportWav);

    els.settingsToggle.addEventListener("click", function () {
      var open = els.settings.hidden;
      els.settings.hidden = !open;
      els.settingsToggle.setAttribute("aria-expanded", String(open));
    });
    els.settingsClose.addEventListener("click", function () {
      els.settings.hidden = true;
      els.settingsToggle.setAttribute("aria-expanded", "false");
    });
    els.settingsApply.addEventListener("click", function () {
      els.settings.hidden = true;
      els.settingsToggle.setAttribute("aria-expanded", "false");
      startSession();
      setNotice("新しい条件でセッションを作り直しました。");
    });
    els.autoAdvance.addEventListener("change", function () {
      state.autoAdvance = els.autoAdvance.checked;
    });

    document.addEventListener("keydown", function (ev) {
      var tag = ev.target && ev.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      var key = ev.key.toLowerCase();
      if (ev.code === "Space" || key === " ") { ev.preventDefault(); advance(); return; }
      if (key === "r") { ev.preventDefault(); els.retry.click(); return; }
      if (key === "n") { ev.preventDefault(); els.noOutput.click(); return; }
      if (key === "x") { ev.preventDefault(); els.invalid.click(); return; }
      if (key === "u") { ev.preventDefault(); els.undo.click(); }
    });

    window.addEventListener("beforeunload", function (ev) {
      if (!state.session || state.saved || !state.session.getTakes().length) return;
      ev.preventDefault();
      ev.returnValue = "";
    });
  }

  function init() {
    els = {
      micToggle: q("lab-mic-toggle"),
      sessionStatus: q("lab-session-status"),
      progress: q("lab-progress"),
      settingsToggle: q("lab-settings-toggle"),
      calibrationState: q("lab-calibration-state"),
      secureContext: q("lab-secure-context"),
      inputDevice: q("lab-input-device"),
      capabilityMode: q("lab-capability-mode"),
      notice: q("lab-notice"),
      staff: q("lab-target-staff"),
      targetNote: q("lab-target-note"),
      instruction: q("lab-instruction"),
      attackCard: q("lab-attack-card"),
      attackState: q("lab-attack-state"),
      attackId: q("lab-attack-id"),
      attackTime: q("lab-attack-time"),
      attackToPitch: q("lab-attack-to-pitch"),
      pitchCard: q("lab-pitch-card"),
      pitchState: q("lab-pitch-state"),
      pitchRaw: q("lab-pitch-raw"),
      pitchEffective: q("lab-pitch-effective"),
      pitchFrequency: q("lab-pitch-frequency"),
      pitchCandidateMargin: q("lab-pitch-candidate-margin"),
      pitchOctaveMargin: q("lab-pitch-octave-margin"),
      pitchLatency: q("lab-pitch-latency"),
      scoreScored: q("lab-score-scored"),
      scoreExact: q("lab-score-exact"),
      scoreOctave: q("lab-score-octave"),
      scoreOther: q("lab-score-other"),
      scoreCoverage: q("lab-score-coverage"),
      scoreWorst: q("lab-score-worst"),
      eq: q("lab-eq"),
      diagState: q("lab-diag-state"),
      diagReject: q("lab-diag-reject"),
      diagRms: q("lab-diag-rms"),
      diagNoiseFloor: q("lab-diag-noise-floor"),
      diagStartGate: q("lab-diag-start-gate"),
      diagRunnerUp: q("lab-diag-runner-up"),
      eventLog: q("lab-event-log"),
      next: q("lab-next"),
      retry: q("lab-retry"),
      noOutput: q("lab-no-output"),
      invalid: q("lab-invalid"),
      undo: q("lab-undo"),
      save: q("lab-save"),
      recordAudio: q("lab-record-audio"),
      exportWav: q("lab-export-wav"),
      settings: q("lab-settings"),
      settingsApply: q("lab-settings-apply"),
      settingsClose: q("lab-settings-close"),
      mode: q("lab-mode"),
      instrument: q("lab-instrument"),
      timbre: q("lab-timbre"),
      dynamics: q("lab-dynamics"),
      distance: q("lab-distance"),
      environment: q("lab-environment"),
      deviceLabel: q("lab-device-label"),
      octave: q("lab-octave"),
      autoAdvance: q("lab-auto-advance")
    };

    var secure = !!window.isSecureContext;
    els.secureContext.textContent = "context: " + (secure ? "secure" : "insecure");
    els.secureContext.className = "chip " + (secure ? "chip-ok" : "chip-bad");
    if (!secure) {
      els.micToggle.disabled = true;
      setNotice("HTTPSまたはlocalhostで開いてください。npm run dev:https で起動できます。", "error");
    }

    var tuning = detector.getTuning();
    els.octave.value = String(tuning.octave);
    els.autoAdvance.checked = state.autoAdvance;

    bindControls();
    startSession();
    resetPitchCard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
