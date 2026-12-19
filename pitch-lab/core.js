/**
 * 音程検出ラボの DOM 非依存コア（T-603 baseline）。
 *
 * ここは出題順、採点、集計、JSONL/CSV 生成だけを持つ。
 * DOM / MediaStream / AudioContext / detector.js へ依存しないので、Node のテストから直接呼べる。
 *
 * 重要な制約:
 * - 期待音（expected_note / expected_midi）はこのファイルの採点側だけが持つ。
 *   検出器・エンジンへ渡す値は buildDetectorOptions() だけが作り、期待音を含めない。
 * - T-603 は現行 noteon を測る baseline lab なので、attack 時刻と timing grade を生成しない。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.OnkanPitchLabCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var SCHEMA_VERSION = 1;
  var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  // 受理音域。detector/engine 側の受理音域と同じ 17 半音。
  var TARGET_MIN_MIDI = 60; // C4
  var TARGET_MAX_MIDI = 76; // E5
  var SWEEP_LENGTH = TARGET_MAX_MIDI - TARGET_MIN_MIDI + 1; // 17

  // T-605: capability を記録側にも残す。
  // full 二段階が使えない端末の take を、timing の測れる take と混ぜないため。
  var CAPABILITY_TWO_STAGE = "two_stage_v1";
  var CAPABILITY_LEGACY_ONLY = "legacy_pitch_only";
  var ATTACK_STAGE_TWO_STAGE = "two_stage_v1";
  var ATTACK_STAGE_LEGACY_ONLY = "not_produced_legacy_pitch_only";

  var MODES = {
    quick_sweep: {
      id: "quick_sweep",
      label: "Quick sweep（17音 × 3周 = 51問）",
      kind: "sweep",
      min_midi: TARGET_MIN_MIDI,
      max_midi: TARGET_MAX_MIDI,
      repeats: 3
    },
    full_sweep: {
      id: "full_sweep",
      label: "Full sweep（17音 × 10周 = 170問）",
      kind: "sweep",
      min_midi: TARGET_MIN_MIDI,
      max_midi: TARGET_MAX_MIDI,
      repeats: 10
    },
    octave_alternation: {
      id: "octave_alternation",
      label: "Octave alternation（5組 × 10往復 = 100問）",
      kind: "alternation",
      pairs: [[60, 72], [61, 73], [62, 74], [63, 75], [64, 76]],
      repeats: 10
    }
  };

  var RESULTS = [
    "exact",
    "octave_error",
    "other_error",
    "ambiguous",
    "no_output",
    "clipped",
    "out_of_range",
    "invalid"
  ];
  // invalid だけが trial を消費せず、正式 KPI の分母から外れる。
  var SCORED_RESULTS = [
    "exact",
    "octave_error",
    "other_error",
    "ambiguous",
    "no_output",
    "clipped",
    "out_of_range"
  ];
  // 検出器が音名を出したもの。coverage / accepted accuracy の分子になる。
  var ACCEPTED_RESULTS = ["exact", "octave_error", "other_error"];

  var INVALID_REASONS = [
    "wrong_key_pressed",
    "external_noise",
    "device_lost",
    "operator_error",
    "other"
  ];

  // ---- 音名ユーティリティ ----

  function midiToNote(midi) {
    var n = Number(midi);
    if (!isFinite(n)) return null;
    var rounded = Math.round(n);
    var index = ((rounded % 12) + 12) % 12;
    var octave = Math.floor(rounded / 12) - 1;
    return NOTE_NAMES[index] + octave;
  }

  function noteToMidi(note) {
    if (typeof note !== "string") return null;
    var match = /^([A-G])(#|b)?(-?\d+)$/.exec(note.trim());
    if (!match) return null;
    var base = NOTE_NAMES.indexOf(match[1]);
    if (base === -1) return null;
    if (match[2] === "#") base += 1;
    if (match[2] === "b") base -= 1;
    return base + (Number(match[3]) + 1) * 12;
  }

  // ---- 出題順 ----

  function clampInt(value, min, max, fallback) {
    var n = Number(value);
    if (!isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  function padId(index) {
    var text = String(index);
    while (text.length < 4) text = "0" + text;
    return text;
  }

  function makeTrial(index, midi, repeat) {
    return {
      trial_index: index,
      trial_id: "trial-" + padId(index),
      repeat: repeat,
      expected_midi: midi,
      expected_note: midiToNote(midi)
    };
  }

  /**
   * 固定の出題列を作る。seed も時刻も使わないので、同じ options なら常に同じ列になる。
   * sweep は必ず低い音から高い音への昇順で、1 周ごとに MIDI 60〜76 を欠落・重複なく含む。
   */
  function buildSequence(options) {
    var opts = options && typeof options === "object" ? options : {};
    var modeId = opts.mode || "quick_sweep";
    var mode = MODES[modeId];
    if (!mode) throw new Error("unknown lab mode: " + modeId);

    var repeats = clampInt(opts.repeats, 1, 100, mode.repeats);
    var trials = [];
    var index = 0;

    if (mode.kind === "sweep") {
      var minMidi = clampInt(opts.minMidi, 0, 127, mode.min_midi);
      var maxMidi = clampInt(opts.maxMidi, 0, 127, mode.max_midi);
      if (maxMidi < minMidi) throw new Error("maxMidi must not be lower than minMidi");
      for (var repeat = 1; repeat <= repeats; repeat += 1) {
        for (var midi = minMidi; midi <= maxMidi; midi += 1) {
          index += 1;
          trials.push(makeTrial(index, midi, repeat));
        }
      }
      return trials;
    }

    // alternation: 同音名・別オクターブを往復させる。
    for (var p = 0; p < mode.pairs.length; p += 1) {
      var pair = mode.pairs[p];
      for (var round = 1; round <= repeats; round += 1) {
        index += 1;
        trials.push(makeTrial(index, pair[0], round));
        index += 1;
        trials.push(makeTrial(index, pair[1], round));
      }
    }
    return trials;
  }

  function describeSequence(modeId, trials) {
    var mode = MODES[modeId];
    var midis = trials.map(function (trial) { return trial.expected_midi; });
    return {
      mode: modeId,
      min_midi: midis.length ? Math.min.apply(null, midis) : null,
      max_midi: midis.length ? Math.max.apply(null, midis) : null,
      repeats: mode ? mode.repeats : null,
      order: mode && mode.kind === "sweep" ? "ascending_sweeps" : "octave_pairs",
      primary_trials: trials.length
    };
  }

  // ---- 採点 ----

  function resolveDetectedMidi(pitchEvent) {
    if (!pitchEvent) return null;
    if (typeof pitchEvent.raw_midi === "number") return pitchEvent.raw_midi;
    if (typeof pitchEvent.detected_midi === "number") return pitchEvent.detected_midi;
    if (typeof pitchEvent.raw_note === "string") return noteToMidi(pitchEvent.raw_note);
    if (typeof pitchEvent.note === "string") return noteToMidi(pitchEvent.note);
    return null;
  }

  /**
   * 期待音と検出結果を突き合わせる純粋関数。
   * 正式 KPI は raw MIDI を正本にするので、オクターブ補正後の値では判定しない。
   */
  function classifyDetection(expectedNote, pitchEvent) {
    if (!pitchEvent) return "no_output";
    if (pitchEvent.invalid_reason) return "invalid";
    if (pitchEvent.no_output === true) return "no_output";
    if (pitchEvent.clipping === true || pitchEvent.reject_reason === "clipped") return "clipped";
    if (pitchEvent.reject_reason === "ambiguous" || pitchEvent.ambiguous === true) return "ambiguous";
    if (pitchEvent.reject_reason === "out_of_range") return "out_of_range";

    var detected = resolveDetectedMidi(pitchEvent);
    if (detected === null) return "no_output";
    if (pitchEvent.raw_in_target_range === false) return "out_of_range";

    var expected = noteToMidi(expectedNote);
    if (expected === null) throw new Error("expected note is not parseable: " + expectedNote);

    var diff = detected - expected;
    if (diff === 0) return "exact";
    if (Math.abs(diff) % 12 === 0) return "octave_error";
    return "other_error";
  }

  // ---- 集計 ----

  function round(value, digits) {
    var n = Number(value);
    if (!isFinite(n)) return null;
    return Number(n.toFixed(digits));
  }

  function percentile(sortedValues, fraction) {
    if (!sortedValues.length) return null;
    var position = (sortedValues.length - 1) * fraction;
    var lower = Math.floor(position);
    var upper = Math.ceil(position);
    if (lower === upper) return round(sortedValues[lower], 1);
    var weight = position - lower;
    return round(sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight, 1);
  }

  function ratio(numerator, denominator) {
    if (!denominator) return null;
    return round(numerator / denominator, 4);
  }

  function emptyCounts() {
    var counts = {};
    for (var i = 0; i < RESULTS.length; i += 1) counts[RESULTS[i]] = 0;
    return counts;
  }

  function chroma(midi) {
    return ((midi % 12) + 12) % 12;
  }

  /**
   * take 配列から KPI をまとめる。
   * - primary take だけを正式 KPI の対象にする。
   * - invalid は trial を消費しないので分母から外す。
   */
  function summarizeAttempts(attempts) {
    var takes = Array.isArray(attempts) ? attempts : [];
    var primary = [];
    var invalid = 0;
    var duplicates = 0;

    for (var i = 0; i < takes.length; i += 1) {
      var take = takes[i];
      if (!take || typeof take.result !== "string") continue;
      if (take.result === "invalid") invalid += 1;
      duplicates += take.duplicate_event_count || 0;
      if (take.is_primary === true && take.result !== "invalid") primary.push(take);
    }

    var counts = emptyCounts();
    var byNote = {};
    var confusion = {};
    var latencies = [];
    // attack から terminal pitch までの実測遅延。人間の反応時間を含まない。
    var terminalLatencies = [];
    var withAttack = 0;
    var chromaHits = 0;

    for (var j = 0; j < primary.length; j += 1) {
      var t = primary[j];
      var result = t.result;
      counts[result] = (counts[result] || 0) + 1;

      var noteKey = t.expected_note;
      if (!byNote[noteKey]) byNote[noteKey] = { scored: 0, counts: emptyCounts() };
      byNote[noteKey].scored += 1;
      byNote[noteKey].counts[result] += 1;

      if (ACCEPTED_RESULTS.indexOf(result) !== -1) {
        var detectedKey = t.raw_detected_note || "unknown";
        var pairKey = noteKey + "->" + detectedKey;
        if (!confusion[pairKey]) {
          confusion[pairKey] = { expected_note: noteKey, detected_note: detectedKey, count: 0 };
        }
        confusion[pairKey].count += 1;
        if (typeof t.detected_midi === "number" && chroma(t.detected_midi) === chroma(t.expected_midi)) {
          chromaHits += 1;
        }
      }
      if (typeof t.prompt_to_pitch_ms === "number") latencies.push(t.prompt_to_pitch_ms);
      if (typeof t.attack_to_pitch_ms === "number") terminalLatencies.push(t.attack_to_pitch_ms);
      if (t.attack_id !== null && t.attack_id !== undefined) withAttack += 1;
    }

    var scored = primary.length;
    var accepted = counts.exact + counts.octave_error + counts.other_error;

    var noteRows = Object.keys(byNote).map(function (note) {
      var row = byNote[note];
      return {
        expected_note: note,
        scored: row.scored,
        exact: row.counts.exact,
        octave_error: row.counts.octave_error,
        other_error: row.counts.other_error,
        ambiguous: row.counts.ambiguous,
        no_output: row.counts.no_output,
        clipped: row.counts.clipped,
        out_of_range: row.counts.out_of_range,
        exact_recall: ratio(row.counts.exact, row.scored)
      };
    }).sort(function (a, b) {
      return noteToMidi(a.expected_note) - noteToMidi(b.expected_note);
    });

    var worst = null;
    for (var k = 0; k < noteRows.length; k += 1) {
      var row = noteRows[k];
      if (row.exact_recall === null) continue;
      if (!worst || row.exact_recall < worst.exact_recall) worst = row;
    }

    latencies.sort(function (a, b) { return a - b; });
    terminalLatencies.sort(function (a, b) { return a - b; });

    return {
      record_type: "summary",
      schema_version: SCHEMA_VERSION,
      total_takes: takes.length,
      primary_scored: scored,
      invalid_takes: invalid,
      duplicate_events: duplicates,
      counts: counts,
      exact_recall: ratio(counts.exact, scored),
      accepted: accepted,
      accepted_accuracy: ratio(counts.exact, accepted),
      coverage: ratio(accepted, scored),
      octave_error_rate: ratio(counts.octave_error, scored),
      other_error_rate: ratio(counts.other_error, scored),
      ambiguous_rate: ratio(counts.ambiguous, scored),
      no_output_rate: ratio(counts.no_output, scored),
      clipped_rate: ratio(counts.clipped, scored),
      out_of_range_rate: ratio(counts.out_of_range, scored),
      // オクターブを無視する診断値。合格判定には使わない。
      raw_chroma_accuracy: ratio(chromaHits, accepted),
      // 出題表示から noteon までの往復時間。人間の反応時間を含む参考値であり、
      // attack 誤差 KPI ではない。
      prompt_to_pitch_ms: {
        p50: percentile(latencies, 0.5),
        p95: percentile(latencies, 0.95),
        p99: percentile(latencies, 0.99)
      },
      // T-605 の正式 KPI。attack から terminal pitch までの実測遅延。
      attack_to_pitch_ms: {
        p50: percentile(terminalLatencies, 0.5),
        p95: percentile(terminalLatencies, 0.95),
        p99: percentile(terminalLatencies, 0.99)
      },
      takes_with_attack: withAttack,
      attack_coverage: ratio(withAttack, scored),
      by_note: noteRows,
      confusion: Object.keys(confusion).map(function (key) { return confusion[key]; })
        .sort(function (a, b) { return b.count - a.count; }),
      worst_group: worst
        ? { expected_note: worst.expected_note, exact_recall: worst.exact_recall, scored: worst.scored }
        : null
    };
  }

  // ---- 検出器へ渡す設定 ----

  /**
   * 検出器・エンジンへ渡してよい設定はこの関数の戻り値だけにする。
   * 期待音、期待 MIDI、出題列を絶対に含めない。
   */
  function buildDetectorOptions(preferences) {
    var prefs = preferences && typeof preferences === "object" ? preferences : {};
    return {
      diagnostics: {
        enabled: prefs.diagnostics !== false,
        frameIntervalMs: clampInt(prefs.frameIntervalMs, 0, 2000, 100)
      }
    };
  }

  // ---- セッション ----

  function isoStamp(date) {
    return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  }

  function defaultSuffix(seed) {
    var text = String(seed);
    var hash = 0;
    for (var i = 0; i < text.length; i += 1) {
      hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
    }
    return ("0000" + hash.toString(16)).slice(-4);
  }

  function makeSessionRecord(options, trials) {
    var opts = options && typeof options === "object" ? options : {};
    var startedAt = opts.startedAt ? new Date(opts.startedAt) : new Date();
    var suffix = opts.idSuffix || defaultSuffix(startedAt.getTime() + ":" + trials.length);
    var rawTuning = opts.tuning || {};
    var tuning = {
      octave: clampInt(rawTuning.octave, -2, 2, 0),
      sensitivity: clampInt(rawTuning.sensitivity, 0, 100, 50),
      note_length: clampInt(
        rawTuning.note_length !== undefined ? rawTuning.note_length : rawTuning.noteLength,
        0,
        100,
        25
      )
    };

    // capability は検出器が実際に開始できた経路を写すだけ。ここで昇格させない。
    var capability = opts.capability && typeof opts.capability === "object" ? opts.capability : {};
    var twoStage = capability.twoStage === true || capability.mode === CAPABILITY_TWO_STAGE;
    var capabilityMode = twoStage ? CAPABILITY_TWO_STAGE : CAPABILITY_LEGACY_ONLY;

    var nonComparable = [];
    // オクターブ補正が入ったセッションは raw 正式 KPI として比較できない。
    if (tuning.octave !== 0) nonComparable.push("octave_correction_non_zero");

    var context = opts.context || {};
    return {
      record_type: "session",
      schema_version: SCHEMA_VERSION,
      session_id: opts.sessionId || isoStamp(startedAt) + "-" + suffix,
      started_at: startedAt.toISOString(),
      engine_version: opts.engineVersion || "working-tree",
      capability_mode: capabilityMode,
      capability_checks: {
        audio_worklet: twoStage,
        worker: twoStage,
        onset_module_loaded: twoStage,
        pitch_worker_loaded: twoStage,
        fallback_reason: twoStage ? null : (capability.reason || "two_stage_unavailable")
      },
      attack_stage: twoStage ? ATTACK_STAGE_TWO_STAGE : ATTACK_STAGE_LEGACY_ONLY,
      // attack 時刻と terminal 遅延が測れるかどうか。
      // 目標拍を持たない昇順スイープなので timing grade はどちらのモードでも作らない。
      timing_kpi_available: twoStage,
      comparable: nonComparable.length === 0,
      non_comparable_reasons: nonComparable,
      mode: opts.mode || "quick_sweep",
      sequence: describeSequence(opts.mode || "quick_sweep", trials),
      context: {
        instrument: context.instrument || "",
        timbre: context.timbre || "",
        dynamics: context.dynamics || "",
        distance_m: context.distance_m !== undefined ? context.distance_m : null,
        environment: context.environment || "",
        device_label: context.device_label || ""
      },
      browser: opts.browser || { user_agent: "", secure_context: null, screen: null },
      audio: opts.audio || { sample_rate: null, track_settings: {}, requested_constraints: {} },
      tuning: tuning,
      profile_id: null,
      // 録音を取った場合だけ埋まる。リプレイ側の唯一の手掛かりなので session 側に置く。
      recording: null,
      // キャリブレーションで検出器へ実際に渡した設定。これが無いと、校正済みで録った音を
      // 未校正の設定で流し直すことになり、live と replay の差が校正差なのか変更差なのか
      // 分けられなくなる。
      engine_options: null
    };
  }

  // JSON へそのまま載る値だけを写す。関数や巨大配列を記録へ持ち込まない。
  function plainOptions(options) {
    if (!options || typeof options !== "object") return null;
    var out = {};
    var keys = Object.keys(options);
    for (var i = 0; i < keys.length; i += 1) {
      var value = options[keys[i]];
      if (typeof value === "number" || typeof value === "boolean" || typeof value === "string" || value === null) {
        out[keys[i]] = value;
      } else if (Array.isArray(value) && value.every(function (item) { return typeof item === "number"; })) {
        out[keys[i]] = value.slice();
      }
    }
    return out;
  }

  // 録音の上限秒数。worker は開始時にこの長さぶんの Float32Array を一度に確保するので、
  // 「足りない」と「端末の空きを食い潰す」の間を出題数から決める。
  // 1 出題あたり 3.5 秒は自動送りでの実測目安。
  var RECORDING_SECONDS_PER_TRIAL = 3.5;
  var RECORDING_MARGIN_SECONDS = 20;
  var RECORDING_MAX_SECONDS = 600;

  function recordingBudgetSeconds(trialCount) {
    var trials = Number(trialCount);
    if (!isFinite(trials) || trials <= 0) return RECORDING_MAX_SECONDS;
    return Math.min(
      RECORDING_MAX_SECONDS,
      Math.ceil(trials * RECORDING_SECONDS_PER_TRIAL) + RECORDING_MARGIN_SECONDS
    );
  }

  /**
   * 録音メタを記録用の形へ正規化する。
   * start_sample_index はイベント timestamp_ms と同じストリーム原点で、
   * これがあると WAV の中の位置と take を標本単位で対応付けられる。
   * 取れなかった場合は null のままにし、後段で順序合わせへ落とす。
   */
  function normalizeRecordingInfo(info) {
    if (!info) return null;
    var rate = Number(info.sample_rate);
    var startIndex = Number(info.start_sample_index);
    var count = Number(info.sample_count);
    return {
      file_name: info.file_name || null,
      sample_format: info.sample_format || "float32",
      sample_rate: isFinite(rate) && rate > 0 ? Math.round(rate) : null,
      start_sample_index: isFinite(startIndex) && startIndex >= 0 ? Math.round(startIndex) : null,
      sample_count: isFinite(count) && count >= 0 ? Math.round(count) : null,
      duration_ms: isFinite(count) && isFinite(rate) && rate > 0 ? Math.round((count / rate) * 1000) : null,
      truncated: !!info.truncated
    };
  }

  /**
   * lab セッションの状態機械。
   * 期待音を持つのはここと採点だけで、検出器へは渡さない。
   */
  function createSession(options) {
    var opts = options && typeof options === "object" ? options : {};
    var trials = buildSequence({ mode: opts.mode, repeats: opts.repeats });
    var session = makeSessionRecord(opts, trials);

    var takes = [];
    var cursor = 0;
    var attemptsByTrial = {};
    var primaryByTrial = {};
    var draft = null;

    function currentTrial() {
      return cursor < trials.length ? trials[cursor] : null;
    }

    function ensureDraft(nowMs) {
      if (draft) return draft;
      var trial = currentTrial();
      if (!trial) return null;
      draft = {
        trial: trial,
        attempt_index: (attemptsByTrial[trial.trial_id] || 0) + 1,
        started_at_ms: typeof nowMs === "number" ? nowMs : null,
        pitch_event: null,
        pitch_time_ms: null,
        attack_id: null,
        attack_time_ms: null,
        attack_count: 0,
        terminal_status: null,
        duplicate_event_count: 0,
        last_reject_reason: null,
        clipping_frames: 0,
        frames: 0,
        max_rms: 0,
        noise_floor: 0,
        start_gate: 0,
        event_log: []
      };
      return draft;
    }

    // 第1段。attack は音名を持たないので、ここで音名の判断には一切使わない。
    // 一つの take に複数 attack が来た場合、時刻の正本は最初の attack にする。
    function observeAttack(attack) {
      if (!attack) return null;
      var current = ensureDraft(attack.timestamp_ms);
      if (!current) return null;
      current.attack_count += 1;
      if (current.attack_id === null) {
        current.attack_id = attack.attack_id !== undefined ? attack.attack_id : null;
        current.attack_time_ms = typeof attack.timestamp_ms === "number" ? attack.timestamp_ms : null;
      }
      return current;
    }

    // 第2段。resolved 以外の terminal も、確定理由として残す。
    function observeTerminalPitch(pitch) {
      if (!pitch) return null;
      var current = ensureDraft(pitch.attack_timestamp_ms);
      if (!current) return null;
      current.terminal_status = pitch.status || null;
      if (current.attack_id === null && pitch.attack_id !== undefined) {
        current.attack_id = pitch.attack_id;
        current.attack_time_ms = typeof pitch.attack_timestamp_ms === "number"
          ? pitch.attack_timestamp_ms
          : null;
      }
      if (pitch.status !== "resolved" && !current.pitch_event && pitch.reject_reason) {
        current.last_reject_reason = pitch.reject_reason;
      }
      return current;
    }

    // 検出器イベントを受け取るだけ。期待音は渡さないし、ここから返さない。
    function observeEvent(event) {
      if (!event) return null;
      var current = ensureDraft(event.timestamp_ms);
      if (!current) return null;
      current.event_log.push(event);
      if (current.event_log.length > 40) current.event_log.shift();
      if (event.type !== "noteon" && event.type !== "retrigger") return current;
      if (current.pitch_event) {
        current.duplicate_event_count += 1;
        return current;
      }
      current.pitch_event = event;
      current.pitch_time_ms = typeof event.timestamp_ms === "number" ? event.timestamp_ms : null;
      return current;
    }

    function observeFrame(frame) {
      if (!frame) return null;
      var current = ensureDraft(frame.timestamp_ms);
      if (!current) return null;
      current.frames += 1;
      if (frame.clipping) current.clipping_frames += 1;
      if (typeof frame.rms === "number" && frame.rms > current.max_rms) current.max_rms = frame.rms;
      if (typeof frame.noise_floor === "number") current.noise_floor = frame.noise_floor;
      if (typeof frame.start_gate === "number") current.start_gate = frame.start_gate;
      if (!current.pitch_event && frame.reject_reason) current.last_reject_reason = frame.reject_reason;
      return current;
    }

    // 検出結果が無いまま確定する場合の理由。frame の reject_reason を優先する。
    function outcomeWithoutPitch(current) {
      if (current.last_reject_reason === "clipped") return "clipped";
      if (current.last_reject_reason === "ambiguous") return "ambiguous";
      if (current.last_reject_reason === "out_of_range") return "out_of_range";
      return "no_output";
    }

    function buildTake(current, result, invalidReason) {
      var trial = current.trial;
      var ev = current.pitch_event;
      var isPrimary = result !== "invalid" && !primaryByTrial[trial.trial_id];
      var hasLatency = ev && current.pitch_time_ms !== null && typeof current.started_at_ms === "number";

      return {
        record_type: "take",
        session_id: session.session_id,
        trial_id: trial.trial_id,
        take_id: "take-" + padId(takes.length + 1),
        trial_index: trial.trial_index,
        attempt_index: current.attempt_index,
        is_primary: isPrimary,
        repeat: trial.repeat,
        expected_note: trial.expected_note,
        expected_midi: trial.expected_midi,
        attack_stage: session.attack_stage,
        attack_id: current.attack_id,
        attack_time_ms: current.attack_time_ms,
        attack_count: current.attack_count,
        terminal_status: current.terminal_status,
        // attack から terminal pitch までの実測遅延。deadline KPI の正本。
        attack_to_pitch_ms: (current.attack_time_ms !== null && current.pitch_time_ms !== null)
          ? round(current.pitch_time_ms - current.attack_time_ms, 1)
          : null,
        // 昇順スイープには目標拍が無い。目標拍のない grade を捏造しない。
        timing_grade: null,
        prompt_to_pitch_ms: hasLatency ? round(current.pitch_time_ms - current.started_at_ms, 1) : null,
        pitch_time_ms: current.pitch_time_ms,
        raw_detected_note: ev ? (ev.raw_note || null) : null,
        effective_detected_note: ev ? (ev.effective_note || null) : null,
        display_detected_note: ev ? (ev.display_note || null) : null,
        detected_midi: ev ? resolveDetectedMidi(ev) : null,
        effective_detected_midi: ev && typeof ev.effective_midi === "number" ? ev.effective_midi : null,
        frequency_hz: ev && typeof ev.frequency_hz === "number" ? ev.frequency_hz : null,
        result: result,
        reject_reason: ev ? (ev.reject_reason || null) : current.last_reject_reason,
        answerable: ev ? ev.answerable === true : false,
        confidence: ev && typeof ev.confidence === "number" ? ev.confidence : null,
        candidate_margin: ev && typeof ev.candidate_margin === "number" ? ev.candidate_margin : null,
        octave_margin: ev && typeof ev.octave_margin === "number" ? ev.octave_margin : null,
        rms: ev && typeof ev.rms === "number" ? ev.rms : round(current.max_rms, 5),
        noise_floor: ev && typeof ev.noise_floor === "number" ? ev.noise_floor : round(current.noise_floor, 5),
        start_gate: ev && typeof ev.start_gate === "number" ? ev.start_gate : round(current.start_gate, 5),
        clipping: ev ? ev.clipping === true : current.clipping_frames > 0,
        duplicate_event_count: current.duplicate_event_count,
        invalid_reason: invalidReason || null
      };
    }

    // commitTake 後は undo できない。確定済み primary の結果を書き換えない。
    function commitTake(overrides) {
      var current = ensureDraft();
      if (!current) return null;
      var opt = overrides || {};
      var invalidReason = opt.invalid_reason || null;
      var forced = invalidReason ? "invalid" : (opt.result || null);
      if (forced && RESULTS.indexOf(forced) === -1) throw new Error("unknown take result: " + forced);

      var result = forced;
      if (!result) {
        result = current.pitch_event
          ? classifyDetection(current.trial.expected_note, current.pitch_event)
          : outcomeWithoutPitch(current);
      }

      var take = buildTake(current, result, invalidReason);
      takes.push(take);
      attemptsByTrial[current.trial.trial_id] = current.attempt_index;
      if (take.is_primary) primaryByTrial[current.trial.trial_id] = take.take_id;
      draft = null;
      return take;
    }

    // invalid は trial を消費しない。同じ trial を再発行する。
    function markInvalid(reason) {
      var normalized = INVALID_REASONS.indexOf(reason) === -1 ? "other" : reason;
      return commitTake({ invalid_reason: normalized });
    }

    // primary 確定後の retry は診断 take として残り、元の結果を置換しない。
    function retry() {
      draft = null;
      return ensureDraft();
    }

    /**
     * 一つ前の出題へ戻る。
     *
     * 確定済みの take を書き換えも削除もしない。primary の座から降ろして
     * `undone_by_operator` の印を付け、その trial を未消費に戻すだけである。
     * 観測した事実はそのまま残り、KPI の分母からは外れ、同じ音がもう一度出題される。
     * 結果を消せる作りにすると、都合の良い結果だけを残せてしまう。
     */
    function stepBack() {
      // 未確定の操作が残っていれば、まずそれだけを戻す。
      if (draft) {
        draft = null;
        ensureDraft();
        return { undone: "draft", take: null };
      }
      for (var i = takes.length - 1; i >= 0; i -= 1) {
        if (!takes[i].is_primary) continue;
        var take = takes[i];
        take.is_primary = false;
        take.undone_by_operator = true;
        delete primaryByTrial[take.trial_id];
        for (var t = 0; t < trials.length; t += 1) {
          if (trials[t].trial_id === take.trial_id) {
            cursor = t;
            break;
          }
        }
        draft = null;
        ensureDraft();
        return { undone: "take", take: take };
      }
      return { undone: null, take: null };
    }

    function next() {
      if (draft) commitTake();
      var trial = currentTrial();
      // invalid しか出ていない trial は消費せず、同じ音をもう一度出題する。
      if (trial && !primaryByTrial[trial.trial_id]) return trial;
      cursor += 1;
      return currentTrial();
    }

    function snapshot() {
      return {
        session: session,
        takes: takes.slice(),
        summary: summarizeAttempts(takes)
      };
    }

    return {
      getSessionRecord: function () { return session; },
      // 録音した WAV とこのセッションを結ぶ。start_sample_index はイベントの
      // timestamp_ms と同じ原点なので、これが無いと後から音と take を対応付けられない。
      setRecording: function (info) {
        session.recording = normalizeRecordingInfo(info);
        return session.recording;
      },
      // 検出器へ実際に渡した設定を記録へ残す。リプレイで同じ条件を再現するための唯一の手掛かり。
      setEngineOptions: function (options, source) {
        session.engine_options = options
          ? { source: source || "calibration", options: plainOptions(options) }
          : null;
        return session.engine_options;
      },
      getSequence: function () { return trials.slice(); },
      getCurrentTrial: currentTrial,
      getProgress: function () {
        var trial = currentTrial();
        return {
          position: Math.min(cursor + 1, trials.length),
          total: trials.length,
          repeat: trial ? trial.repeat : null,
          expected_note: trial ? trial.expected_note : null,
          expected_midi: trial ? trial.expected_midi : null,
          finished: trial === null
        };
      },
      getDraft: function () { return draft; },
      getTakes: function () { return takes.slice(); },
      beginTake: function (nowMs) { return ensureDraft(nowMs); },
      observeEvent: observeEvent,
      observeFrame: observeFrame,
      observeAttack: observeAttack,
      observeTerminalPitch: observeTerminalPitch,
      commitTake: commitTake,
      markNoOutput: function () { return commitTake({ result: "no_output" }); },
      markInvalid: markInvalid,
      retry: retry,
      // commit 前の現在 take に対する未保存操作だけを戻す。
      undo: function () {
        if (!draft) return false;
        draft = null;
        return true;
      },
      stepBack: stepBack,
      next: next,
      isFinished: function () { return currentTrial() === null; },
      getSummary: function () { return summarizeAttempts(takes); },
      snapshot: snapshot,
      toJsonl: function () { return toJsonl(snapshot()); },
      toCsv: function () { return toCsv(snapshot()); }
    };
  }

  // ---- 書き出し ----

  function normalizeSnapshot(input) {
    if (input && typeof input.snapshot === "function") return input.snapshot();
    if (input && input.session) {
      return {
        session: input.session,
        takes: Array.isArray(input.takes) ? input.takes : [],
        summary: input.summary || summarizeAttempts(input.takes || [])
      };
    }
    throw new Error("session snapshot is required");
  }

  function toJsonl(input) {
    var snap = normalizeSnapshot(input);
    var lines = [JSON.stringify(snap.session)];
    for (var i = 0; i < snap.takes.length; i += 1) lines.push(JSON.stringify(snap.takes[i]));
    lines.push(JSON.stringify(snap.summary));
    return lines.join("\n") + "\n";
  }

  function fromJsonl(text) {
    var rows = String(text || "")
      .split("\n")
      .filter(function (line) { return line.trim() !== ""; })
      .map(function (line) { return JSON.parse(line); });

    var session = null;
    var takes = [];
    var summary = null;
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (row.record_type === "session") session = row;
      else if (row.record_type === "take") takes.push(row);
      else if (row.record_type === "summary") summary = row;
    }
    if (!session) throw new Error("jsonl has no session record");
    return { session: session, takes: takes, summary: summary || summarizeAttempts(takes) };
  }

  var CSV_COLUMNS = [
    "session_id",
    "trial_id",
    "take_id",
    "trial_index",
    "attempt_index",
    "is_primary",
    "repeat",
    "expected_note",
    "expected_midi",
    "result",
    "raw_detected_note",
    "detected_midi",
    "effective_detected_note",
    "effective_detected_midi",
    "frequency_hz",
    "prompt_to_pitch_ms",
    "confidence",
    "candidate_margin",
    "octave_margin",
    "rms",
    "noise_floor",
    "start_gate",
    "clipping",
    "reject_reason",
    "duplicate_event_count",
    "invalid_reason",
    "attack_stage",
    "attack_id",
    "attack_time_ms",
    "attack_count",
    "attack_to_pitch_ms",
    "terminal_status",
    "timing_grade"
  ];

  // 表計算ソフトの数式実行を防ぐ。先頭が = + - @ タブ CR の文字列は無害化する。
  function escapeCsvCell(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    var text = String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function buildCsvRow(take) {
    var cells = [];
    for (var i = 0; i < CSV_COLUMNS.length; i += 1) {
      cells.push(escapeCsvCell(take[CSV_COLUMNS[i]]));
    }
    return cells.join(",");
  }

  function toCsv(input) {
    var snap = normalizeSnapshot(input);
    var lines = [CSV_COLUMNS.join(",")];
    for (var i = 0; i < snap.takes.length; i += 1) {
      lines.push(buildCsvRow(snap.takes[i]));
    }
    return lines.join("\r\n") + "\r\n";
  }

  // ---- 検証 ----

  function validateSession(input) {
    var errors = [];
    var snap;
    try {
      snap = normalizeSnapshot(input);
    } catch (err) {
      return { valid: false, errors: [err.message] };
    }

    var session = snap.session;
    if (session.schema_version !== SCHEMA_VERSION) errors.push("unexpected schema_version");
    if (!session.session_id) errors.push("session_id is missing");
    if (!MODES[session.mode]) errors.push("unknown mode: " + session.mode);

    var expectedComparable = !!(session.tuning && session.tuning.octave === 0);
    if (session.comparable !== expectedComparable) {
      errors.push("comparable must be false when the octave correction is non-zero");
    }
    var twoStage = session.capability_mode === CAPABILITY_TWO_STAGE;
    if (!twoStage && session.capability_mode !== CAPABILITY_LEGACY_ONLY) {
      errors.push("unknown capability_mode: " + session.capability_mode);
    }
    // capability を実際の経路より良く見せない。両方向を検査する。
    if (session.timing_kpi_available !== twoStage) {
      errors.push("timing_kpi_available must match the capability mode");
    }
    if (twoStage && session.attack_stage !== ATTACK_STAGE_TWO_STAGE) {
      errors.push("two-stage sessions must record attack_stage=" + ATTACK_STAGE_TWO_STAGE);
    }
    if (!twoStage && session.attack_stage !== ATTACK_STAGE_LEGACY_ONLY) {
      errors.push("legacy_pitch_only sessions must record attack_stage=" + ATTACK_STAGE_LEGACY_ONLY);
    }

    var seenPrimary = {};
    for (var i = 0; i < snap.takes.length; i += 1) {
      var take = snap.takes[i];
      if (RESULTS.indexOf(take.result) === -1) {
        errors.push(take.take_id + ": unknown result " + take.result);
      }
      if (take.result === "invalid" && take.is_primary) {
        errors.push(take.take_id + ": invalid takes cannot be primary");
      }
      // legacy_pitch_only の take が attack 時刻を持っていたら、それは捏造値。
      if (!twoStage && take.attack_time_ms !== null && take.attack_time_ms !== undefined) {
        errors.push(take.take_id + ": legacy_pitch_only takes cannot carry attack timestamps");
      }
      // 昇順スイープには目標拍が無い。grade を持つ take は目標のない採点をしている。
      if (take.timing_grade) {
        errors.push(take.take_id + ": the ascending sweep has no target beat to grade timing against");
      }
      if (typeof take.attack_to_pitch_ms === "number" && take.attack_to_pitch_ms < 0) {
        errors.push(take.take_id + ": a terminal pitch cannot precede its own attack");
      }
      if (!take.is_primary) continue;
      if (seenPrimary[take.trial_id]) errors.push(take.trial_id + ": more than one primary take");
      seenPrimary[take.trial_id] = true;
    }

    if (session.sequence && Object.keys(seenPrimary).length > session.sequence.primary_trials) {
      errors.push("primary take count exceeds the fixed trial count");
    }

    return { valid: errors.length === 0, errors: errors };
  }

  // ---- 録音 export（T-605） ----

  /**
   * mono Float32 PCM を 32bit IEEE-float WAV へ包む（PITCH_LAB_SPEC 9 の回帰用 export 形式）。
   * 録音するのは filter を通す前の生 PCM なので、この WAV を createProcessor へ
   * 流し直せばライブと同じイベント列を再現できる。加工すると再現性が壊れる。
   *
   * 16bit へ落とさないのは、量子化と ±1.0 クリップが収録時に一度だけ効く不可逆な劣化で、
   * あとから戻せないからである。保存庫の正本は入力そのものと同じ値にしておく。
   */
  function encodeWav(samples, sampleRate) {
    var rate = Math.round(Number(sampleRate));
    if (!(rate > 0)) throw new Error("sampleRate must be a positive number");
    var length = samples ? samples.length : 0;
    var bytes = length * 4;
    var buffer = new ArrayBuffer(44 + bytes);
    var view = new DataView(buffer);

    function writeAscii(offset, text) {
      for (var i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
    }

    writeAscii(0, "RIFF");
    view.setUint32(4, 36 + bytes, true);
    writeAscii(8, "WAVE");
    writeAscii(12, "fmt ");
    view.setUint32(16, 16, true);          // fmt チャンク長
    view.setUint16(20, 3, true);           // フォーマット: IEEE float
    view.setUint16(22, 1, true);           // mono
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * 4, true);    // byte rate
    view.setUint16(32, 4, true);           // block align
    view.setUint16(34, 32, true);          // bits per sample
    writeAscii(36, "data");
    view.setUint32(40, bytes, true);

    for (var s = 0; s < length; s += 1) {
      var value = samples[s];
      view.setFloat32(44 + s * 4, isFinite(value) ? value : 0, true);
    }
    return buffer;
  }

  function buildRecordingFileName(session, sampleRate) {
    var id = (session && session.session_id) || "session";
    var rate = Math.round(Number(sampleRate)) || 0;
    return "onkan-lab-" + id + "-" + rate + "hz.wav";
  }

  return {
    SCHEMA_VERSION: SCHEMA_VERSION,
    NOTE_NAMES: NOTE_NAMES,
    TARGET_MIN_MIDI: TARGET_MIN_MIDI,
    TARGET_MAX_MIDI: TARGET_MAX_MIDI,
    SWEEP_LENGTH: SWEEP_LENGTH,
    CAPABILITY_TWO_STAGE: CAPABILITY_TWO_STAGE,
    CAPABILITY_LEGACY_ONLY: CAPABILITY_LEGACY_ONLY,
    ATTACK_STAGE_TWO_STAGE: ATTACK_STAGE_TWO_STAGE,
    ATTACK_STAGE_LEGACY_ONLY: ATTACK_STAGE_LEGACY_ONLY,
    encodeWav: encodeWav,
    buildRecordingFileName: buildRecordingFileName,
    recordingBudgetSeconds: recordingBudgetSeconds,
    normalizeRecordingInfo: normalizeRecordingInfo,
    RECORDING_MAX_SECONDS: RECORDING_MAX_SECONDS,
    MODES: MODES,
    RESULTS: RESULTS,
    SCORED_RESULTS: SCORED_RESULTS,
    ACCEPTED_RESULTS: ACCEPTED_RESULTS,
    INVALID_REASONS: INVALID_REASONS,
    CSV_COLUMNS: CSV_COLUMNS,
    midiToNote: midiToNote,
    noteToMidi: noteToMidi,
    buildSequence: buildSequence,
    classifyDetection: classifyDetection,
    summarizeAttempts: summarizeAttempts,
    buildDetectorOptions: buildDetectorOptions,
    createSession: createSession,
    toJsonl: toJsonl,
    fromJsonl: fromJsonl,
    toCsv: toCsv,
    validateSession: validateSession
  };
});
