(function () {
  // 既存の onDetection 互換購読。回答に使える noteon/retrigger だけを配る。
  const callbacks = new Set();
  // T-602 で追加した観測用購読。noteon/retrigger/noteoff をそのまま配る。
  const eventCallbacks = new Set();
  // T-602 で追加した間引き診断フレーム購読。
  const frameCallbacks = new Set();
  // T-605 で追加した二段階購読。attack は即時、pitch は後着。
  const attackCallbacks = new Set();
  const pitchCallbacks = new Set();
  // T-607 で追加した校正・再調整購読。音名イベントではないので観測用購読へは混ぜない。
  const calibrationCallbacks = new Set();

  // T-605 の production 資産。lab フラグの内側に置かず、通常画面でも同じものを配信する。
  const ONSET_WORKLET_URL = "/audio/onset-worklet.js";
  const PITCH_WORKER_URL = "/audio/pitch-worker.js";
  const ENGINE_URL = "/pitch-engine.js";
  const WORKER_READY_TIMEOUT_MS = 5000;

  // ---- 表示名テーブル ----
  const NOTE_DISPLAY = {
    C4: "ド",
    "C#4": "ド#",
    D4: "レ",
    "D#4": "レ#",
    E4: "ミ",
    F4: "ファ",
    "F#4": "ファ#",
    G4: "ソ",
    "G#4": "ソ#",
    A4: "ラ",
    "A#4": "ラ#",
    B4: "シ",
    C5: "高いド",
    "C#5": "高いド#",
    D5: "高いレ",
    "D#5": "高いレ#",
    E5: "高いミ"
  };

  // 可視化する周波数範囲
  var RANGE_MIN_HZ = 230;
  var RANGE_MAX_HZ = 690;

  // ---- ユーザーチューニング ----
  // octave: -2..+2（検出結果を何オクターブずらすか）
  // sensitivity: 0..100（大きいほど小さい音・不明瞭な音も拾う）
  // noteLength: 0..100（小さいほど速い連打向け、大きいほど長い音向け）
  var TUNING_KEY = "onkan_detector_tuning";
  var DEFAULT_TUNING = { octave: 0, sensitivity: 50, noteLength: 25 };

  function clampNumber(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function normalizeTuning(raw) {
    var src = raw && typeof raw === "object" ? raw : {};
    return {
      octave: clampNumber(src.octave, -2, 2, DEFAULT_TUNING.octave),
      sensitivity: clampNumber(src.sensitivity, 0, 100, DEFAULT_TUNING.sensitivity),
      noteLength: clampNumber(src.noteLength, 0, 100, DEFAULT_TUNING.noteLength)
    };
  }

  function loadTuning() {
    try {
      return normalizeTuning(JSON.parse(localStorage.getItem(TUNING_KEY)));
    } catch (e) {
      return normalizeTuning(null);
    }
  }

  // ユーザー向けつまみ → エンジンパラメータへの変換。
  // 感度は入力レベル/SNRだけを変え、音名・オクターブの識別条件は固定する。
  // これにより「感度を上げると別オクターブを拾いやすい」という連動を防ぐ。
  function engineOptionsFromTuning(tuning) {
    var s = tuning.sensitivity / 100;
    var len = tuning.noteLength / 100;
    return {
      octaveShift: tuning.octave,
      noiseFactorStart: 3.2 - 1.6 * s,
      noiseFactorSustain: 1.75 - 0.60 * s,
      // 絶対の下限は端末の録音レベルに依存するので、既定の感度 (50) で engine の既定と揃える。
      // 0.0018 のままだと、録音レベルの低い端末 (R5G) で音名がはっきり取れているのに
      // 減衰の途中でゲートを割って timeout していた（実録音で R5G の timeout 192 → 65）。
      // 雑音への備えは雑音床に対する倍率 (noiseFactorStart) が受け持つ。
      rmsAbsoluteMin: 0.0014 - 0.0012 * s,
      // 音の長さは表示 FPS に依存しないミリ秒値へ変換する。
      onsetConfirmMs: Math.round(22 + 40 * len),
      pendingGraceMs: Math.round(32 + 56 * len),
      changeConfirmMs: Math.round(32 + 72 * len),
      octaveChangeConfirmMs: Math.round(72 + 120 * len),
      offConfirmMs: Math.round(90 + 180 * len),
      retriggerMinMs: Math.round(60 + 240 * len)
    };
  }

  /**
   * T-608: 環境キャリブレーションが所有する engine option を tuning の上へ重ねる。
   *
   * 合成順は仕様 8 章の generic → environment → timbre なので、calibration を後に置く。
   * 逆にすると、感度つまみや音の長さを動かした瞬間に環境補正が黙って消える。
   * どちらも noiseFactorStart と retriggerMinMs を書くので、実際に起きる衝突である。
   */
  function effectiveEngineOptions() {
    var merged = engineOptionsFromTuning(state.tuning);
    var calibration = state.calibrationOptions;
    if (calibration) {
      for (var key in calibration) {
        if (Object.prototype.hasOwnProperty.call(calibration, key)) merged[key] = calibration[key];
      }
    }
    return merged;
  }

  function dispatchEngineOptions() {
    var options = effectiveEngineOptions();
    if (state.engine && state.engine.updateOptions) state.engine.updateOptions(options);
    if (state.worker) state.worker.postMessage({ type: "options", options: options });
    return options;
  }

  var state = {
    initialized: false,
    // 権限の問い合わせや Worker の準備の最中に stop() された場合、遅れて届いた
    // 古い応答で新しいマイクを上書きしたり、閉じたマイクを再び開いたりしない。
    inputGeneration: 0,
    running: false,
    // T-608: environment profile 由来の engine option。live stream にしか属さないので永続化しない。
    calibrationOptions: null,
    stream: null,
    audioContext: null,
    engine: null,
    lastFrame: null,
    // T-607: 最後に届いた calibration 通知。needs_recalibration の表示判断に使う。
    lastCalibration: null,
    canvas: null,
    ctx: null,
    display: null,
    animationFrameId: null,
    calibrationTimerId: null,
    calibrationResolve: null,
    inputSettings: null,
    tuning: loadTuning(),
    // 診断は既定で無効。有効化しても判定結果は変えない。
    diagnostics: { enabled: false, frameIntervalMs: 100 },
    lastDiagnosticFrameMs: 0,
    // T-605: full 二段階 (AudioWorklet + Worker) か、明示的な legacy_pitch_only か。
    capability: { mode: "unknown", twoStage: false, reason: null, message: "" },
    worklet: null,
    worker: null,
    vizAnalyser: null,
    vizData: null,
    vizChain: null,
    workletSilencer: null,
    recording: false,
    recordingResolve: null,
    lastWorkerError: null
  };

  // 回答に使ってよいイベントかどうかの唯一の判定。
  // クリッピング中と、補正後の音が受理音域外のときは回答へ渡さない。
  // canonical pitch (T-605) は legacy 種別へ写してからここへ来るので、判定は一つのまま。
  function isAnswerable(payload) {
    if (!payload) return false;
    if (payload.clipping) return false;
    if (payload.type !== "noteon" && payload.type !== "retrigger") return false;
    return payload.effective_in_target_range !== false;
  }

  // ---- ヘルパー ----

  function isLocalhost() {
    return ["localhost", "127.0.0.1", "::1"].indexOf(window.location.hostname) !== -1;
  }

  function unsupportedMediaMessage() {
    if (!window.isSecureContext && !isLocalhost()) {
      return "LAN上のHTTPではブラウザがマイクを許可しません。npm run dev:https で起動し、https://<このPCのLAN IP>:8443/ を開いてください。";
    }
    return "このブラウザはマイク入力に対応していません。";
  }

  function explainGetUserMediaError(err) {
    if (!err || !err.name) return (err && err.message) || "マイクを初期化できませんでした。";
    if (err.name === "NotAllowedError" || err.name === "SecurityError") {
      return "マイクの利用が許可されませんでした。ブラウザのサイト設定でマイクを許可してください。";
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return "利用できるマイクが見つかりませんでした。入力デバイスの接続を確認してください。";
    }
    if (err.name === "NotReadableError" || err.name === "TrackStartError") {
      return "マイクを開始できませんでした。他のアプリがマイクを使用していないか確認してください。";
    }
    return err.message || "マイクを初期化できませんでした。";
  }

  // ---- 描画 ----

  function drawGrid() {
    if (!state.ctx || !state.canvas) return;
    var canvas = state.canvas;
    var ctx = state.ctx;
    var labels = [
      { text: "C4", frequency: 261.6 },
      { text: "E4", frequency: 329.6 },
      { text: "G4", frequency: 392 },
      { text: "C5", frequency: 523.3 },
      { text: "E5", frequency: 659.3 }
    ];
    ctx.save();
    ctx.strokeStyle = "rgba(185, 229, 217, 0.08)";
    ctx.fillStyle = "rgba(185, 229, 217, 0.35)";
    ctx.lineWidth = 1;
    ctx.font = "11px sans-serif";
    for (var i = 0; i < labels.length; i += 1) {
      var label = labels[i];
      var x = canvas.width * (label.frequency - RANGE_MIN_HZ) / (RANGE_MAX_HZ - RANGE_MIN_HZ);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, canvas.height);
      ctx.stroke();
      ctx.fillText(label.text, Math.min(canvas.width - 24, x + 4), 15);
    }
    ctx.restore();
  }

  function drawIdle() {
    if (!state.ctx || !state.canvas) return;
    var canvas = state.canvas;
    var ctx = state.ctx;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    var gradient = ctx.createLinearGradient(0, 0, 0, canvas.height);
    gradient.addColorStop(0, "#0c1512");
    gradient.addColorStop(1, "#050806");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    drawGrid();
  }

  function drawEq(frame) {
    if (!state.ctx || !state.canvas || !state.vizData || !state.audioContext) return;
    var canvas = state.canvas;
    var ctx = state.ctx;
    var vizData = state.vizData;
    ctx.fillStyle = "rgba(5, 8, 6, 0.24)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    drawGrid();
    ctx.lineWidth = 2;
    // 音を保持中はラインの色を変えて検出状態を可視化
    ctx.strokeStyle = frame && frame.note ? "#7fe3b0" : "#b9e5d9";
    ctx.beginPath();

    var binHz = (state.audioContext.sampleRate / 2) / vizData.length;
    var start = Math.floor(RANGE_MIN_HZ / binHz);
    var end = Math.min(vizData.length - 1, Math.ceil(RANGE_MAX_HZ / binHz));
    for (var i = start; i <= end; i += 1) {
      var frequency = i * binHz;
      var x = canvas.width * (frequency - RANGE_MIN_HZ) / (RANGE_MAX_HZ - RANGE_MIN_HZ);
      var value = vizData[i] / 255;
      var y = canvas.height - value * canvas.height;
      if (i === start) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  // ---- 検出イベント → emit ----

  function round(value, digits) {
    var n = Number(value);
    if (!isFinite(n)) return 0;
    return Number(n.toFixed(digits));
  }

  // 観測用イベント。新APIでは threshold という曖昧な名前を使わず、
  // noise_floor と start_gate を別々に出す。
  function toEventPayload(ev) {
    return {
      type: ev.type,
      note: ev.note || null,
      display: ev.note ? (NOTE_DISPLAY[ev.note] || ev.note) : null,
      raw_note: ev.rawNote || null,
      raw_midi: typeof ev.rawMidi === "number" ? ev.rawMidi : null,
      effective_note: ev.effectiveNote || null,
      effective_midi: typeof ev.effectiveMidi === "number" ? ev.effectiveMidi : null,
      display_note: ev.displayNote || null,
      raw_in_target_range: !!ev.rawInTargetRange,
      effective_in_target_range: !!ev.effectiveInTargetRange,
      octave_shift: ev.octaveShift | 0,
      frequency_hz: round(ev.frequency, 2),
      confidence: round(ev.confidence || ev.clarity || 0, 3),
      periodicity: round(ev.clarity || 0, 3),
      spectral_confidence: round(ev.spectralConfidence || 0, 3),
      candidate_margin: round(ev.margin || 0, 3),
      octave_margin: round(ev.octaveMargin || 0, 3),
      rms: round(ev.rms || 0, 5),
      noise_floor: round(ev.noiseFloor || 0, 5),
      start_gate: round(ev.startGate || 0, 5),
      clipping: !!ev.clipping,
      timestamp_ms: ev.timestamp_ms
    };
  }

  // T-607: 校正・再調整の通知。音名を持たないので onEvent の音名ストリームへは流さない。
  // 混ぜると、観測側が noteon/retrigger/noteoff だけを数えている前提を壊す。
  function handleCalibration(ev) {
    var payload = {
      type: "calibration",
      status: ev.status,
      reason: ev.reason || null,
      noise_floor: round(ev.noiseFloor || 0, 5),
      start_gate: round(ev.startGate || 0, 5),
      environment_level: round(ev.environmentLevel || 0, 5),
      surge_ratio: typeof ev.surgeRatio === "number" ? round(ev.surgeRatio, 2) : null,
      timestamp_ms: ev.timestamp_ms
    };
    state.lastCalibration = payload;
    calibrationCallbacks.forEach(function (cb) { cb(payload); });
  }

  function handleEngineEvent(ev) {
    if (ev.type === "calibration") {
      handleCalibration(ev);
      return;
    }
    var event = toEventPayload(ev);
    // 正式KPIの分母を欠かさないため、棄却したイベントも観測側へは必ず流す。
    event.answerable = isAnswerable(event);
    eventCallbacks.forEach(function (cb) { cb(event); });

    if (!event.answerable) return;
    // 既存 onDetection の payload 形は変えない。
    var payload = {
      note: ev.note,
      display: NOTE_DISPLAY[ev.note] || ev.note,
      frequency_hz: Number(ev.frequency.toFixed(2)),
      confidence: Number((ev.confidence || ev.clarity || 0).toFixed(3)),
      periodicity: Number((ev.clarity || 0).toFixed(3)),
      spectral_confidence: Number((ev.spectralConfidence || 0).toFixed(3)),
      candidate_margin: Number((ev.margin || 0).toFixed(3)),
      octave_margin: Number((ev.octaveMargin || 0).toFixed(3)),
      threshold: Number(ev.noiseFloor.toFixed(5)),
      clipping: !!ev.clipping,
      retrigger: ev.type === "retrigger",
      timestamp_ms: ev.timestamp_ms
    };
    callbacks.forEach(function (cb) { cb(payload); });
  }

  function toFramePayload(frame) {
    var payload = {
      state: frame.state,
      note: frame.note || null,
      candidate_note: frame.candidateNote || null,
      raw_note: frame.rawNote || null,
      raw_midi: typeof frame.rawMidi === "number" ? frame.rawMidi : null,
      effective_note: frame.effectiveNote || null,
      effective_midi: typeof frame.effectiveMidi === "number" ? frame.effectiveMidi : null,
      display_note: frame.displayNote || null,
      raw_in_target_range: !!frame.rawInTargetRange,
      effective_in_target_range: !!frame.effectiveInTargetRange,
      octave_shift: frame.octaveShift | 0,
      frequency_hz: round(frame.frequency, 2),
      confidence: round(frame.confidence, 3),
      periodicity: round(frame.clarity, 3),
      score: round(frame.score, 3),
      candidate_margin: round(frame.margin, 3),
      octave_margin: round(frame.octaveMargin, 3),
      spectral_confidence: round(frame.spectralConfidence, 3),
      runner_up_frequency_hz: round(frame.runnerUpFrequency, 2),
      runner_up_score: round(frame.runnerUpScore, 3),
      identity_start_passes: !!frame.identityStartPasses,
      identity_sustain_passes: !!frame.identitySustainPasses,
      above_start_gate: !!frame.aboveStartGate,
      above_sustain_gate: !!frame.aboveSustainGate,
      ambiguous: !!frame.ambiguous,
      reject_reason: frame.rejectReason || null,
      rms: round(frame.rms, 5),
      peak: round(frame.peak, 4),
      noise_floor: round(frame.noiseFloor, 5),
      start_gate: round(frame.startGate, 5),
      sustain_gate: round(frame.sustainGate, 5),
      calibrating: !!frame.calibrating,
      clipping: !!frame.clipping,
      clipping_ratio: round(frame.clippingRatio, 4),
      timestamp_ms: frame.timestamp_ms
    };
    if (frame.diagnostics) payload.diagnostics = frame.diagnostics;
    return payload;
  }

  function notifyFrame(frame) {
    if (!frameCallbacks.size || !frame) return;
    var nowMs = typeof frame.timestamp_ms === "number" ? frame.timestamp_ms : 0;
    var interval = state.diagnostics.frameIntervalMs;
    if (state.lastDiagnosticFrameMs && nowMs - state.lastDiagnosticFrameMs < interval) return;
    state.lastDiagnosticFrameMs = nowMs;
    var payload = toFramePayload(frame);
    frameCallbacks.forEach(function (cb) { cb(payload); });
  }

  // ---- T-605: 二段階イベント ----

  // 第1段。音名を持たない。UI は音ゲーのタイミング判定にだけ使う。
  function toAttackPayload(ev) {
    return {
      type: "attack",
      attack_id: ev.attack_id,
      // "energy" は音量の立ち上がり、"pitch_change" は前の音が鳴り終わらないうちに
      // 音名が変わったことから立てた attack（レガート）。後者は発音から 100ms ほど遅れて届く。
      source: ev.source || "energy",
      sample_index: ev.sample_index,
      timestamp_ms: ev.timestamp_ms,
      rms: round(ev.rms || 0, 5),
      peak: round(ev.peak || 0, 4),
      level_db: round(ev.levelDb || 0, 2),
      baseline_db: round(ev.baselineDb || 0, 2),
      rise_db: round(ev.riseDb || 0, 2),
      clipping: !!ev.clipping,
      pitch_deadline_ms: ev.pitchDeadlineMs
    };
  }

  // 第2段。attack_id で第1段と結ぶ。status が resolved のときだけ音名を持つ。
  function toPitchPayload(ev) {
    var payload = toEventPayload(ev);
    payload.type = "pitch";
    payload.attack_id = ev.attack_id;
    payload.attack_source = ev.attackSource || "energy";
    payload.status = ev.status;
    payload.reject_reason = ev.rejectReason || null;
    payload.legacy_type = ev.legacyType || null;
    payload.attack_timestamp_ms = ev.attack_timestamp_ms;
    payload.latency_ms = round(ev.latencyMs || 0, 2);
    payload.windows = ev.windows | 0;
    payload.ambiguous = !!ev.ambiguous;
    payload.answerable = ev.status === "resolved" &&
      isAnswerable({ ...payload, type: ev.legacyType });
    return payload;
  }

  function handleAttack(ev) {
    var payload = toAttackPayload(ev);
    attackCallbacks.forEach(function (cb) { cb(payload); });
    eventCallbacks.forEach(function (cb) { cb(payload); });
  }

  function handleCanonicalPitch(ev) {
    var payload = toPitchPayload(ev);
    pitchCallbacks.forEach(function (cb) { cb(payload); });
    if (ev.status !== "resolved" || !ev.legacyType) {
      // 確定できなかった attack も観測側へは必ず流す。KPI の分母を欠かさないため。
      eventCallbacks.forEach(function (cb) { cb(payload); });
      return;
    }
    // accepted pitch から legacy noteon / retrigger を一度だけ派生させる。
    var legacy = {};
    for (var key in ev) {
      if (Object.prototype.hasOwnProperty.call(ev, key)) legacy[key] = ev[key];
    }
    legacy.type = ev.legacyType;
    handleEngineEvent(legacy);
  }

  function handleWorkerEvent(ev) {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case "attack":
        handleAttack(ev);
        break;
      case "pitch":
        handleCanonicalPitch(ev);
        break;
      case "calibration":
        handleCalibration(ev);
        break;
      case "pitch_observation":
        // 観測は Worker 側で固定 hop ごとに出る。描画 FPS には依存しない。
        state.lastFrame = ev;
        notifyFrame(ev);
        break;
      case "legacy_detection":
        // full mode の音名は canonical pitch を正本にする。
        // ここから配るのは canonical に対応物がない noteoff だけ。
        if (ev.detection && ev.detection.type === "noteoff") handleEngineEvent(ev.detection);
        break;
      case "recording":
        if (state.recordingResolve) {
          state.recordingResolve({
            sampleRate: ev.sampleRate,
            truncated: !!ev.truncated,
            // 録音先頭のストリーム位置。イベントの timestamp_ms と同じ原点なので、
            // 後から WAV の中の位置と take を突き合わせられる。
            startSampleIndex: typeof ev.startSampleIndex === "number" ? ev.startSampleIndex : null,
            samples: typeof ev.sampleCount === "number"
              ? new Float32Array(ev.samples, 0, ev.sampleCount)
              : new Float32Array(ev.samples)
          });
          state.recordingResolve = null;
        }
        break;
      case "record_state":
        state.recording = !!ev.recording;
        break;
      case "stream_error":
      case "fatal":
        state.lastWorkerError = ev;
        break;
      default:
        break;
    }
  }

  // ---- メインループ（描画専用） ----

  function updateDisplay(frame) {
    if (!state.display) return;
    if (!frame) {
      state.display.textContent = "-";
      return;
    }
    if (frame.calibrating) state.display.textContent = "調整中…";
    else if (frame.clipping) state.display.textContent = "入力大";
    else if (frame.note && !frame.heldEffectiveInTargetRange) state.display.textContent = "音域外";
    else if (frame.candidateNote && frame.ambiguous) state.display.textContent = "判定保留";
    else state.display.textContent = frame.note ? (NOTE_DISPLAY[frame.note] || frame.note) : "-";
  }

  // full mode ではこのループは描画しかしない。検出結果を決める時計から rAF を外すのが
  // T-605 の要件なので、ここで engine.process を呼ぶのは legacy_pitch_only のときだけ。
  function renderLoop(timestamp) {
    if (!state.running) return;

    if (state.capability.twoStage) {
      if (state.vizAnalyser && state.vizData) state.vizAnalyser.getByteFrequencyData(state.vizData);
    } else if (state.engine) {
      var frame = state.engine.process(timestamp);
      state.lastFrame = frame;
      notifyFrame(frame);
    } else {
      return;
    }

    drawEq(state.lastFrame);
    updateDisplay(state.lastFrame);
    state.animationFrameId = requestAnimationFrame(renderLoop);
  }

  // ---- T-605: capability 判定と経路構築 ----

  function twoStageError(reason, message) {
    var err = new Error(message || reason);
    err.reason = reason;
    return err;
  }

  function setCapability(mode, reason, message) {
    state.capability = {
      mode: mode,
      twoStage: mode === "full",
      reason: reason || null,
      message: message || ""
    };
    return state.capability;
  }

  // 表示用 FFT だけを作る。判定は Worker 側の共有 processor が生 PCM から行うので、
  // ここで作る filter は見た目のためだけのもの。
  function buildVisualizerChain(audioContext, source) {
    var defaults = window.OnkanPitchEngine.getDefaults();
    var highpass1 = audioContext.createBiquadFilter();
    highpass1.type = "highpass";
    highpass1.frequency.value = defaults.highpassHz;
    highpass1.Q.value = 0.71;

    var highpass2 = audioContext.createBiquadFilter();
    highpass2.type = "highpass";
    highpass2.frequency.value = defaults.highpassHz;
    highpass2.Q.value = 0.71;

    var lowpass = audioContext.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = defaults.lowpassHz;
    lowpass.Q.value = 0.71;

    var vizAnalyser = audioContext.createAnalyser();
    vizAnalyser.fftSize = defaults.vizFftSize;
    vizAnalyser.smoothingTimeConstant = 0.75;

    source.connect(highpass1);
    highpass1.connect(highpass2);
    highpass2.connect(lowpass);
    lowpass.connect(vizAnalyser);

    state.vizChain = [highpass1, highpass2, lowpass];
    state.vizAnalyser = vizAnalyser;
    state.vizData = new Uint8Array(vizAnalyser.frequencyBinCount);
  }

  function startWorker(audioContext) {
    var worker;
    try {
      worker = new window.Worker(PITCH_WORKER_URL);
    } catch (err) {
      return Promise.reject(twoStageError("worker_construct_failed", (err && err.message) || String(err)));
    }
    state.worker = worker;

    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(twoStageError("worker_ready_timeout", "Worker が " + WORKER_READY_TIMEOUT_MS + "ms 以内に応答しませんでした。"));
      }, WORKER_READY_TIMEOUT_MS);

      worker.onerror = function (event) {
        clearTimeout(timer);
        reject(twoStageError("worker_error", (event && event.message) || "worker error"));
      };
      worker.onmessage = function (event) {
        var message = event.data || {};
        if (message.type === "ready") {
          clearTimeout(timer);
          worker.onmessage = function (next) {
            if (state.worker === worker) handleWorkerEvent(next.data);
          };
          resolve(message);
          return;
        }
        if (message.type === "fatal") {
          clearTimeout(timer);
          reject(twoStageError(message.reason || "worker_fatal", message.message || "worker fatal"));
        }
      };

      var options = effectiveEngineOptions();
      options.diagnostics = state.diagnostics.enabled;
      worker.postMessage({
        type: "init",
        sampleRate: audioContext.sampleRate,
        enginePath: ENGINE_URL,
        emitObservations: true,
        options: options
      });
    });
  }

  function attachWorkletNode(audioContext, source) {
    var node;
    try {
      node = new window.AudioWorkletNode(audioContext, "onkan-onset", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        processorOptions: { blockSamples: 128 }
      });
    } catch (err) {
      throw twoStageError("worklet_node_failed", (err && err.message) || String(err));
    }
    state.worklet = node;

    // port を直接渡せない環境のための中継。渡せた場合、worklet はこちらへ送ってこない。
    node.port.onmessage = function (event) {
      var message = event.data;
      if (!state.worker || !message || message.type !== "pcm") return;
      state.worker.postMessage(message, [message.samples]);
    };
    try {
      var channel = new window.MessageChannel();
      state.worker.postMessage({ type: "attach" }, [channel.port1]);
      node.port.postMessage({ type: "sink" }, [channel.port2]);
    } catch (err) {
      // 直行 port を張れない環境でも、上で張った中継で動く。二段階自体は失敗にしない。
    }

    // 出力を destination へ繋がないと render callback が回らない実装がある。
    // 音は出さないので gain は 0 に固定する。
    var silencer = audioContext.createGain();
    silencer.gain.value = 0;
    source.connect(node);
    node.connect(silencer);
    silencer.connect(audioContext.destination);
    state.workletSilencer = silencer;
  }

  function startTwoStage(audioContext, source) {
    if (!window.Worker || !window.AudioWorkletNode || !audioContext.audioWorklet ||
        typeof audioContext.audioWorklet.addModule !== "function" ||
        typeof window.MessageChannel !== "function") {
      return Promise.reject(twoStageError("feature_unavailable", "この環境には AudioWorklet または Worker がありません。"));
    }
    return audioContext.audioWorklet.addModule(ONSET_WORKLET_URL).catch(function (err) {
      throw twoStageError("worklet_module_failed", (err && err.message) || String(err));
    }).then(function () {
      if (state.audioContext !== audioContext) return;
      return startWorker(audioContext);
    }).then(function () {
      if (state.audioContext !== audioContext) return;
      attachWorkletNode(audioContext, source);
      buildVisualizerChain(audioContext, source);
    });
  }

  function teardownTwoStage() {
    if (state.worklet) {
      try { state.worklet.port.postMessage({ type: "stop" }); } catch (e) { /* noop */ }
      try { state.worklet.disconnect(); } catch (e) { /* noop */ }
      state.worklet = null;
    }
    if (state.workletSilencer) {
      try { state.workletSilencer.disconnect(); } catch (e) { /* noop */ }
      state.workletSilencer = null;
    }
    if (state.worker) {
      try { state.worker.postMessage({ type: "stop" }); } catch (e) { /* noop */ }
      try { state.worker.terminate(); } catch (e) { /* noop */ }
      state.worker = null;
    }
  }

  function teardownVisualizerChain() {
    if (state.vizChain) {
      for (var i = 0; i < state.vizChain.length; i += 1) {
        try { state.vizChain[i].disconnect(); } catch (e) { /* noop */ }
      }
      state.vizChain = null;
    }
    state.vizAnalyser = null;
    state.vizData = null;
  }

  // 二段階が使えない環境では、明示的に legacy_pitch_only へ落とす。
  // attack、timing grade、正式 timing KPI はこの経路では作らない。
  function startLegacyOnly(audioContext, source) {
    var engineOptions = effectiveEngineOptions();
    engineOptions.diagnostics = state.diagnostics.enabled;
    engineOptions.audioContext = audioContext;
    engineOptions.source = source;
    engineOptions.onEvent = handleEngineEvent;
    var engine = window.OnkanPitchEngine.create(engineOptions);
    state.engine = engine;
    state.vizAnalyser = engine.vizAnalyser;
    state.vizData = engine.vizData;
  }

  function isCalibrating() {
    if (state.capability.twoStage) {
      return !state.lastFrame || !!state.lastFrame.calibrating;
    }
    var status = state.engine && state.engine.getStatus ? state.engine.getStatus() : null;
    return !!(status && status.calibrating);
  }

  // 初期静音校正が終わるまで「利用可能」にしない。最大2.5秒で安全に抜ける。
  function waitForCalibration() {
    return new Promise(function (resolve) {
      state.calibrationResolve = resolve;
      var startedAt = performance.now();
      function poll() {
        if (!state.running || !isCalibrating() || performance.now() - startedAt >= 2500) {
          state.calibrationTimerId = null;
          state.calibrationResolve = null;
          resolve(state.running);
          return;
        }
        state.calibrationTimerId = setTimeout(poll, 50);
      }
      poll();
    });
  }

  // ---- 公開 API ----

  function init() {
    if (state.initialized) {
      // すでに初期化済み → resume だけ試みる
      if (state.audioContext && state.audioContext.state === "suspended") {
        return state.audioContext.resume().then(function () { return true; });
      }
      return Promise.resolve(true);
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject(new Error(unsupportedMediaMessage()));
    }
    var AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) {
      return Promise.reject(new Error("AudioContext に対応していません。"));
    }
    if (!window.OnkanPitchEngine) {
      return Promise.reject(new Error("音検出エンジン (pitch-engine.js) を読み込めませんでした。"));
    }

    // getUserMedia（音楽検出向けにブラウザのノイズ抑制はオフ）
    var generation = ++state.inputGeneration;
    function current() { return state.inputGeneration === generation; }
    return navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
      },
      video: false
    }).then(function (stream) {
      if (!current()) {
        stream.getTracks().forEach(function (track) { track.stop(); });
        return false;
      }
      // AudioContext や source の作成で失敗しても stop で track を解放できる順に代入。
      state.stream = stream;
      var audioContext = new AudioContextImpl();
      state.audioContext = audioContext;
      var source = audioContext.createMediaStreamSource(stream);
      var audioTrack = stream.getAudioTracks && stream.getAudioTracks()[0];

      state.source = source;
      state.inputSettings = audioTrack && audioTrack.getSettings ? audioTrack.getSettings() : null;
      state.initialized = true;
      state.running = true;

      // full 二段階は AudioWorklet と Worker の両方が feature detect でき、
      // かつ module load と processor 生成まで成功したときだけ使う。
      // どれか一つでも欠けたら黙って劣化させず、明示警告付きで legacy_pitch_only にする。
      return startTwoStage(audioContext, source).then(function () {
        if (current()) setCapability("full", null, "");
      }).catch(function (err) {
        if (!current()) return;
        teardownTwoStage();
        teardownVisualizerChain();
        startLegacyOnly(audioContext, source);
        setCapability(
          "legacy_pitch_only",
          (err && err.reason) || "two_stage_unavailable",
          "この端末では二段階検出 (AudioWorklet + Worker) を開始できませんでした。" +
          "タイミング判定なしの音程検出だけで動作します。理由: " + ((err && err.message) || "unknown")
        );
      }).then(function () {
        if (!current()) return false;
        // 共有参照（他モジュールから使えるように）
        window.sharedAudioContext = audioContext;
        window.sharedAnalyser = state.vizAnalyser;

        // AudioContext が suspended なら resume
        var ready = audioContext.state === "suspended"
          ? audioContext.resume()
          : Promise.resolve();

        return ready.then(function () {
          if (!current()) return false;
          state.animationFrameId = requestAnimationFrame(renderLoop);
          return waitForCalibration();
        });
      });
    }).catch(function (err) {
      if (!current()) return false;
      // 許可後の初期化失敗でも、取得できたマイクを使い続けない。
      if (state.stream) stop().catch(function () {});
      throw new Error(explainGetUserMediaError(err));
    });
  }

  function resume() {
    if (state.audioContext && state.audioContext.state === "suspended") {
      return state.audioContext.resume().then(function () { return state.initialized; });
    }
    return Promise.resolve(state.initialized);
  }

  function stop() {
    state.inputGeneration += 1;
    var audioContext = state.audioContext;
    state.running = false;
    // environment profile は track_ended で失効する。次の getUserMedia へ持ち越さない。
    state.calibrationOptions = null;
    state.lastCalibration = null;

    if (state.animationFrameId) {
      cancelAnimationFrame(state.animationFrameId);
      state.animationFrameId = null;
    }
    if (state.calibrationTimerId) {
      clearTimeout(state.calibrationTimerId);
      state.calibrationTimerId = null;
    }
    if (state.calibrationResolve) {
      state.calibrationResolve(false);
      state.calibrationResolve = null;
    }

    teardownTwoStage();
    teardownVisualizerChain();

    if (state.engine) {
      state.engine.dispose();
      state.engine = null;
    }

    if (state.stream) {
      state.stream.getTracks().forEach(function (track) { track.stop(); });
      state.stream = null;
    }

    state.audioContext = null;
    state.source = null;
    state.initialized = false;
    state.lastFrame = null;
    state.inputSettings = null;
    state.lastDiagnosticFrameMs = 0;
    setCapability("unknown", null, "");

    if (state.display) state.display.textContent = "-";
    drawIdle();

    if (audioContext && audioContext.state !== "closed") {
      return audioContext.close();
    }
    return Promise.resolve();
  }

  function onDetection(callback) {
    callbacks.add(callback);
    return function () { callbacks.delete(callback); };
  }

  // noteon / retrigger / noteoff と、full mode では attack / pitch も受ける観測用購読。
  function onEvent(callback) {
    eventCallbacks.add(callback);
    return function () { eventCallbacks.delete(callback); };
  }

  // 第1段。音が鳴った瞬間だけを受ける。音名は持たない。
  // legacy_pitch_only では一度も呼ばれない。
  function onAttack(callback) {
    attackCallbacks.add(callback);
    return function () { attackCallbacks.delete(callback); };
  }

  // 第2段。attack_id で第1段と結ぶ terminal pitch。resolved 以外も届く。
  function onPitch(callback) {
    pitchCallbacks.add(callback);
    return function () { pitchCallbacks.delete(callback); };
  }

  // 校正・再調整。started / ready / failed / needs_recalibration を受ける。
  // 環境が急変したとき、閾値を跳ね上げる代わりにここへ通知が来る。
  function onCalibration(callback) {
    calibrationCallbacks.add(callback);
    return function () { calibrationCallbacks.delete(callback); };
  }

  // ---- T-605: 任意 PCM 録音 ----
  //
  // 録音は明示操作のときだけ行う。常時録音しない。
  // 記録されるのは filter を通す前の生 PCM なので、同じ PCM を createProcessor へ
  // 流し直せば、そのときのライブ判定をそのまま再現できる。

  function startRecording(maxSeconds) {
    if (!state.worker) return false;
    state.worker.postMessage({ type: "record", enabled: true, maxSeconds: maxSeconds || 180 });
    return true;
  }

  function stopRecording() {
    if (!state.worker) return Promise.resolve(null);
    if (state.recordingResolve) return Promise.reject(new Error("録音の取り出しが既に進行中です。"));
    return new Promise(function (resolve) {
      state.recordingResolve = resolve;
      state.worker.postMessage({ type: "export" });
    });
  }

  function isRecording() {
    return !!state.recording;
  }

  function getCapability() {
    return {
      mode: state.capability.mode,
      twoStage: state.capability.twoStage,
      reason: state.capability.reason,
      message: state.capability.message,
      timingKpiAvailable: state.capability.twoStage
    };
  }

  // 間引いた診断フレーム購読。
  function onFrame(callback) {
    frameCallbacks.add(callback);
    return function () { frameCallbacks.delete(callback); };
  }

  function setDiagnostics(partial) {
    var next = partial && typeof partial === "object" ? partial : { enabled: !!partial };
    if (next.enabled !== undefined) state.diagnostics.enabled = !!next.enabled;
    if (next.frameIntervalMs !== undefined) {
      state.diagnostics.frameIntervalMs = clampNumber(next.frameIntervalMs, 0, 2000, 100);
    }
    if (state.engine && state.engine.updateOptions) {
      state.engine.updateOptions({ diagnostics: state.diagnostics.enabled });
    }
    if (state.worker) {
      state.worker.postMessage({ type: "options", options: { diagnostics: state.diagnostics.enabled } });
    }
    return getDiagnostics();
  }

  function getDiagnostics() {
    return {
      enabled: state.diagnostics.enabled,
      frameIntervalMs: state.diagnostics.frameIntervalMs
    };
  }

  function attachVisualizer(canvas, display) {
    state.canvas = canvas || null;
    state.ctx = canvas ? canvas.getContext("2d") : null;
    state.display = display || null;
    drawIdle();
  }

  // ---- ユーザーチューニング API ----

  function setTuning(partial) {
    var merged = {
      octave: partial && partial.octave !== undefined ? partial.octave : state.tuning.octave,
      sensitivity: partial && partial.sensitivity !== undefined ? partial.sensitivity : state.tuning.sensitivity,
      noteLength: partial && partial.noteLength !== undefined ? partial.noteLength : state.tuning.noteLength
    };
    state.tuning = normalizeTuning(merged);
    try {
      localStorage.setItem(TUNING_KEY, JSON.stringify(state.tuning));
    } catch (e) { /* プライベートモード等では保存しない */ }
    dispatchEngineOptions();
    return getTuning();
  }

  /**
   * T-608: environment profile 由来の engine option を適用する。
   * 現在の MediaStream にしか属さないので、localStorage へも IndexedDB へも保存しない。
   * 渡された値は engine の既知 option だけが効く（updateOptions が DEFAULTS で濾す）。
   */
  function applyCalibration(options) {
    state.calibrationOptions = options && typeof options === "object" ? options : null;
    dispatchEngineOptions();
    return state.calibrationOptions;
  }

  function clearCalibration() {
    return applyCalibration(null);
  }

  function getCalibrationOptions() {
    return state.calibrationOptions;
  }

  function getTuning() {
    return {
      octave: state.tuning.octave,
      sensitivity: state.tuning.sensitivity,
      noteLength: state.tuning.noteLength
    };
  }

  function getInputNotice() {
    var settings = state.inputSettings;
    if (!settings) return "";
    var enabled = [];
    if (settings.echoCancellation === true) enabled.push("エコー除去");
    if (settings.noiseSuppression === true) enabled.push("ノイズ抑制");
    if (settings.autoGainControl === true) enabled.push("自動音量調整");
    if (!enabled.length) return "";
    return "端末側で" + enabled.join("・") + "が有効です。検出が揺れる場合は別ブラウザも試してください。";
  }

  // 公開インターフェース
  window.onkanPitchDetector = {
    init: init,
    resume: resume,
    stop: stop,
    onDetection: onDetection,
    onEvent: onEvent,
    onFrame: onFrame,
    onAttack: onAttack,
    onPitch: onPitch,
    onCalibration: onCalibration,
    getCapability: getCapability,
    getLastCalibration: function () { return state.lastCalibration; },
    startRecording: startRecording,
    stopRecording: stopRecording,
    isRecording: isRecording,
    setDiagnostics: setDiagnostics,
    getDiagnostics: getDiagnostics,
    isAnswerable: isAnswerable,
    attachVisualizer: attachVisualizer,
    setTuning: setTuning,
    getTuning: getTuning,
    applyCalibration: applyCalibration,
    clearCalibration: clearCalibration,
    getCalibrationOptions: getCalibrationOptions,
    getInputNotice: getInputNotice,
    isReady: function () { return state.initialized; },
    getStatus: function () {
      // full mode に engine インスタンスは無い。最後に Worker から届いた観測を状態として使う。
      var frame = state.lastFrame;
      var engineStatus = state.engine ? state.engine.getStatus() : (frame ? {
        state: frame.state,
        note: frame.note,
        rawNote: frame.heldRawNote || null,
        rawMidi: typeof frame.heldRawMidi === "number" ? frame.heldRawMidi : null,
        effectiveNote: frame.note,
        effectiveMidi: typeof frame.heldEffectiveMidi === "number" ? frame.heldEffectiveMidi : null,
        displayNote: frame.note,
        rawInTargetRange: !!frame.rawInTargetRange,
        effectiveInTargetRange: !!frame.heldEffectiveInTargetRange,
        octaveShift: frame.octaveShift,
        noiseFloor: frame.noiseFloor,
        startGate: frame.startGate,
        calibrating: !!frame.calibrating,
        clipping: !!frame.clipping,
        confidence: frame.confidence
      } : null);
      return {
        initialized: state.initialized,
        running: state.running,
        state: engineStatus ? engineStatus.state : "stopped",
        note: engineStatus ? engineStatus.note : null,
        rawNote: engineStatus ? engineStatus.rawNote : null,
        rawMidi: engineStatus ? engineStatus.rawMidi : null,
        effectiveNote: engineStatus ? engineStatus.effectiveNote : null,
        effectiveMidi: engineStatus ? engineStatus.effectiveMidi : null,
        displayNote: engineStatus ? engineStatus.displayNote : null,
        rawInTargetRange: engineStatus ? !!engineStatus.rawInTargetRange : false,
        effectiveInTargetRange: engineStatus ? !!engineStatus.effectiveInTargetRange : false,
        octaveShift: engineStatus ? engineStatus.octaveShift : state.tuning.octave,
        noiseFloor: engineStatus ? engineStatus.noiseFloor : 0,
        startGate: engineStatus ? engineStatus.startGate : 0,
        calibrating: engineStatus ? !!engineStatus.calibrating : false,
        clipping: engineStatus ? !!engineStatus.clipping : false,
        confidence: engineStatus ? engineStatus.confidence : 0,
        capability: getCapability(),
        diagnostics: getDiagnostics(),
        inputSettings: state.inputSettings
      };
    }
  };
})();
