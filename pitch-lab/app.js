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
    recordBudgetSeconds: 0,
    recordStartedAt: 0,
    recordTimer: null,
    // 実測中は端末に触らないので、画面が消えると出題が読めなくなる。
    wakeLock: null,
    // マイク開始・条件設定・キャリブレーションの間に出題が進んでしまうと、
    // その分の take が演奏なしで消費される。明示的に開始するまで観測しない。
    armed: false,
    // T-608: 直近の環境キャリブレーション結果。現在の MediaStream にしか属さない。
    calibrationResult: null,
    // T-608 実装順5: quick の収録と結果。永続化せず、セッション終了で捨てる。
    quickRun: null,
    quickResult: null,
    // T-608 実装順8: full 収録と holdout 蓄積。snapshot に raw 音声は入らない。
    fullRun: null,
    fullProfile: null,
    holdoutCollector: null,
    holdoutStep: null,
    holdoutIndex: 0,
    holdoutAdoption: null,
    profileStore: null,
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
    setText(els.sessionStatus, !state.running ? "未開始" : (state.armed ? "評価中" : "待機"));
  }

  function resetAttackCard() {
    if (!els.attackCard) return;
    els.attackCard.className = "lab-card";
    setText(els.attackState, "待機");
    setText(els.attackId, null);
    setText(els.attackTime, null);
    setText(els.attackToPitch, null);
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
    if (!state.armed) return;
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
    if (!state.armed) return;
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
    if (!state.armed) return;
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
    // 開始前は観測だけ止め、表示は続ける。校正チップやレベルはマイク開始直後から要る。
    if (state.armed && !state.session.isFinished()) state.session.observeFrame(frame);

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

  // 出題を開始する。ここを押すまで、打鍵も物音も take へ入らない。
  function armSession() {
    startSession();
    state.armed = true;
    renderPrimaryButton();
    renderTrial();
    setNotice("");
  }

  function disarmSession() {
    state.armed = false;
    clearAutoAdvance();
    renderPrimaryButton();
  }

  function renderPrimaryButton() {
    if (!els.next) return;
    els.next.innerHTML = state.armed
      ? '次へ <kbd>Space</kbd>'
      : 'テスト開始 <kbd>Space</kbd>';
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

  // ---- 画面のスリープ抑止 ----
  //
  // 出題ループは端末に触らずに進むので、放っておくと画面が消えて出題が見えなくなる。
  // 取得できない端末でも計測自体は続くので、失敗しても診断ログに残すだけにする。

  function requestWakeLock() {
    if (state.wakeLock) return;
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") {
      pushEventLog("wake lock 非対応の端末です");
      return;
    }
    navigator.wakeLock.request("screen").then(function (sentinel) {
      state.wakeLock = sentinel;
      sentinel.addEventListener("release", function () { state.wakeLock = null; });
    }).catch(function (err) {
      pushEventLog("wake lock 取得失敗: " + err.message);
    });
  }

  function releaseWakeLock() {
    if (!state.wakeLock) return;
    var sentinel = state.wakeLock;
    state.wakeLock = null;
    if (typeof sentinel.release === "function") sentinel.release().catch(function () {});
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
      requestWakeLock();
      els.micToggle.textContent = "停止";
      setNotice(detector.getInputNotice());
      describeInputDevice();
      startSession();
      disarmSession();
      renderTrial();
      setNotice("録音するならここで録音開始を押し、そのあと「テスト開始」を押してください。");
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

  // 録音上限に静かに到達すると、スイープの後半だけ音が無い WAV ができる。
  // 残り時間をボタンへ出し、切れる前に気づけるようにする。
  function renderRecordingClock() {
    if (!state.recording) return;
    var remaining = Math.max(0, state.recordBudgetSeconds - (Date.now() - state.recordStartedAt) / 1000);
    var minutes = Math.floor(remaining / 60);
    var seconds = Math.floor(remaining % 60);
    els.recordAudio.textContent = "■ " + minutes + ":" + (seconds < 10 ? "0" : "") + seconds;
    els.recordAudio.className = "btn btn-mini btn-recording" + (remaining <= 30 ? " btn-recording-low" : "");
  }

  function stopRecordingClock() {
    if (state.recordTimer) {
      window.clearInterval(state.recordTimer);
      state.recordTimer = null;
    }
    els.recordAudio.className = "btn btn-ghost btn-mini";
  }

  function toggleRecording() {
    if (!detector.startRecording || !detector.stopRecording) return;
    if (!state.recording) {
      var trials = state.session ? state.session.getSequence().length : 0;
      var budget = core.recordingBudgetSeconds(trials);
      if (!detector.startRecording(budget)) {
        setNotice("録音を開始できませんでした。二段階検出が有効な場合のみ録音できます。", "error");
        return;
      }
      state.recording = true;
      state.recordBudgetSeconds = budget;
      state.recordStartedAt = Date.now();
      els.exportWav.disabled = true;
      renderRecordingClock();
      state.recordTimer = window.setInterval(renderRecordingClock, 1000);
      setNotice("録音中です。生PCMのまま保持し、加工はしません。上限 " + Math.round(budget / 60) + " 分。");
      return;
    }
    state.recording = false;
    stopRecordingClock();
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
      // 先に session へ結び付ける。JSONL を先に保存されても手掛かりが残るようにする。
      attachRecordingToSession(null);
      setNotice(
        "録音を保持しました: " + (recorded.samples.length / recorded.sampleRate).toFixed(1) + "秒" +
        (recorded.truncated ? "（上限で打ち切り。WAVは途中までです）" : "") + "。WAV保存できます。",
        recorded.truncated ? "error" : ""
      );
    }).catch(function (err) {
      els.recordAudio.disabled = false;
      setNotice(err.message, "error");
    });
  }

  // 検出器へ実際に渡した設定をセッションへ写す。校正済みで録った音を
  // 未校正の設定で流し直すと、差が校正由来か変更由来か分けられなくなる。
  function recordEngineOptions(options, source) {
    if (!state.session) return;
    state.session.setEngineOptions(options, source);
    state.saved = false;
  }

  function attachRecordingToSession(fileName) {
    if (!state.session || !state.recordedAudio) return;
    var recorded = state.recordedAudio;
    state.session.setRecording({
      file_name: fileName,
      sample_format: "float32",
      sample_rate: recorded.sampleRate,
      start_sample_index: recorded.startSampleIndex,
      sample_count: recorded.samples.length,
      truncated: recorded.truncated
    });
  }

  function exportWav() {
    if (!state.recordedAudio || !state.session) return;
    var recorded = state.recordedAudio;
    var buffer = core.encodeWav(recorded.samples, recorded.sampleRate);
    var name = core.buildRecordingFileName(state.session.getSessionRecord(), recorded.sampleRate);
    attachRecordingToSession(name);
    download(name, buffer, "audio/wav");
    state.saved = false;
    setNotice("WAVを保存しました: " + name + "。JSONLも保存し直してください。");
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
    disarmSession();
    releaseWakeLock();
    els.micToggle.textContent = "マイク開始";
    setText(els.sessionStatus, state.saved ? "保存済み" : "停止");
    els.calibrationState.textContent = "校正: -";
    els.calibrationState.className = "chip";
    return detector.stop();
  }

  // ---- 環境キャリブレーション（T-608 実装順4）----
  //
  // 測るのは環境音だけで、期待音も演奏も要求しない。
  // 結果は現在の MediaStream にしか結び付かないので、保存も送信もしない。

  // 音が混ざっただけで計測自体は成立している場合の文面。やり直すかどうかを尋ねる。
  var CALIB_CONTAMINATION_MESSAGES = {
    impulse_during_quiet: "静かにする区間に物音が入りました。",
    voice_or_movement_during_quiet: "静かにする区間に会話か動きが入りました。",
    not_enough_valid_silence: "静かな区間が短く、環境音を測れた時間が足りていません。"
  };

  var CALIB_RETRY_MESSAGES = {
    recording_incomplete: "録音が5秒に届きませんでした。もう一度お試しください。",
    impulse_during_quiet: "静かにする区間に物音が入りました。もう一度お試しください。",
    voice_or_movement_during_quiet: "静かにする区間に会話か動きが入りました。もう一度お試しください。",
    not_enough_valid_silence: "有効な静音が3秒に届きませんでした。もう一度お試しください。"
  };

  function setCalibStatus(message, kind) {
    if (!els.calibStatus) return;
    els.calibStatus.textContent = message;
    els.calibStatus.className = "lab-calib-status" + (kind ? " " + kind : "");
  }

  function renderCalibProgress(state_) {
    if (!els.calibBar) return;
    var ratio = state_ ? Math.min(1, state_.elapsedMs / state_.totalMs) : 0;
    els.calibBar.style.width = (ratio * 100).toFixed(1) + "%";
    if (state_ && state_.phase) {
      setText(els.calibPhaseLabel, state_.phase.label);
      setText(els.calibRemaining, "残り " + Math.ceil(state_.phase.remainingInPhaseMs / 1000) + " 秒");
    }
  }

  function renderCalibResult(evaluation) {
    if (!evaluation || !evaluation.features) return;
    var features = evaluation.features;
    setText(els.calibFalseAttacks, features.false_attack_candidates + " 件 / 5秒");
    setText(els.calibSilence, Math.round(features.valid_silence_ms) + " ms");
    if (features.noise_band_power) {
      setText(els.calibBands, features.noise_band_power.map(function (value) {
        return (value * 100).toFixed(0) + "%";
      }).join(" / "));
    }
    if (evaluation.adjustments) {
      setText(els.calibFloor, fixed(evaluation.adjustments.noise_floor_db, 1) + " dBFS");
      setText(els.calibGates, "SNR " + fixed(evaluation.adjustments.onset_snr_delta_db, 2) +
        " dB / flux x" + fixed(evaluation.adjustments.onset_flux_multiplier, 2));
    } else {
      setText(els.calibFloor, null);
      setText(els.calibGates, null);
    }
  }

  function runEnvironmentCalibration() {
    var calibration = window.OnkanPitchCalibration;
    if (!calibration) {
      setCalibStatus("pitch-calibration.js が読み込まれていません。", "error");
      return;
    }
    if (!state.running) {
      setCalibStatus("先にマイクを開始してください。", "error");
      return;
    }
    var capability = detector.getCapability();
    if (!capability || !capability.twoStage) {
      // 録音は full 二段階でしか取れない。取れないまま数字を出すと嘘になる。
      setCalibStatus("この端末は legacy_pitch_only なので環境キャリブレーションを実行できません。", "error");
      return;
    }

    var status = detector.getStatus();
    var sampleRate = status && status.sampleRate ? status.sampleRate : 48000;
    var run;
    try {
      run = calibration.createEnvironmentCalibrationRun({
        sampleRate: sampleRate,
        engine: window.OnkanPitchEngine
      });
    } catch (error) {
      setCalibStatus("開始できません: " + error.message, "error");
      return;
    }

    els.calibStart.disabled = true;
    els.calibApply.disabled = true;
    state.calibrationResult = null;
    setCalibStatus("計測中です。");

    // 表示用のカウントアップ。判定そのものは録音した PCM だけで行う。
    var startedAt = Date.now();
    var ticker = window.setInterval(function () {
      var elapsed = Date.now() - startedAt;
      renderCalibProgress({
        elapsedMs: Math.min(elapsed, run.totalMs),
        totalMs: run.totalMs,
        phase: elapsed < run.phases[0].ms
          ? { label: run.phases[0].label, remainingInPhaseMs: run.phases[0].ms - elapsed }
          : { label: run.phases[1].label, remainingInPhaseMs: Math.max(0, run.totalMs - elapsed) }
      });
    }, 100);

    detector.startRecording(Math.ceil(run.totalMs / 1000) + 1);
    window.setTimeout(function () {
      window.clearInterval(ticker);
      detector.stopRecording().then(function (recording) {
        els.calibStart.disabled = false;
        if (!recording || !recording.samples || !recording.samples.length) {
          setCalibStatus("録音を取得できませんでした。", "error");
          return;
        }
        run.pushSamples(recording.samples);
        var evaluation = run.evaluate();
        renderCalibResult(evaluation);
        if (!evaluation.ok && !evaluation.recoverable) {
          setCalibStatus(CALIB_RETRY_MESSAGES[evaluation.reason] || ("再試行が必要です: " + evaluation.reason), "error");
          return;
        }
        if (!evaluation.ok) {
          // 物音や声が入っても計測は完走している。捨てるかどうかは利用者が決める。
          var retry = window.confirm(
            (CALIB_CONTAMINATION_MESSAGES[evaluation.reason] || "計測中に想定外の音が入りました。")
            + "\n\nOK: もう一度やり直す\nキャンセル: この結果のまま使う"
          );
          if (retry) {
            setCalibStatus("やり直してください。もう一度「開始」を押してください。");
            return;
          }
          state.calibrationResult = { run: run, evaluation: evaluation };
          els.calibApply.disabled = false;
          setCalibStatus("音が入ったまま採用します。検出はやや慎重寄りになります。", "warn");
          return;
        }
        state.calibrationResult = { run: run, evaluation: evaluation };
        els.calibApply.disabled = false;
        setCalibStatus("計測できました。この環境で検出するか選んでください。", "ok");
      }).catch(function (error) {
        els.calibStart.disabled = false;
        setCalibStatus("録音に失敗しました: " + error.message, "error");
      });
    }, run.totalMs);
  }

  function applyEnvironmentCalibration() {
    var calibration = window.OnkanPitchCalibration;
    if (!calibration || !state.calibrationResult) return;
    var applied = calibration.toEngineOptions(
      window.OnkanPitchEngine.getDefaults(),
      { environment_adjustments: state.calibrationResult.evaluation.adjustments },
      null
    );
    detector.applyCalibration(applied.options);
    recordEngineOptions(applied.options, "environment_calibration");
    els.calibClear.disabled = false;
    var pending = applied.pending.length ? "（未反映: " + applied.pending.join(", ") + "）" : "";
    setCalibStatus("環境補正を適用しました: " + applied.applied.join(", ") + pending, "ok");
    pushEventLog("environment calibration applied: " + applied.applied.join(","));
  }

  function clearEnvironmentCalibration() {
    detector.clearCalibration();
    recordEngineOptions(null);
    els.calibClear.disabled = true;
    setCalibStatus("環境補正を外し、共通の検出器へ戻しました。");
    pushEventLog("environment calibration cleared");
  }

  // ---- 音色キャリブレーション（T-608 実装順5・quick）----
  //
  // C4〜C5 の 8 音を 2 周。1 周目で特徴を測り、2 周目を安全確認に使う。
  // 8 件では精度を統計的に主張できないので、結果は現在セッション限定の暫定適用にとどめる。

  var QUICK_TAKE_SECONDS = 2;
  var QUICK_REASON_MESSAGES = {
    no_attack: "音が検出できませんでした。もう一度弾いてください。",
    clipped: "音が大きすぎます。少し弱く弾くか、マイクから離れてください。",
    low_snr: "音が小さすぎます。もう少し近づくか強く弾いてください。",
    insufficient_pre_silence: "弾く前の静かな時間が足りません。少し待ってから弾いてください。",
    unstable_pitch: "音が続きませんでした。もう少し長く鳴らしてください。",
    overlapping_notes: "複数の音が重なりました。単音で弾いてください。",
    wrong_note_for_expected_fundamental: "違う鍵が鳴りました。表示されている音を弾いてください。",
    no_evidence_at_expected_fundamental: "期待した音の証拠が取れませんでした。もう一度弾いてください。",
    take_too_short: "録音が短すぎました。もう一度弾いてください。"
  };

  function setQuickStatus(message, kind) {
    if (!els.quickStatus) return;
    els.quickStatus.textContent = message;
    els.quickStatus.className = "lab-calib-status" + (kind ? " " + kind : "");
  }

  function renderQuickState() {
    var run = state.quickRun;
    if (!run) {
      setText(els.quickStep, "未実行");
      setText(els.quickProgress, null);
      return;
    }
    var runState = run.getState();
    if (runState.complete) {
      setText(els.quickStep, "収録完了");
    } else {
      setText(els.quickStep, runState.step.note + "（" + runState.step.passLabel + "）");
    }
    setText(els.quickProgress, runState.index + " / " + runState.total);
  }

  function startQuickCalibration() {
    var calibration = window.OnkanPitchCalibration;
    if (!calibration) {
      setQuickStatus("pitch-calibration.js が読み込まれていません。", "error");
      return;
    }
    if (!state.running) {
      setQuickStatus("先にマイクを開始してください。", "error");
      return;
    }
    var capability = detector.getCapability();
    if (!capability || !capability.twoStage) {
      setQuickStatus("この端末は legacy_pitch_only なので音色キャリブレーションを実行できません。", "error");
      return;
    }
    if (!state.calibrationResult) {
      // environment を固定しないと、timbre だけを独立変数にした比較にならない。
      setQuickStatus("先に環境キャリブレーションを実行してください。", "error");
      return;
    }

    var status = detector.getStatus();
    state.quickRun = calibration.createQuickInstrumentRun({
      sampleRate: status && status.sampleRate ? status.sampleRate : 48000,
      engine: window.OnkanPitchEngine,
      environmentProfile: { environment_adjustments: state.calibrationResult.evaluation.adjustments }
    });
    els.quickRecord.disabled = false;
    els.quickCancel.disabled = false;
    els.quickApply.disabled = true;
    state.quickResult = null;
    setText(els.quickDecision, null);
    setText(els.quickTolerance, null);
    setText(els.quickSafety, null);
    renderQuickState();
    setQuickStatus("表示された音を単音で弾き、「この音を録る」を押してください。");
  }

  function recordQuickTake() {
    var run = state.quickRun;
    if (!run || run.getState().complete) return;
    var step = run.getState().step;
    els.quickRecord.disabled = true;
    setQuickStatus(step.note + " を録音中です。");

    detector.startRecording(QUICK_TAKE_SECONDS + 1);
    window.setTimeout(function () {
      detector.stopRecording().then(function (recording) {
        els.quickRecord.disabled = false;
        if (!recording || !recording.samples || !recording.samples.length) {
          setQuickStatus("録音を取得できませんでした。", "error");
          return;
        }
        var result = run.pushTake(recording.samples);
        renderQuickState();
        if (!result.ok) {
          // 品質を満たさない take は profile へ入れず、同じ音で録り直させる。
          setQuickStatus(
            QUICK_REASON_MESSAGES[result.reasons[0]] || ("録り直してください: " + result.reasons.join(", ")),
            "error"
          );
          return;
        }
        if (run.getState().complete) {
          finishQuickCalibration();
          return;
        }
        setQuickStatus("次は " + run.getState().step.note + " です。");
      }).catch(function (error) {
        els.quickRecord.disabled = false;
        setQuickStatus("録音に失敗しました: " + error.message, "error");
      });
    }, QUICK_TAKE_SECONDS * 1000);
  }

  function finishQuickCalibration() {
    var run = state.quickRun;
    var settings = detector.getStatus();
    var result = run.finish({
      session_id: state.session ? state.session.getSessionRecord().session_id : "lab-session",
      engine_version: "lab",
      created_at: new Date().toISOString(),
      instrument: els.quickInstrument.value || "unknown_instrument",
      timbre: els.quickTimbre.value || "unknown_timbre",
      input_device_fingerprint: window.OnkanPitchCalibration.ephemeralFingerprint(
        state.session ? state.session.getSessionRecord().session_id : "lab-session"
      ),
      input_settings: {
        sample_rate: settings && settings.sampleRate ? settings.sampleRate : 48000,
        channel_count: 1,
        echo_cancellation: false,
        noise_suppression: false,
        auto_gain_control: false
      }
    });

    state.quickResult = result;
    els.quickRecord.disabled = true;
    if (result.profile) {
      setText(els.quickTolerance, fixed(result.profile.timbre_adjustments.harmonic_tolerance_scale, 3));
    }
    if (result.comparison) {
      setText(els.quickSafety, result.comparison.candidate.exact + " / " + result.comparison.paired.length +
        "（補正なし " + result.comparison.baseline.exact + "）");
    }
    setText(els.quickDecision, result.adoption ? result.adoption.decision : result.reason);

    if (!result.ok) {
      var why = result.adoption && result.adoption.reasons.length
        ? result.adoption.reasons.join(", ")
        : (result.reason || "unknown");
      setQuickStatus("採用条件を満たしませんでした（" + why + "）。共通の検出器のままにします。", "error");
      return;
    }
    els.quickApply.disabled = false;
    setQuickStatus("安全確認を通りました。このセッションだけ試せます。", "ok");
  }

  function applyQuickCalibration() {
    if (!state.quickResult || !state.quickResult.ok) return;
    detector.applyCalibration(state.quickResult.appliedOptions.options);
    recordEngineOptions(state.quickResult.appliedOptions.options, "quick_timbre_calibration");
    els.calibClear.disabled = false;
    els.quickApply.disabled = true;
    var pending = state.quickResult.appliedOptions.pending;
    setQuickStatus(
      "このセッションで適用しました: " + state.quickResult.appliedOptions.applied.join(", ") +
      (pending.length ? "（未反映: " + pending.join(", ") + "）" : ""),
      "ok"
    );
    pushEventLog("quick timbre calibration applied (session only)");
  }

  function cancelQuickCalibration() {
    state.quickRun = null;
    state.quickResult = null;
    els.quickRecord.disabled = true;
    els.quickApply.disabled = true;
    els.quickCancel.disabled = true;
    renderQuickState();
    setQuickStatus("音色収録をやめました。");
  }

  // ---- full 音色キャリブレーションと holdout（T-608 実装順8）----
  //
  // 17半音 × 2周を特徴抽出に使い、採否は別 run の holdout だけで決める。
  // holdout は take が届くたびに baseline と candidate を走らせ、結果だけを残す。
  // raw 音声を溜めないので、途中経過を保存しても音声は保存されない。

  var LAB_ENGINE_VERSION = "lab";
  var FULL_SNAPSHOT_KEY = "onkan_lab_full_snapshot";
  var HOLDOUT_SNAPSHOT_KEY = "onkan_lab_holdout_snapshot";

  function calibrationApi() {
    return window.OnkanPitchCalibration;
  }

  function profileStore() {
    if (state.profileStore) return state.profileStore;
    var api = calibrationApi();
    if (!api) return null;
    var adapter;
    try {
      adapter = api.createIndexedDbAdapter({ dbName: "onkan-calibration-lab" });
    } catch (error) {
      // IndexedDB が使えない環境ではメモリへ落とす。保存できないことは画面に出す。
      adapter = api.createMemoryAdapter();
    }
    state.profileStore = api.createProfileStore({
      adapter: adapter,
      keyValue: window.localStorage,
      engineVersion: LAB_ENGINE_VERSION
    });
    return state.profileStore;
  }

  function calibrationContext(profileId) {
    var settings = detector.getStatus();
    var sessionId = state.session ? state.session.getSessionRecord().session_id : "lab-session";
    return {
      profile_id: profileId,
      session_id: sessionId,
      engine_version: LAB_ENGINE_VERSION,
      created_at: new Date().toISOString(),
      instrument: els.quickInstrument.value || "unknown_instrument",
      timbre: els.quickTimbre.value || "unknown_timbre",
      input_device_fingerprint: calibrationApi().ephemeralFingerprint(sessionId),
      input_settings: {
        sample_rate: settings && settings.sampleRate ? settings.sampleRate : 48000,
        channel_count: 1,
        echo_cancellation: false,
        noise_suppression: false,
        auto_gain_control: false
      }
    };
  }

  function environmentProfileForComparison() {
    return state.calibrationResult
      ? { environment_adjustments: state.calibrationResult.evaluation.adjustments }
      : null;
  }

  function setFullStatus(message, kind) {
    if (!els.fullStatus) return;
    els.fullStatus.textContent = message;
    els.fullStatus.className = "lab-calib-status" + (kind ? " " + kind : "");
  }

  function setHoldoutStatus(message, kind) {
    if (!els.holdoutStatus) return;
    els.holdoutStatus.textContent = message;
    els.holdoutStatus.className = "lab-calib-status" + (kind ? " " + kind : "");
  }

  function readSnapshot(key) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (error) {
      return null;
    }
  }

  function writeSnapshot(key, value) {
    try {
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify(value));
    } catch (error) { /* プライベートモードでは保存しない */ }
  }

  function renderFullState() {
    var run = state.fullRun;
    if (!run) {
      setText(els.fullStep, "未実行");
      setText(els.fullProgress, null);
      return;
    }
    var runState = run.getState();
    setText(els.fullStep, runState.complete ? "収録完了" : runState.step.note + "（" + runState.step.pass + "周目）");
    setText(els.fullProgress, runState.index + " / " + runState.total);
  }

  function renderHoldoutState() {
    var collector = state.holdoutCollector;
    if (!collector) {
      setText(els.holdoutStep, "holdout 未開始");
      setText(els.holdoutProgress, null);
      return;
    }
    var coverage = collector.getCoverage();
    setText(els.holdoutProgress, coverage.total + " / " + coverage.needTotal +
      "（各音 " + coverage.minPerNote + " / " + coverage.needPerNote + "）");
    setText(els.holdoutMissing, coverage.missing.length
      ? coverage.missing.map(function (row) { return row.note + "(" + row.have + ")"; }).join(" ")
      : "なし");
    var step = state.holdoutStep;
    setText(els.holdoutStep, step ? step.note + " を弾いてください" : "holdout 収録中");
    els.holdoutEvaluate.disabled = !coverage.ready;
  }

  function startFullCalibration(resume) {
    var api = calibrationApi();
    if (!api) { setFullStatus("pitch-calibration.js が読み込まれていません。", "error"); return; }
    if (!state.running) { setFullStatus("先にマイクを開始してください。", "error"); return; }
    var capability = detector.getCapability();
    if (!capability || !capability.twoStage) {
      setFullStatus("この端末は legacy_pitch_only なので実行できません。", "error");
      return;
    }
    if (!state.calibrationResult) {
      setFullStatus("先に環境キャリブレーションを実行してください。", "error");
      return;
    }

    var settings = detector.getStatus();
    state.fullRun = api.createFullInstrumentRun({
      sampleRate: settings && settings.sampleRate ? settings.sampleRate : 48000,
      engine: window.OnkanPitchEngine,
      dynamics: els.fullDynamics.value
    });
    if (resume) {
      var snapshot = readSnapshot(FULL_SNAPSHOT_KEY);
      try {
        state.fullRun.restore(snapshot);
        setFullStatus("途中から再開しました。");
      } catch (error) {
        setFullStatus("再開できません: " + error.message + "（最初から録り直してください）", "error");
        state.fullRun = null;
        return;
      }
    } else {
      setFullStatus("表示された音を単音で弾き、「この音を録る」を押してください。");
    }
    els.fullRecord.disabled = false;
    els.fullCancel.disabled = false;
    renderFullState();
  }

  function recordCalibrationTake(run, onDone) {
    els.fullRecord.disabled = true;
    els.holdoutRecord.disabled = true;
    detector.startRecording(QUICK_TAKE_SECONDS + 1);
    window.setTimeout(function () {
      detector.stopRecording().then(function (recording) {
        onDone(recording && recording.samples && recording.samples.length ? recording.samples : null);
      }).catch(function (error) {
        onDone(null, error);
      });
    }, QUICK_TAKE_SECONDS * 1000);
  }

  function recordFullTake() {
    var run = state.fullRun;
    if (!run || run.getState().complete) return;
    var step = run.getState().step;
    setFullStatus(step.note + " を録音中です。");
    recordCalibrationTake(run, function (samples, error) {
      els.fullRecord.disabled = false;
      if (!samples) {
        setFullStatus("録音を取得できませんでした" + (error ? ": " + error.message : "。"), "error");
        return;
      }
      var result = run.pushTake(samples);
      renderFullState();
      writeSnapshot(FULL_SNAPSHOT_KEY, run.toSnapshot());
      if (!result.ok) {
        setFullStatus(QUICK_REASON_MESSAGES[result.reasons[0]] || ("録り直してください: " + result.reasons.join(", ")), "error");
        return;
      }
      if (run.getState().complete) {
        finishFullCalibration();
        return;
      }
      setFullStatus("次は " + run.getState().step.note + " です。");
    });
  }

  function finishFullCalibration() {
    var result = state.fullRun.finish(calibrationContext(
      "profile-full-" + els.fullDynamics.value + "-" + (els.quickTimbre.value || "unknown_timbre")
    ));
    if (!result.ok) {
      setFullStatus("プロファイルを作れませんでした: " + (result.reason || "unknown"), "error");
      return;
    }
    state.fullProfile = result.profile;
    els.fullRecord.disabled = true;
    els.holdoutStart.disabled = false;
    writeSnapshot(FULL_SNAPSHOT_KEY, null);
    setFullStatus("34件の収録が終わりました。次は holdout を集めてください。", "ok");
    setHoldoutStatus("holdout収録を開始してください。収録に使っていない音を各音3回以上、合計51回以上必要です。");
  }

  function cancelFullCalibration() {
    state.fullRun = null;
    els.fullRecord.disabled = true;
    els.fullCancel.disabled = true;
    renderFullState();
    setFullStatus("full収録をやめました。途中経過は残っているので再開できます。");
  }

  function nextHoldoutStep() {
    var collector = state.holdoutCollector;
    if (!collector) return null;
    var coverage = collector.getCoverage();
    // 足りない音を優先して回す。均等に埋めないと各音3件の条件がいつまでも埋まらない。
    if (coverage.missing.length) {
      var target = coverage.missing[0];
      return { midi: target.midi, note: target.note };
    }
    return null;
  }

  function startHoldout() {
    var api = calibrationApi();
    if (!api || !state.fullProfile) return;
    var settings = detector.getStatus();
    state.holdoutCollector = api.createHoldoutCollector({
      sampleRate: settings && settings.sampleRate ? settings.sampleRate : 48000,
      engine: window.OnkanPitchEngine,
      timbreProfile: state.fullProfile,
      environmentProfile: environmentProfileForComparison()
    });
    var snapshot = readSnapshot(HOLDOUT_SNAPSHOT_KEY);
    if (snapshot) {
      try {
        state.holdoutCollector.restore(snapshot);
        setHoldoutStatus("前回の holdout を引き継ぎました。");
      } catch (error) {
        setHoldoutStatus("前回の holdout は別プロファイルのものなので使いません。");
      }
    }
    state.holdoutIndex = 0;
    state.holdoutStep = nextHoldoutStep();
    els.holdoutRecord.disabled = false;
    renderHoldoutState();
    if (!state.holdoutStep) setHoldoutStatus("必要な件数が揃っています。採用判定へ進めます。", "ok");
  }

  function recordHoldoutTake() {
    var collector = state.holdoutCollector;
    if (!collector) return;
    var step = state.holdoutStep;
    if (!step) { setHoldoutStatus("必要な件数が揃っています。", "ok"); return; }
    setHoldoutStatus(step.note + " を録音中です。");
    recordCalibrationTake(null, function (samples, error) {
      els.holdoutRecord.disabled = false;
      if (!samples) {
        setHoldoutStatus("録音を取得できませんでした" + (error ? ": " + error.message : "。"), "error");
        return;
      }
      state.holdoutIndex += 1;
      var added = collector.add({
        take_id: "holdout-" + step.midi + "-" + state.holdoutIndex,
        pcm: samples,
        sampleRate: detector.getStatus().sampleRate || 48000,
        expectedMidi: step.midi
      });
      if (!added.ok) {
        setHoldoutStatus("この take は使えません: " + added.reason, "error");
        return;
      }
      writeSnapshot(HOLDOUT_SNAPSHOT_KEY, collector.toSnapshot());
      state.holdoutStep = nextHoldoutStep();
      renderHoldoutState();
      setHoldoutStatus(state.holdoutStep
        ? "次は " + state.holdoutStep.note + " です。"
        : "必要な件数が揃いました。採用判定へ進めます。", state.holdoutStep ? null : "ok");
    });
  }

  function evaluateHoldout() {
    var collector = state.holdoutCollector;
    if (!collector) return;
    var adoption = collector.evaluate();
    state.holdoutAdoption = adoption;
    setText(els.holdoutDecision, adoption.decision);
    if (adoption.comparison) {
      setText(els.holdoutExact, adoption.comparison.candidate.exact + " / " + adoption.comparison.paired.length +
        "（補正なし " + adoption.comparison.baseline.exact + "）");
    }
    if (adoption.decision !== "persistent_active") {
      els.holdoutActivate.disabled = true;
      setHoldoutStatus("採用条件を満たしませんでした（" + adoption.reasons.join(", ") + "）。共通の検出器のままにします。", "error");
      return;
    }
    els.holdoutActivate.disabled = false;
    setHoldoutStatus("採用条件を満たしました。保存して有効化できます。", "ok");
  }

  function activateProfile() {
    var collector = state.holdoutCollector;
    var adoption = state.holdoutAdoption;
    var store = profileStore();
    if (!collector || !adoption || !store) return;
    var evidenced = collector.attachEvidence(state.fullProfile);
    store.save(evidenced).then(function () {
      return store.activate(evidenced.profile_id, adoption);
    }).then(function () {
      var applied = calibrationApi().toEngineOptions(
        window.OnkanPitchEngine.getDefaults(), environmentProfileForComparison(), evidenced
      );
      detector.applyCalibration(applied.options);
      recordEngineOptions(applied.options, "timbre_profile:" + evidenced.profile_id);
      els.calibClear.disabled = false;
      els.holdoutActivate.disabled = true;
      setHoldoutStatus("保存して有効化しました: " + applied.applied.join(", "), "ok");
      pushEventLog("timbre profile activated: " + evidenced.profile_id);
      refreshProfileList();
    }).catch(function (error) {
      setHoldoutStatus("有効化できませんでした: " + error.message, "error");
    });
  }

  function refreshProfileList() {
    var store = profileStore();
    if (!store || !els.profileList) return;
    store.list().then(function (rows) {
      els.profileList.innerHTML = "";
      if (!rows.length) {
        setText(els.profileStatus, "保存済みプロファイルはありません。");
        return;
      }
      rows.forEach(function (row) {
        var item = document.createElement("li");
        item.textContent = row.profile.instrument + " / " + row.profile.timbre +
          (row.activated ? "（有効）" : "（無効）");
        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "btn btn-ghost";
        remove.textContent = "削除";
        remove.addEventListener("click", function () {
          store.remove(row.profile.profile_id).then(function () {
            detector.clearCalibration();
            recordEngineOptions(null);
            refreshProfileList();
          });
        });
        item.appendChild(remove);
        els.profileList.appendChild(item);
      });
      setText(els.profileStatus, "有効: " + (store.activeProfileId() || "なし"));
    });
  }

  function deactivateProfile() {
    var store = profileStore();
    if (!store) return;
    var activeId = store.activeProfileId();
    detector.clearCalibration();
    recordEngineOptions(null);
    if (!activeId) {
      setText(els.profileStatus, "有効なプロファイルはありません。共通の検出器のままです。");
      return;
    }
    store.deactivate(activeId).then(function () {
      setText(els.profileStatus, "無効化しました。共通の検出器へ戻しました。");
      refreshProfileList();
    });
  }

  function resetProfiles() {
    var store = profileStore();
    if (!store) return;
    detector.clearCalibration();
    recordEngineOptions(null);
    writeSnapshot(FULL_SNAPSHOT_KEY, null);
    writeSnapshot(HOLDOUT_SNAPSHOT_KEY, null);
    store.clearAll().then(function () {
      setText(els.profileStatus, "すべて削除しました。");
      refreshProfileList();
    });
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

    els.next.addEventListener("click", function () {
      if (!state.armed) {
        armSession();
        // マイクが無くても開始は妨げない。手送りで譜面を確認したい場合がある。
        if (!state.running) setNotice("マイクが開始されていません。検出は動きません。", "error");
        return;
      }
      advance();
    });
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
      var result = state.session.stepBack();
      resetPitchCard();
      resetAttackCard();
      if (result.undone === "take") {
        setNotice("一つ前の出題へ戻りました。前の結果は診断takeとして残します。");
      } else if (result.undone === "draft") {
        setNotice("未確定の操作を戻しました。");
      } else {
        setNotice("これ以上は戻れません。");
      }
      renderScore();
      renderTrial();
    });
    els.save.addEventListener("click", saveSession);
    els.recordAudio.addEventListener("click", toggleRecording);
    els.exportWav.addEventListener("click", exportWav);

    els.settingsToggle.addEventListener("click", function () {
      var open = els.settings.hidden;
      els.settings.hidden = !open;
      els.settingsToggle.setAttribute("aria-expanded", String(open));
    });
    els.calibOpen.addEventListener("click", function () {
      els.calibPanel.hidden = !els.calibPanel.hidden;
    });
    els.calibClose.addEventListener("click", function () {
      els.calibPanel.hidden = true;
    });
    els.calibStart.addEventListener("click", runEnvironmentCalibration);
    els.calibApply.addEventListener("click", applyEnvironmentCalibration);
    els.calibClear.addEventListener("click", clearEnvironmentCalibration);
    els.quickStart.addEventListener("click", startQuickCalibration);
    els.quickRecord.addEventListener("click", recordQuickTake);
    els.quickApply.addEventListener("click", applyQuickCalibration);
    els.quickCancel.addEventListener("click", cancelQuickCalibration);
    els.fullStart.addEventListener("click", function () { startFullCalibration(false); });
    els.fullResume.addEventListener("click", function () { startFullCalibration(true); });
    els.fullRecord.addEventListener("click", recordFullTake);
    els.fullCancel.addEventListener("click", cancelFullCalibration);
    els.holdoutStart.addEventListener("click", startHoldout);
    els.holdoutRecord.addEventListener("click", recordHoldoutTake);
    els.holdoutEvaluate.addEventListener("click", evaluateHoldout);
    els.holdoutActivate.addEventListener("click", activateProfile);
    els.profileRefresh.addEventListener("click", refreshProfileList);
    els.profileDeactivate.addEventListener("click", deactivateProfile);
    els.profileReset.addEventListener("click", resetProfiles);

    els.settingsClose.addEventListener("click", function () {
      els.settings.hidden = true;
      els.settingsToggle.setAttribute("aria-expanded", "false");
    });
    els.settingsApply.addEventListener("click", function () {
      els.settings.hidden = true;
      els.settingsToggle.setAttribute("aria-expanded", "false");
      startSession();
      disarmSession();
      renderTrial();
    });
    els.autoAdvance.addEventListener("change", function () {
      state.autoAdvance = els.autoAdvance.checked;
    });

    // wake lock はタブを離れると解放される。戻ってきたら計測中だけ取り直す。
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && state.running) requestWakeLock();
    });

    document.addEventListener("keydown", function (ev) {
      var tag = ev.target && ev.target.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      var key = ev.key.toLowerCase();
      // Space は主ボタンと同じ役。開始前は開始、開始後は次へ。
      if (ev.code === "Space" || key === " ") { ev.preventDefault(); els.next.click(); return; }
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
      autoAdvance: q("lab-auto-advance"),
      calibPanel: q("lab-calibration"),
      calibOpen: q("lab-calib-open"),
      calibStart: q("lab-calib-start"),
      calibApply: q("lab-calib-apply"),
      calibClear: q("lab-calib-clear"),
      calibClose: q("lab-calib-close"),
      calibPhaseLabel: q("lab-calib-phase-label"),
      calibRemaining: q("lab-calib-remaining"),
      calibBar: q("lab-calib-bar"),
      calibStatus: q("lab-calib-status"),
      calibFloor: q("lab-calib-floor"),
      calibBands: q("lab-calib-bands"),
      calibFalseAttacks: q("lab-calib-false-attacks"),
      calibSilence: q("lab-calib-silence"),
      calibGates: q("lab-calib-gates"),
      quickTimbre: q("lab-quick-timbre"),
      quickInstrument: q("lab-quick-instrument"),
      quickStep: q("lab-quick-step"),
      quickProgress: q("lab-quick-progress"),
      quickStatus: q("lab-quick-status"),
      quickDecision: q("lab-quick-decision"),
      quickTolerance: q("lab-quick-tolerance"),
      quickSafety: q("lab-quick-safety"),
      quickStart: q("lab-quick-start"),
      quickRecord: q("lab-quick-record"),
      quickApply: q("lab-quick-apply"),
      quickCancel: q("lab-quick-cancel"),
      fullDynamics: q("lab-full-dynamics"),
      fullStep: q("lab-full-step"),
      fullProgress: q("lab-full-progress"),
      fullStatus: q("lab-full-status"),
      fullStart: q("lab-full-start"),
      fullResume: q("lab-full-resume"),
      fullRecord: q("lab-full-record"),
      fullCancel: q("lab-full-cancel"),
      holdoutStep: q("lab-holdout-step"),
      holdoutProgress: q("lab-holdout-progress"),
      holdoutStatus: q("lab-holdout-status"),
      holdoutDecision: q("lab-holdout-decision"),
      holdoutExact: q("lab-holdout-exact"),
      holdoutMissing: q("lab-holdout-missing"),
      holdoutStart: q("lab-holdout-start"),
      holdoutRecord: q("lab-holdout-record"),
      holdoutEvaluate: q("lab-holdout-evaluate"),
      holdoutActivate: q("lab-holdout-activate"),
      profileList: q("lab-profile-list"),
      profileStatus: q("lab-profile-status"),
      profileRefresh: q("lab-profile-refresh"),
      profileDeactivate: q("lab-profile-deactivate"),
      profileReset: q("lab-profile-reset")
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
    disarmSession();
    resetPitchCard();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
