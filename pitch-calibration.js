/*
 * OnkanPitchCalibration — キャリブレーション profile の schema と validator。
 *
 * docs/PITCH_CALIBRATION_SPEC.md の実装順 1（schema、validator、単体テスト）に対応する。
 * ここは DOM も AudioContext も IndexedDB も知らない純粋関数だけで構成する。
 *
 * このファイルが守る不変条件は一つである。
 *   キャリブレーションは周波数・半音境界・MIDI番号・受理音域・オクターブを動かさない。
 * よって validator は未知フィールドを黙って無視せず、禁止名が一つでもあれば profile 全体を拒否する。
 * 「無視する」と「拒否する」の差は重要で、無視すると将来 schema を足したときに
 * 禁止フィールドが素通りする経路が生まれる。
 */
(function (global) {
  "use strict";

  var SCHEMA_VERSION = 1;

  // 周波数・音名・受理音域を動かす名前。値が何であれ、存在しただけで拒否する。
  var FORBIDDEN_FIELDS = [
    "octave",
    "octave_shift",
    "midi_shift",
    "frequency_multiplier",
    "reference_hz",
    "note_mapping",
    "min_midi",
    "max_midi"
  ];

  // 採否は validator と評価器が report ID・take 分離・再計算 KPI から導く。
  // import JSON の自己申告を信じない。
  var SELF_DECLARED_ACTIVATION = ["accepted", "active", "activated", "is_active"];

  // profile export へ出してはいけない識別子。raw deviceId、device label、salt。
  var LEAKED_IDENTITY_FIELDS = ["device_id", "deviceId", "label", "device_label", "salt", "raw_device_id"];

  var ENVIRONMENT_EXPIRY = ["track_ended", "page_unload", "devicechange", "input_settings_change"];

  // 仕様 8 章の初期安全範囲。schema version 1 の値。
  // ここを変えるときは schema version を上げ、許容範囲全体を自動コーパスで再評価する。
  var ENVIRONMENT_RANGES = {
    noise_floor_db: { min: -120, max: -10 },
    onset_snr_delta_db: { min: -3, max: 6, finalMin: 6, finalMax: 30 },
    onset_flux_multiplier: { min: 0.8, max: 1.5 },
    noise_band_weight: { min: 0.5, max: 2.0, length: 3 }
  };

  var TIMBRE_RANGES = {
    harmonic_tolerance_scale: { min: 0.85, max: 1.25 },
    partial_weight_multipliers: { min: 0.7, max: 1.3, length: 8 },
    minimum_observation_delta_ms: { min: -20, max: 60, finalMin: 60, finalMax: 180 },
    vibrato_tracking_cents: { min: 0, max: 40 }
  };

  // ---------------------------------------------------------------------------
  // 純粋なヘルパ
  // ---------------------------------------------------------------------------

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && isFinite(value);
  }

  function isNonEmptyString(value) {
    return typeof value === "string" && value.length > 0;
  }

  /**
   * sample rate を族名へ落とす純粋関数。仕様 7.1。
   * 近い rate へ丸めて再利用しない。丸めると 44100 用の profile が 48000 の入力へ
   * 当たってしまい、倍音位置が bin 単位でずれたまま「合っている」ことになる。
   */
  function sampleRateFamily(sampleRate) {
    if (typeof sampleRate !== "number" || !isFinite(sampleRate)) return null;
    if (sampleRate <= 0) return null;
    if (Math.floor(sampleRate) !== sampleRate) return null;
    if (sampleRate === 44100 || sampleRate === 48000 ||
        sampleRate === 88200 || sampleRate === 96000) {
      return "hz_" + sampleRate;
    }
    return "hz_other_" + sampleRate;
  }

  /**
   * fingerprint の材料となる正規化文字列。実際のハッシュ計算は呼び出し側が行う。
   * ブラウザは Web Crypto、テストは node:crypto を使えるようにするためで、
   * ここに実装を置くと環境ごとに別実装が生まれる。
   *
   * キー順を固定するのは、JSON.stringify のキー順が挿入順に依存するためである。
   */
  function buildFingerprintPayload(saltHex, settings) {
    if (!isNonEmptyString(saltHex)) throw new Error("saltHex is required");
    if (!isPlainObject(settings)) throw new Error("settings must be an object");
    var family = sampleRateFamily(settings.sample_rate);
    if (!family) throw new Error("sample_rate must be a positive integer");
    var ordered = {
      auto_gain_control: !!settings.auto_gain_control,
      channel_count: settings.channel_count | 0,
      device_id: typeof settings.device_id === "string" ? settings.device_id : "",
      echo_cancellation: !!settings.echo_cancellation,
      noise_suppression: !!settings.noise_suppression,
      sample_rate_family: family
    };
    var keys = Object.keys(ordered).sort();
    var parts = [];
    for (var i = 0; i < keys.length; i += 1) {
      parts.push(JSON.stringify(keys[i]) + ":" + JSON.stringify(ordered[keys[i]]));
    }
    return saltHex + "|{" + parts.join(",") + "}";
  }

  function formatFingerprint(hashHex) {
    if (!isNonEmptyString(hashHex) || !/^[0-9a-f]{64}$/.test(hashHex)) {
      throw new Error("hashHex must be 64 lowercase hex characters");
    }
    return "sha256:" + hashHex;
  }

  function ephemeralFingerprint(sessionId) {
    if (!isNonEmptyString(sessionId)) throw new Error("sessionId is required");
    return "ephemeral:" + sessionId;
  }

  function isValidFingerprint(value) {
    if (!isNonEmptyString(value)) return false;
    return /^sha256:[0-9a-f]{64}$/.test(value) || /^ephemeral:.+$/.test(value);
  }

  /** オブジェクト全体を走査して、名前だけで拒否するフィールドを集める。 */
  function findFields(value, names, path, found) {
    path = path || "";
    found = found || [];
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i += 1) {
        findFields(value[i], names, path + "[" + i + "]", found);
      }
      return found;
    }
    if (!isPlainObject(value)) return found;
    for (var key in value) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      var here = path ? path + "." + key : key;
      if (names.indexOf(key) >= 0) found.push(here);
      findFields(value[key], names, here, found);
    }
    return found;
  }

  /** 数値フィールドを範囲付きで検査する。NaN / Infinity / 範囲外を別々の理由で落とす。 */
  function checkNumber(errors, container, key, range, label) {
    var value = container[key];
    if (value === undefined) return;
    if (!isFiniteNumber(value)) {
      errors.push(label + "." + key + " must be a finite number");
      return;
    }
    if (value < range.min || value > range.max) {
      errors.push(label + "." + key + " " + value + " is outside " + range.min + ".." + range.max);
    }
  }

  function checkNumberArray(errors, container, key, range, label) {
    var value = container[key];
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length !== range.length) {
      errors.push(label + "." + key + " must be an array of " + range.length + " numbers");
      return;
    }
    for (var i = 0; i < value.length; i += 1) {
      if (!isFiniteNumber(value[i])) {
        errors.push(label + "." + key + "[" + i + "] must be a finite number");
      } else if (value[i] < range.min || value[i] > range.max) {
        errors.push(label + "." + key + "[" + i + "] " + value[i] +
          " is outside " + range.min + ".." + range.max);
      }
    }
  }

  /** 全 profile 共通の拒否理由。schema を足しても必ずここを通す。 */
  function checkCommon(errors, profile, options) {
    options = options || {};
    if (!isPlainObject(profile)) {
      errors.push("profile must be an object");
      return;
    }
    if (profile.schema_version !== SCHEMA_VERSION) {
      errors.push("schema_version must be " + SCHEMA_VERSION);
    }
    if (!isNonEmptyString(profile.profile_id)) errors.push("profile_id is required");
    if (!isNonEmptyString(profile.engine_version)) errors.push("engine_version is required");
    if (!isNonEmptyString(profile.created_at)) errors.push("created_at is required");

    var forbidden = findFields(profile, FORBIDDEN_FIELDS);
    for (var i = 0; i < forbidden.length; i += 1) {
      errors.push("forbidden field " + forbidden[i] +
        " moves frequency, MIDI or the accepted range");
    }
    var declared = findFields(profile, SELF_DECLARED_ACTIVATION);
    for (var j = 0; j < declared.length; j += 1) {
      errors.push("activation state " + declared[j] + " cannot be self-declared in a profile");
    }
    if (!options.allowIdentity) {
      var leaked = findFields(profile, LEAKED_IDENTITY_FIELDS);
      for (var k = 0; k < leaked.length; k += 1) {
        errors.push("identity field " + leaked[k] + " must not appear in a profile");
      }
    }
  }

  function checkInputSettings(errors, settings, label) {
    if (!isPlainObject(settings)) {
      errors.push(label + " is required");
      return null;
    }
    var family = sampleRateFamily(settings.sample_rate);
    if (!family) {
      errors.push(label + ".sample_rate must be a positive integer");
    }
    if (!isFiniteNumber(settings.channel_count) || settings.channel_count < 1) {
      errors.push(label + ".channel_count must be a positive number");
    }
    var flags = ["echo_cancellation", "noise_suppression", "auto_gain_control"];
    for (var i = 0; i < flags.length; i += 1) {
      if (typeof settings[flags[i]] !== "boolean") {
        errors.push(label + "." + flags[i] + " must be a boolean");
      }
    }
    return family;
  }

  // ---------------------------------------------------------------------------
  // Environment profile
  // ---------------------------------------------------------------------------

  /**
   * Environment profile の検査。仕様 3.1 / 7.2。
   *
   * この profile は現在の live MediaStream にしか属さない。
   * import と永続化は schema の段階で拒否する。別の端末や別の getUserMedia で
   * 測った noise floor を再利用すると、実際より低い床を根拠に attack を通してしまう。
   */
  function validateEnvironmentProfile(profile, context) {
    context = context || {};
    var errors = [];
    checkCommon(errors, profile, {});
    if (!isPlainObject(profile)) return { valid: false, errors: errors };

    if (profile.kind !== "environment") errors.push('kind must be "environment"');
    if (profile.lifetime !== "media_stream") errors.push('lifetime must be "media_stream"');
    if (!isNonEmptyString(profile.session_id)) errors.push("session_id is required");
    if (context.imported) {
      errors.push("an environment profile can never be imported; it belongs to one live MediaStream");
    }
    if (context.persisted) {
      errors.push("an environment profile can never be persisted");
    }
    if (!isValidFingerprint(profile.input_device_fingerprint)) {
      errors.push("input_device_fingerprint must be sha256:<64 hex> or ephemeral:<session_id>");
    }

    var family = checkInputSettings(errors, profile.input_settings, "input_settings");
    if (family && profile.sample_rate_family !== family) {
      errors.push("sample_rate_family " + profile.sample_rate_family +
        " does not match input_settings.sample_rate");
    }

    if (!Array.isArray(profile.expires_on)) {
      errors.push("expires_on is required");
    } else {
      for (var i = 0; i < ENVIRONMENT_EXPIRY.length; i += 1) {
        if (profile.expires_on.indexOf(ENVIRONMENT_EXPIRY[i]) < 0) {
          errors.push("expires_on must include " + ENVIRONMENT_EXPIRY[i]);
        }
      }
    }

    if (isPlainObject(profile.features)) {
      if (profile.features.valid_silence_ms !== undefined) {
        if (!isFiniteNumber(profile.features.valid_silence_ms) ||
            profile.features.valid_silence_ms < 0) {
          errors.push("features.valid_silence_ms must be a non-negative finite number");
        }
      }
      if (profile.features.impulse_count !== undefined &&
          (!isFiniteNumber(profile.features.impulse_count) || profile.features.impulse_count < 0)) {
        errors.push("features.impulse_count must be a non-negative finite number");
      }
    }

    var adjustments = profile.environment_adjustments;
    if (!isPlainObject(adjustments)) {
      errors.push("environment_adjustments is required");
    } else {
      checkNumber(errors, adjustments, "noise_floor_db", ENVIRONMENT_RANGES.noise_floor_db, "environment_adjustments");
      checkNumber(errors, adjustments, "onset_snr_delta_db", ENVIRONMENT_RANGES.onset_snr_delta_db, "environment_adjustments");
      checkNumber(errors, adjustments, "onset_flux_multiplier", ENVIRONMENT_RANGES.onset_flux_multiplier, "environment_adjustments");
      checkNumberArray(errors, adjustments, "noise_band_weight", ENVIRONMENT_RANGES.noise_band_weight, "environment_adjustments");
    }

    return { valid: errors.length === 0, errors: errors };
  }

  /**
   * この environment profile を今の live stream へ当ててよいか。
   * session_id / fingerprint / sample rate family / 入力設定の完全一致だけを許す。
   */
  function environmentMatchesStream(profile, live) {
    if (!isPlainObject(profile) || !isPlainObject(live)) {
      return { usable: false, reason: "missing_profile_or_stream" };
    }
    if (profile.session_id !== live.session_id) return { usable: false, reason: "session_changed" };
    if (profile.input_device_fingerprint !== live.input_device_fingerprint) {
      return { usable: false, reason: "device_changed" };
    }
    var family = sampleRateFamily(live.input_settings ? live.input_settings.sample_rate : null);
    if (!family || profile.sample_rate_family !== family) {
      return { usable: false, reason: "sample_rate_changed" };
    }
    var keys = ["channel_count", "echo_cancellation", "noise_suppression", "auto_gain_control"];
    for (var i = 0; i < keys.length; i += 1) {
      if (profile.input_settings[keys[i]] !== live.input_settings[keys[i]]) {
        return { usable: false, reason: "input_settings_changed" };
      }
    }
    if (live.track_ended) return { usable: false, reason: "track_ended" };
    return { usable: true, reason: null };
  }

  // ---------------------------------------------------------------------------
  // Instrument / timbre profile
  // ---------------------------------------------------------------------------

  function validateTimbreProfile(profile, context) {
    context = context || {};
    var errors = [];
    checkCommon(errors, profile, {});
    if (!isPlainObject(profile)) return { valid: false, errors: errors };

    if (profile.kind !== "instrument_timbre") errors.push('kind must be "instrument_timbre"');
    if (!isNonEmptyString(profile.instrument)) errors.push("instrument is required");
    if (!isNonEmptyString(profile.timbre)) errors.push("timbre is required");
    if (profile.session_id !== undefined) {
      errors.push("a timbre profile must not be bound to one session; that is the environment profile's job");
    }

    var compatibility = profile.input_compatibility;
    if (!isPlainObject(compatibility)) {
      errors.push("input_compatibility is required");
    } else {
      if (!isValidFingerprint(compatibility.input_device_fingerprint)) {
        errors.push("input_compatibility.input_device_fingerprint must be sha256:<64 hex> or ephemeral:<session_id>");
      }
      if (!isNonEmptyString(compatibility.sample_rate_family)) {
        errors.push("input_compatibility.sample_rate_family is required");
      }
    }

    var adjustments = profile.timbre_adjustments;
    if (!isPlainObject(adjustments)) {
      errors.push("timbre_adjustments is required");
    } else {
      checkNumber(errors, adjustments, "harmonic_tolerance_scale", TIMBRE_RANGES.harmonic_tolerance_scale, "timbre_adjustments");
      checkNumber(errors, adjustments, "minimum_observation_delta_ms", TIMBRE_RANGES.minimum_observation_delta_ms, "timbre_adjustments");
      checkNumber(errors, adjustments, "vibrato_tracking_cents", TIMBRE_RANGES.vibrato_tracking_cents, "timbre_adjustments");
      checkNumberArray(errors, adjustments, "partial_weight_multipliers", TIMBRE_RANGES.partial_weight_multipliers, "timbre_adjustments");
      // timbre profile は絶対閾値を持たない。持たせると environment と責務が重なり、
      // 部屋を変えただけで楽器プロファイルを作り直す設計になる。
      var owned = ["noise_floor_db", "onset_snr_delta_db", "onset_flux_multiplier", "noise_band_weight"];
      for (var i = 0; i < owned.length; i += 1) {
        if (adjustments[owned[i]] !== undefined) {
          errors.push("timbre_adjustments." + owned[i] + " belongs to the environment profile");
        }
      }
    }

    var evidence = profile.validation_evidence;
    if (!isPlainObject(evidence)) {
      errors.push("validation_evidence is required");
    } else {
      var calibration = Array.isArray(evidence.calibration_take_ids) ? evidence.calibration_take_ids : null;
      var holdout = Array.isArray(evidence.holdout_take_ids) ? evidence.holdout_take_ids : null;
      if (!calibration) errors.push("validation_evidence.calibration_take_ids must be an array");
      if (!holdout) errors.push("validation_evidence.holdout_take_ids must be an array");
      if (calibration && holdout) {
        var overlap = [];
        for (var j = 0; j < holdout.length; j += 1) {
          if (calibration.indexOf(holdout[j]) >= 0) overlap.push(holdout[j]);
        }
        if (overlap.length) {
          errors.push("holdout take ids overlap calibration take ids: " + overlap.join(", "));
        }
      }
    }

    if (isNonEmptyString(context.engineVersion) && profile.engine_version !== context.engineVersion) {
      // schema としては壊れていない。使ってよいかどうかだけが変わる。
      return {
        valid: errors.length === 0,
        errors: errors,
        active: false,
        inactiveReason: "engine_version_mismatch"
      };
    }

    return {
      valid: errors.length === 0,
      errors: errors,
      active: errors.length === 0,
      inactiveReason: errors.length === 0 ? null : "invalid_profile"
    };
  }

  // ---------------------------------------------------------------------------
  // 適用
  // ---------------------------------------------------------------------------

  function dbToLinear(db) {
    return Math.pow(10, db / 20);
  }

  function linearToDb(linear) {
    return 20 * (Math.log(linear) / Math.LN10);
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /**
   * generic → environment → timbre → absolute clamp の順で engine options を作る。
   *
   * 返り値の `pending` は「schema としては妥当だが、まだエンジンへ反映していない調整」である。
   * 黙って捨てない。捨てると、profile が効いていないのに効いているつもりの評価が回る。
   * 倍音重みと harmonic tolerance を反映するには候補採点経路を変える必要があり、
   * それは失敗 fixture とコーパス評価を先に用意してから行う（実装順 2 以降）。
   */
  function toEngineOptions(genericDefaults, environmentProfile, timbreProfile) {
    if (!isPlainObject(genericDefaults)) throw new Error("genericDefaults is required");
    var options = {};
    var applied = [];
    var pending = [];
    var clamped = [];

    var env = isPlainObject(environmentProfile) ? environmentProfile.environment_adjustments : null;
    if (isPlainObject(env)) {
      if (isFiniteNumber(env.noise_floor_db)) {
        var floor = dbToLinear(clamp(env.noise_floor_db,
          ENVIRONMENT_RANGES.noise_floor_db.min, ENVIRONMENT_RANGES.noise_floor_db.max));
        options.noiseFloorInitial = floor;
        applied.push("noise_floor_db");
      }
      if (isFiniteNumber(env.onset_snr_delta_db)) {
        var genericSnrDb = linearToDb(genericDefaults.noiseFactorStart);
        var delta = clamp(env.onset_snr_delta_db,
          ENVIRONMENT_RANGES.onset_snr_delta_db.min, ENVIRONMENT_RANGES.onset_snr_delta_db.max);
        var finalDb = genericSnrDb + delta;
        var boundedDb = clamp(finalDb,
          ENVIRONMENT_RANGES.onset_snr_delta_db.finalMin, ENVIRONMENT_RANGES.onset_snr_delta_db.finalMax);
        if (boundedDb !== finalDb) clamped.push("onset_snr_delta_db");
        options.noiseFactorStart = dbToLinear(boundedDb);
        applied.push("onset_snr_delta_db");
      }
      if (isFiniteNumber(env.onset_flux_multiplier)) {
        var multiplier = clamp(env.onset_flux_multiplier,
          ENVIRONMENT_RANGES.onset_flux_multiplier.min, ENVIRONMENT_RANGES.onset_flux_multiplier.max);
        options.attackFluxDb = genericDefaults.attackFluxDb * multiplier;
        applied.push("onset_flux_multiplier");
      }
      if (env.noise_band_weight !== undefined) pending.push("noise_band_weight");
    }

    var timbre = isPlainObject(timbreProfile) ? timbreProfile.timbre_adjustments : null;
    if (isPlainObject(timbre)) {
      if (isFiniteNumber(timbre.minimum_observation_delta_ms)) {
        var deltaMs = clamp(timbre.minimum_observation_delta_ms,
          TIMBRE_RANGES.minimum_observation_delta_ms.min, TIMBRE_RANGES.minimum_observation_delta_ms.max);
        var finalMs = genericDefaults.retriggerMinMs + deltaMs;
        var boundedMs = clamp(finalMs,
          TIMBRE_RANGES.minimum_observation_delta_ms.finalMin, TIMBRE_RANGES.minimum_observation_delta_ms.finalMax);
        if (boundedMs !== finalMs) clamped.push("minimum_observation_delta_ms");
        options.retriggerMinMs = boundedMs;
        applied.push("minimum_observation_delta_ms");
      }
      if (isFiniteNumber(timbre.harmonic_tolerance_scale)) {
        options.harmonicToleranceScale = clamp(timbre.harmonic_tolerance_scale,
          TIMBRE_RANGES.harmonic_tolerance_scale.min, TIMBRE_RANGES.harmonic_tolerance_scale.max);
        applied.push("harmonic_tolerance_scale");
      }
      if (timbre.partial_weight_multipliers !== undefined) pending.push("partial_weight_multipliers");
      if (timbre.vibrato_tracking_cents !== undefined) pending.push("vibrato_tracking_cents");
    }

    // 絶対に profile から動かさない値。ここに現れたら実装の誤りである。
    var immutable = ["pitchDecisionDeadlineMs", "minMidi", "maxMidi", "octaveShift",
      "octaveMarginStart", "octaveMarginSustain", "minFrequencyHz", "maxFrequencyHz"];
    for (var i = 0; i < immutable.length; i += 1) {
      if (Object.prototype.hasOwnProperty.call(options, immutable[i])) {
        throw new Error("calibration must never change " + immutable[i]);
      }
    }

    return { options: options, applied: applied, pending: pending, clamped: clamped };
  }

  // ===========================================================================
  // 実装順 2: DOM 非依存の特徴集計
  // ===========================================================================
  //
  // ここは AudioContext も MediaStream も知らない。連続 mono PCM と、
  // calibration take に限り既知の期待音だけを受け取る。
  //
  // 仕様 5 章の線引きを守る。期待音は候補採点の加点に使わない。
  // 使ってよいのは「既知基音 f0 に対する n×f0 近傍の倍音測定」だけで、
  // それは検出ではなく計測である。採否判定 (実装順 6) は期待音を検出器へ渡さない。

  function requireEngine(engine) {
    var resolved = engine || global.OnkanPitchEngine;
    if (!resolved || !resolved.__test || !resolved.createProcessor) {
      throw new Error("OnkanPitchEngine is required for feature extraction");
    }
    return resolved;
  }

  function midiToFrequency(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  var CALIBRATION_NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  // 画面表示用。判定には使わないので、エンジンの実装を参照せず自前で持つ。
  function midiToName(midi) {
    return CALIBRATION_NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
  }

  function sortedCopy(values) {
    return values.slice().sort(function (a, b) { return a - b; });
  }

  function quantileOf(values, ratio) {
    if (!values.length) return null;
    var sorted = sortedCopy(values);
    var index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)));
    return sorted[index];
  }

  function medianOf(values) {
    return quantileOf(values, 0.5);
  }

  /** 中央絶対偏差。外れ値 1 件で特徴量が動かないようにする。 */
  function madOf(values) {
    if (!values.length) return null;
    var median = medianOf(values);
    var deviations = [];
    for (var i = 0; i < values.length; i += 1) deviations.push(Math.abs(values[i] - median));
    return medianOf(deviations);
  }

  function rmsToDb(rms) {
    return rms > 1e-9 ? 20 * (Math.log(rms) / Math.LN10) : -180;
  }

  /** filter を通した PCM。検出経路と同じ前処理でないと、測った値が検出と対応しない。 */
  function filterPcm(engine, pcm, sampleRate, opts) {
    var chain = engine.__test.createFilterChain(opts, sampleRate);
    var out = new Float32Array(pcm.length);
    for (var i = 0; i < pcm.length; i += 1) out[i] = chain.processSample(pcm[i]);
    return out;
  }

  /** hop ごとの短窓レベル列。attack 段と同じ窓・同じ hop を使う。 */
  function levelTrack(filtered, sampleRate, opts, raw, atInputRail) {
    var windowSamples = Math.max(1, opts.attackWindowSamples | 0);
    var hop = Math.max(1, opts.attackHopSamples | 0);
    var ring = new Float32Array(windowSamples);
    var writeIndex = 0;
    var filled = 0;
    var frames = [];
    for (var i = 0; i < filtered.length; i += 1) {
      ring[writeIndex] = filtered[i];
      writeIndex = (writeIndex + 1) % windowSamples;
      if (filled < windowSamples) filled += 1;
      if ((i + 1) % hop !== 0) continue;
      var sum = 0;
      var peak = 0;
      var clipped = 0;
      for (var k = 0; k < filled; k += 1) {
        var v = ring[k];
        sum += v * v;
        var a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        // The analysis filters can exceed full scale without ADC clipping.
        if (atInputRail(raw[i - filled + 1 + k])) clipped += 1;
      }
      var rms = Math.sqrt(sum / filled);
      frames.push({
        sampleIndex: i + 1,
        ms: ((i + 1) / sampleRate) * 1000,
        rms: rms,
        db: rmsToDb(rms),
        peak: peak,
        clippingRatio: filled ? clipped / filled : 0
      });
    }
    return frames;
  }

  /**
   * 環境の特徴。仕様 6.1。
   *
   * 静音区間の PCM だけを渡す。演奏が混じった区間を渡すと、演奏を環境として覚える。
   * これは T-607 で noise floor の学習条件を狭めたのと同じ理由である。
   */
  function analyseEnvironment(input) {
    var engine = requireEngine(input.engine);
    var sampleRate = input.sampleRate;
    var opts = engine.getDefaults(sampleRate);
    var family = sampleRateFamily(sampleRate);
    if (!family) throw new Error("sampleRate must be a positive integer");

    var filtered = filterPcm(engine, input.pcm, sampleRate, opts);
    var frames = levelTrack(filtered, sampleRate, opts, input.pcm, engine.__test.atInputRail);
    if (frames.length < 4) throw new Error("not enough audio to measure the environment");

    var levels = [];
    for (var i = 0; i < frames.length; i += 1) levels.push(frames[i].db);

    // 突発音は「直前の hop より attackRiseDb 以上跳ねた」フレームで数える。
    // 数だけ数えて除外はしない。除外の可否は呼び出し側 (再試行するかどうか) が決める。
    var impulseCount = 0;
    var quietFrames = 0;
    for (var j = 1; j < frames.length; j += 1) {
      if (frames[j].db - frames[j - 1].db >= opts.attackRiseDb) impulseCount += 1;
      else quietFrames += 1;
    }
    var hopMs = (opts.attackHopSamples / sampleRate) * 1000;

    // 帯域別パワー。低 (<300Hz) / 中 (300-1200Hz) / 高 (>1200Hz)。
    var analyzer = engine.__test.createSpectrumAnalyzer(opts.specFftSize, sampleRate);
    var bands = [0, 0, 0];
    var spectra = 0;
    var fluxValues = [];
    var periodicity = [];
    var previous = null;
    var scratch = {};
    var buf = new Float32Array(opts.specFftSize);
    for (var start = 0; start + buf.length <= filtered.length; start += opts.specFftSize) {
      for (var n = 0; n < buf.length; n += 1) buf[n] = filtered[start + n];
      var data = analyzer.compute(buf);
      var current = [];
      var lowSum = 0;
      var midSum = 0;
      var highSum = 0;
      for (var bin = 1; bin < data.length; bin += 1) {
        var hz = bin * analyzer.binHz;
        if (hz > 3200) break;
        var power = Math.pow(10, data[bin] / 10);
        current.push(power);
        if (hz < 300) lowSum += power;
        else if (hz < 1200) midSum += power;
        else highSum += power;
      }
      var total = lowSum + midSum + highSum;
      if (total > 0) {
        bands[0] += lowSum / total;
        bands[1] += midSum / total;
        bands[2] += highSum / total;
        spectra += 1;
      }
      if (previous) {
        var flux = 0;
        var count = Math.min(previous.length, current.length);
        for (var f = 0; f < count; f += 1) {
          var delta = current[f] - previous[f];
          if (delta > 0) flux += delta;
        }
        fluxValues.push(total > 0 ? flux / total : 0);
      }
      previous = current;

      var pitch = engine.__test.detectPitchNsdf(
        buf, sampleRate, opts.minFrequencyHz, opts.maxFrequencyHz, opts, scratch
      );
      periodicity.push(pitch ? pitch.clarity : 0);
    }
    if (!spectra) throw new Error("not enough audio to measure the environment");

    // 仕様 4.2 の「false attack 候補を表示する」。
    // 実際の attack 段をこの静音へ流し、何件出るかをそのまま数える。
    // 別の近似式で数えると、画面の数字と本番の挙動がずれる。
    var attackDetector = engine.__test.createAttackDetector(opts, sampleRate);
    var falseAttacks = 0;
    for (var a = 0; a < filtered.length; a += 1) {
      if (attackDetector.pushSample(filtered[a])) falseAttacks += 1;
    }

    var features = {
      false_attack_candidates: falseAttacks,
      broadband_noise_db_p25: quantileOf(levels, 0.25),
      broadband_noise_db_p50: quantileOf(levels, 0.50),
      broadband_noise_db_p90: quantileOf(levels, 0.90),
      noise_band_power: [bands[0] / spectra, bands[1] / spectra, bands[2] / spectra],
      stationary_flux_p95: fluxValues.length ? quantileOf(fluxValues, 0.95) : 0,
      periodicity_p95: periodicity.length ? quantileOf(periodicity, 0.95) : 0,
      impulse_count: impulseCount,
      valid_silence_ms: quietFrames * hopMs,
      measured_sample_rate: sampleRate
    };

    return { features: features, sample_rate_family: family };
  }

  /**
   * 環境特徴から、許容範囲内の environment_adjustments を作る。
   *
   * 上げ幅は「静音のばらつき」だけから決める。うるさい部屋ほど onset のSNR要求を上げ、
   * flux 閾値も上げる。範囲は仕様 8 章の表そのままで、外へは出さない。
   */
  function deriveEnvironmentAdjustments(features, options) {
    options = options || {};
    var floorDb = clamp(features.broadband_noise_db_p25,
      ENVIRONMENT_RANGES.noise_floor_db.min, ENVIRONMENT_RANGES.noise_floor_db.max);

    // 非定常さの正体は「静音中のレベルの暴れ幅」である。
    // tests/fixtures/pitch/noise-cases.js の 48kHz 8 秒での実測 (p90 - p25):
    //   無音 1.2 / 扇風機 2.0 / 空調ハム 2.6 / 打音 2.1 / 会話 18.7 dB
    // 定常な環境は 3dB 以内に収まり、会話だけが大きく離れる。よって 3dB を作用点にし、
    // 15dB で上限 +6dB へ届く傾きにする。
    var spread = features.broadband_noise_db_p90 - features.broadband_noise_db_p25;
    var snrDelta = clamp((spread - 3) * 0.5, ENVIRONMENT_RANGES.onset_snr_delta_db.min,
      ENVIRONMENT_RANGES.onset_snr_delta_db.max);

    // flux 倍率は突発音の頻度から決める。
    //
    // stationary_flux_p95 は仕様 6.1 が求める記録項目なので測るが、調整の駆動には使わない。
    // 総パワーで正規化した値なので、同じ実測で 無音 0.577 > 扇風機 0.336 となり、
    // 静かな環境ほど大きく出る。これで倍率を決めると、無音のときに最も flux 閾値を
    // 締めるという逆向きの調整になる。
    var minutes = options.durationMs ? options.durationMs / 60000 : null;
    var impulsesPerMinute = minutes && minutes > 0 ? features.impulse_count / minutes : 0;
    var fluxMultiplier = clamp(1 + clamp(impulsesPerMinute / 120, 0, 0.5),
      ENVIRONMENT_RANGES.onset_flux_multiplier.min, ENVIRONMENT_RANGES.onset_flux_multiplier.max);

    // 帯域ウェイトは「雑音が多い帯域を軽くする」向きにする。
    // 先に平均 1 へ正規化してから 1 度だけ clamp する。clamp してから正規化すると
    // 平均が 1 からずれ、帯域全体の重みが暗黙に上下する。
    var power = features.noise_band_power;
    var raw = [];
    var mean = (power[0] + power[1] + power[2]) / 3;
    for (var i = 0; i < 3; i += 1) {
      raw.push(mean > 0 ? mean / Math.max(1e-6, power[i]) : 1);
    }
    var rawMean = (raw[0] + raw[1] + raw[2]) / 3;
    var weights = [];
    for (var j = 0; j < 3; j += 1) {
      weights.push(clamp(rawMean > 0 ? raw[j] / rawMean : 1,
        ENVIRONMENT_RANGES.noise_band_weight.min, ENVIRONMENT_RANGES.noise_band_weight.max));
    }

    return {
      noise_floor_db: floorDb,
      onset_snr_delta_db: snrDelta,
      onset_flux_multiplier: fluxMultiplier,
      noise_band_weight: weights
    };
  }

  /**
   * 1 take の品質判定と特徴抽出。仕様 5 章と 6.2 / 6.3 / 6.4。
   *
   * 期待音は倍音位置の測定にだけ使う。検出器へは渡さない。
   * 品質に落ちた take は profile へ入れず、理由コードを返して再試行させる。
   */
  function analyseTake(input) {
    var engine = requireEngine(input.engine);
    var sampleRate = input.sampleRate;
    var opts = engine.getDefaults(sampleRate);
    var expectedMidi = input.expectedMidi;
    if (!isFiniteNumber(expectedMidi)) throw new Error("expectedMidi is required");
    var f0 = midiToFrequency(expectedMidi);

    var filtered = filterPcm(engine, input.pcm, sampleRate, opts);
    var frames = levelTrack(filtered, sampleRate, opts, input.pcm, engine.__test.atInputRail);
    var reasons = [];
    if (frames.length < 8) {
      return { ok: false, reasons: ["take_too_short"], features: null };
    }

    // --- attack を探す。engine と同じ二段確認を使う。 ---
    var detector = engine.__test.createAttackDetector(opts, sampleRate);
    var attacks = [];
    for (var i = 0; i < filtered.length; i += 1) {
      var attack = detector.pushSample(filtered[i]);
      if (attack) attacks.push(attack);
    }
    if (!attacks.length) return { ok: false, reasons: ["no_attack"], features: null };
    if (attacks.length > 1) reasons.push("overlapping_notes");

    var onset = attacks[0];
    var onsetMs = onset.timeMs;

    // --- 品質ゲート ---
    var preFrames = [];
    var postFrames = [];
    for (var p = 0; p < frames.length; p += 1) {
      if (frames[p].ms < onsetMs) preFrames.push(frames[p]);
      else postFrames.push(frames[p]);
    }
    var hopMs = (opts.attackHopSamples / sampleRate) * 1000;
    var preSilenceMs = preFrames.length * hopMs;
    if (preSilenceMs < 120) reasons.push("insufficient_pre_silence");

    var maxClipping = 0;
    for (var c = 0; c < frames.length; c += 1) {
      if (frames[c].clippingRatio > maxClipping) maxClipping = frames[c].clippingRatio;
    }
    if (maxClipping >= opts.clippingRatioWarn) reasons.push("clipped");

    var preDbValues = [];
    for (var q = 0; q < preFrames.length; q += 1) preDbValues.push(preFrames[q].db);
    var noiseDb = preDbValues.length ? quantileOf(preDbValues, 0.5) : -180;
    var peakDb = -180;
    for (var r = 0; r < postFrames.length; r += 1) {
      if (postFrames[r].db > peakDb) peakDb = postFrames[r].db;
    }
    var snrDb = peakDb - noiseDb;
    if (snrDb < 12) reasons.push("low_snr");

    // --- 安定区間の周期性と cent。仕様 6.4 ---
    var analyzer = engine.__test.createSpectrumAnalyzer(opts.specFftSize, sampleRate);
    var frameSize = opts.pitchFftSize | 0;
    var scratch = {};
    var buf = new Float32Array(frameSize);
    var onsetIndex = onset.sampleIndex;
    var cents = [];
    var clarities = [];
    var stableMs = 0;
    var windowHop = Math.max(1, opts.pitchWindowHopSamples | 0);
    for (var w = onsetIndex; w + frameSize <= filtered.length; w += windowHop) {
      for (var s = 0; s < frameSize; s += 1) buf[s] = filtered[w + s];
      var pitch = engine.__test.detectPitchNsdf(
        buf, sampleRate, opts.minFrequencyHz, opts.maxFrequencyHz, opts, scratch
      );
      if (!pitch || !(pitch.frequency > 0)) continue;
      clarities.push(pitch.clarity);
      if (pitch.clarity >= opts.claritySustain) {
        stableMs += (windowHop / sampleRate) * 1000;
        cents.push(1200 * Math.log(pitch.frequency / f0) / Math.LN2);
      }
    }
    if (stableMs < 150) reasons.push("unstable_pitch");

    // --- 倍音。仕様 6.3。ここだけ期待音 f0 を使ってよい。 ---
    var measureStart = Math.min(
      filtered.length - frameSize,
      onsetIndex + Math.round(sampleRate * 0.06)
    );
    var partials = null;
    var centOffsets = null;
    var inharmonicity = null;
    if (measureStart >= 0) {
      for (var m = 0; m < frameSize; m += 1) buf[m] = filtered[measureStart + m];
      var data = analyzer.compute(buf);
      var binHz = analyzer.binHz;
      partials = [];
      centOffsets = [];
      var bValues = [];
      for (var h = 1; h <= 8; h += 1) {
        var target = f0 * h;
        if (target > sampleRate / 2 || target > 3200) {
          partials.push(null);
          centOffsets.push(null);
          continue;
        }
        // 探索幅は倍音番号に比例させる。非調和性で高次ほどずれるため。
        var toleranceCents = 24 + Math.min(40, h * 5);
        var spanHz = target * (Math.pow(2, toleranceCents / 1200) - 1);
        var lowBin = Math.max(1, Math.floor((target - spanHz) / binHz));
        var highBin = Math.min(data.length - 1, Math.ceil((target + spanHz) / binHz));
        var bestDb = -180;
        var bestHz = target;
        for (var b = lowBin; b <= highBin; b += 1) {
          if (data[b] > bestDb) {
            bestDb = data[b];
            bestHz = b * binHz;
          }
        }
        partials.push(bestDb);
        centOffsets.push(1200 * Math.log(bestHz / target) / Math.LN2);
        if (h >= 2 && bestDb > -180) {
          // f_n = n*f0*sqrt(1 + B*n^2) を B について解く。頑健化のため中央値を取る。
          var ratio = bestHz / (h * f0);
          var b2 = (ratio * ratio - 1) / (h * h);
          if (isFinite(b2) && b2 > -0.01 && b2 < 0.01) bValues.push(b2);
        }
      }
      inharmonicity = bValues.length ? medianOf(bValues) : null;
    }

    if (!partials || partials[0] === null || partials[0] <= -180) {
      reasons.push("no_evidence_at_expected_fundamental");
    }

    // 弾いた音が期待音から半音ずれていたら、その take から音色を学ばない。
    // cent の中央値は期待基音を基準にした測定値なので、別の鍵を弾けば約 ±100 cent になる。
    // 60 cent は、調律の狂ったピアノ (実用上 50 cent 程度まで) を残しつつ
    // 隣の鍵 (100 cent) を落とせる位置に置く。ここで矯正はしない。落とすだけである。
    var centsMedian = cents.length ? medianOf(cents) : null;
    if (isFiniteNumber(centsMedian) && Math.abs(centsMedian) > 60) {
      reasons.push("wrong_note_for_expected_fundamental");
    }

    var logRatios = null;
    var oddEven = null;
    var slope = null;
    if (partials) {
      var reference = partials[0];
      logRatios = [];
      var oddPower = 0;
      var evenPower = 0;
      var slopeNum = 0;
      var slopeCount = 0;
      for (var t = 0; t < partials.length; t += 1) {
        if (partials[t] === null) {
          logRatios.push(null);
          continue;
        }
        var relDb = partials[t] - reference;
        logRatios.push(relDb / 20);
        var linear = Math.pow(10, relDb / 10);
        if ((t + 1) % 2 === 1) oddPower += linear;
        else evenPower += linear;
        if (t > 0) {
          slopeNum += relDb / (Math.log(t + 1) / Math.LN2);
          slopeCount += 1;
        }
      }
      oddEven = oddPower > 0 ? evenPower / oddPower : null;
      slope = slopeCount ? slopeNum / slopeCount / 20 : null;
    }

    return {
      ok: reasons.length === 0,
      reasons: reasons,
      features: {
        expected_midi: expectedMidi,
        onset_ms: onsetMs,
        snr_db: snrDb,
        rise_db: onset.riseDb,
        flux_db: onset.fluxDb === undefined ? null : onset.fluxDb,
        peak_db: peakDb,
        noise_db: noiseDb,
        stable_ms: stableMs,
        clarity_median: clarities.length ? medianOf(clarities) : null,
        harmonic_log_ratio: logRatios,
        harmonic_cent_offset: centOffsets,
        odd_even_ratio: oddEven,
        spectral_slope: slope,
        inharmonicity: inharmonicity,
        stable_cents_median: centsMedian,
        stable_cents_mad: cents.length ? madOf(cents) : null
      }
    };
  }

  /** 複数 take を profile の features / adjustments へまとめる。仕様 6.3。 */
  function summariseTakes(takes) {
    var usable = [];
    for (var i = 0; i < takes.length; i += 1) {
      if (takes[i] && takes[i].ok && takes[i].features) usable.push(takes[i].features);
    }
    if (!usable.length) return null;

    var ratioMedian = [];
    var ratioMad = [];
    for (var h = 0; h < 8; h += 1) {
      var column = [];
      for (var j = 0; j < usable.length; j += 1) {
        var value = usable[j].harmonic_log_ratio ? usable[j].harmonic_log_ratio[h] : null;
        if (isFiniteNumber(value)) column.push(value);
      }
      ratioMedian.push(column.length ? medianOf(column) : 0);
      ratioMad.push(column.length ? madOf(column) : 0);
    }

    function collect(key) {
      var values = [];
      for (var k = 0; k < usable.length; k += 1) {
        if (isFiniteNumber(usable[k][key])) values.push(usable[k][key]);
      }
      return values;
    }

    var oddEven = collect("odd_even_ratio");
    var slope = collect("spectral_slope");
    var inharmonicity = collect("inharmonicity");
    var centsMad = collect("stable_cents_mad");
    var stable = collect("stable_ms");
    var snr = collect("snr_db");

    return {
      take_count: usable.length,
      features: {
        harmonic_log_ratio_median: ratioMedian,
        harmonic_log_ratio_mad: ratioMad,
        odd_even_ratio_median: oddEven.length ? medianOf(oddEven) : null,
        spectral_slope_median: slope.length ? medianOf(slope) : null,
        inharmonicity_median: inharmonicity.length ? medianOf(inharmonicity) : null,
        stable_cents_mad: centsMad.length ? medianOf(centsMad) : null,
        stable_ms_p50: stable.length ? medianOf(stable) : null,
        snr_db_p50: snr.length ? medianOf(snr) : null,
        vibrato_depth_cents_p95: centsMad.length ? quantileOf(centsMad, 0.95) : 0
      }
    };
  }

  /**
   * timbre 特徴から許容範囲内の timbre_adjustments を作る。
   *
   * 基準音高そのものは学習しない。cent の中央値は品質診断にだけ使い、
   * ここでは許容幅 (tolerance と観測時間) の決定にしか触らない。
   */
  function deriveTimbreAdjustments(summary) {
    var features = summary.features;
    var mad = features.harmonic_log_ratio_mad || [];
    var spread = 0;
    var counted = 0;
    for (var i = 0; i < mad.length; i += 1) {
      if (isFiniteNumber(mad[i])) {
        spread += mad[i];
        counted += 1;
      }
    }
    var meanMad = counted ? spread / counted : 0;

    // 倍音比のばらつきが大きい音色ほど許容幅を広げる。範囲は 8 章の表どおり。
    var tolerance = clamp(1 + meanMad, TIMBRE_RANGES.harmonic_tolerance_scale.min,
      TIMBRE_RANGES.harmonic_tolerance_scale.max);

    // 立ち上がりが遅い音色ほど、同音再打鍵の最小間隔を延ばす。
    var stable = isFiniteNumber(features.stable_ms_p50) ? features.stable_ms_p50 : 0;
    var deltaMs = clamp(Math.round(stable / 20) - 5,
      TIMBRE_RANGES.minimum_observation_delta_ms.min,
      TIMBRE_RANGES.minimum_observation_delta_ms.max);

    var multipliers = [];
    var median = features.harmonic_log_ratio_median || [];
    for (var h = 0; h < 8; h += 1) {
      // 強く出る倍音を少しだけ重くする。範囲を 0.7-1.3 に閉じるので暴走しない。
      var value = isFiniteNumber(median[h]) ? median[h] : 0;
      multipliers.push(clamp(1 + value * 0.15, TIMBRE_RANGES.partial_weight_multipliers.min,
        TIMBRE_RANGES.partial_weight_multipliers.max));
    }

    var vibrato = clamp(
      isFiniteNumber(features.vibrato_depth_cents_p95) ? features.vibrato_depth_cents_p95 : 0,
      TIMBRE_RANGES.vibrato_tracking_cents.min, TIMBRE_RANGES.vibrato_tracking_cents.max
    );

    return {
      harmonic_tolerance_scale: tolerance,
      partial_weight_multipliers: multipliers,
      minimum_observation_delta_ms: deltaMs,
      vibrato_tracking_cents: vibrato
    };
  }

  // ===========================================================================
  // 実装順 3: generic / candidate の offline 比較
  // ===========================================================================

  /**
   * 同じ PCM と同じ environment profile を baseline と candidate へ流し、
   * timbre profile だけを独立変数にする。仕様 9 章。
   *
   * 期待音は検出器へ渡さない。突き合わせは PCM を流し終えたあとにしか行わない。
   */
  /**
   * baseline と candidate を 1 take ずつ比べる器。
   *
   * PCM を溜めずに済むよう、比較器と収集器で同じ実装を共有する。
   * holdout は別 run や以後の練習から集めるので、raw 音声を持ち回ると
   * 仕様 11 章の「raw 音声を profile へ埋め込まない」を破りやすくなる。
   * ここで即座に判定して結果だけを残せば、音声を捨てられる。
   */
  function createPairedComparator(input) {
    var engine = requireEngine(input.engine);
    var defaults = engine.getDefaults();
    var baselineOptions = toEngineOptions(defaults, input.environmentProfile, null).options;
    var candidateOptions = toEngineOptions(defaults, input.environmentProfile, input.timbreProfile).options;

    function runOne(pcm, sampleRate, options) {
      var events = [];
      var processorOptions = { sampleRate: sampleRate, twoStage: true, emitObservations: false,
        onEvent: function (event) { events.push(event); } };
      for (var key in options) {
        if (Object.prototype.hasOwnProperty.call(options, key)) processorOptions[key] = options[key];
      }
      var processor = engine.createProcessor(processorOptions);
      processor.pushSamples(pcm, 0);
      processor.flush();
      var terminal = null;
      for (var i = 0; i < events.length; i += 1) {
        if (events[i].type === "pitch") { terminal = events[i]; break; }
      }
      return terminal;
    }

    function classify(terminal, expectedMidi) {
      if (!terminal || terminal.status !== "resolved") {
        return { outcome: "no_output", accepted: false, latencyMs: terminal ? terminal.latencyMs : null };
      }
      var answerable = !!terminal.effectiveInTargetRange && !terminal.clipping;
      var outcome;
      if (terminal.rawMidi === expectedMidi) outcome = "exact";
      else if (Math.abs(terminal.rawMidi - expectedMidi) % 12 === 0) outcome = "octave";
      else outcome = "other";
      return {
        outcome: outcome,
        accepted: answerable,
        clippingAccepted: answerable && !!terminal.clipping,
        latencyMs: terminal.latencyMs
      };
    }

    return {
      compareOne: function (take) {
        var rate = take.sampleRate || input.sampleRate;
        return {
          take_id: take.take_id,
          expected_midi: take.expectedMidi,
          baseline: classify(runOne(take.pcm, rate, baselineOptions), take.expectedMidi),
          candidate: classify(runOne(take.pcm, rate, candidateOptions), take.expectedMidi)
        };
      }
    };
  }

  /**
   * 同じ PCM と同じ environment profile を baseline と candidate へ流し、
   * timbre profile だけを独立変数にする。仕様 9 章。
   *
   * 期待音は検出器へ渡さない。突き合わせは PCM を流し終えたあとにしか行わない。
   */
  function comparePairedTakes(input) {
    var comparator = createPairedComparator(input);
    var paired = [];
    for (var i = 0; i < input.takes.length; i += 1) {
      paired.push(comparator.compareOne(input.takes[i]));
    }
    return {
      paired: paired,
      baseline: summarisePaired(paired, "baseline"),
      candidate: summarisePaired(paired, "candidate")
    };
  }

  function summarisePaired(paired, side) {
    var summary = {
      total: paired.length,
      exact: 0,
      octave: 0,
      other: 0,
      noOutput: 0,
      accepted: 0,
      clippingAccepted: 0,
      latencies: [],
      worstByNote: {}
    };
    for (var i = 0; i < paired.length; i += 1) {
      var result = paired[i][side];
      if (result.outcome === "exact") summary.exact += 1;
      else if (result.outcome === "octave") summary.octave += 1;
      else if (result.outcome === "other") summary.other += 1;
      else summary.noOutput += 1;
      if (result.accepted) summary.accepted += 1;
      if (result.clippingAccepted) summary.clippingAccepted += 1;
      if (isFiniteNumber(result.latencyMs)) summary.latencies.push(result.latencyMs);

      var key = String(paired[i].expected_midi);
      if (!summary.worstByNote[key]) summary.worstByNote[key] = { total: 0, exact: 0 };
      summary.worstByNote[key].total += 1;
      if (result.outcome === "exact") summary.worstByNote[key].exact += 1;
    }
    summary.latencyP95 = summary.latencies.length ? quantileOf(summary.latencies, 0.95) : null;
    summary.exactRecall = summary.total ? summary.exact / summary.total : 0;
    summary.acceptedAccuracy = summary.accepted ? summary.exact / summary.accepted : 0;
    summary.coverage = summary.total ? summary.accepted / summary.total : 0;
    return summary;
  }

  // ===========================================================================
  // 実装順 6: holdout 採用判定
  // ===========================================================================

  /**
   * 採否を決める。仕様 9 章。
   *
   * 少数 holdout から母比率を主張しない。ここが見るのは
   * 「同じ PCM・同じ environment で timbre だけを入れたときに悪化しないか」だけである。
   */
  function evaluateAdoption(input) {
    var comparison = input.comparison;
    var mode = input.mode === "persistent" ? "persistent" : "quick";
    var baseline = comparison.baseline;
    var candidate = comparison.candidate;
    var reasons = [];

    if (candidate.octave > baseline.octave) reasons.push("octave_error_increased");
    if (candidate.other > baseline.other) reasons.push("other_error_increased");
    if (candidate.clippingAccepted > 0) reasons.push("clipping_accepted");
    // false accepted の代理: 期待音と違うのに accepted になった件数。
    var baselineFalse = 0;
    var candidateFalse = 0;
    for (var i = 0; i < comparison.paired.length; i += 1) {
      var row = comparison.paired[i];
      if (row.baseline.accepted && row.baseline.outcome !== "exact") baselineFalse += 1;
      if (row.candidate.accepted && row.candidate.outcome !== "exact") candidateFalse += 1;
    }
    if (candidateFalse > baselineFalse) reasons.push("false_accepted_increased");
    if (candidate.exact < baseline.exact) reasons.push("exact_count_below_baseline");
    // coverage を増やすために accepted accuracy を下げていないか。
    if (candidate.coverage > baseline.coverage &&
        candidate.acceptedAccuracy < baseline.acceptedAccuracy) {
      reasons.push("coverage_gained_by_lowering_accepted_accuracy");
    }
    // baseline が当てていた take を candidate が誤りへ変えていないか。
    for (var j = 0; j < comparison.paired.length; j += 1) {
      var pair = comparison.paired[j];
      if (pair.baseline.outcome === "exact" &&
          (pair.candidate.outcome === "octave" || pair.candidate.outcome === "other")) {
        reasons.push("regressed_take_" + pair.take_id);
      }
    }
    // 音ごとの worst group が悪化していないか。
    for (var note in baseline.worstByNote) {
      if (!Object.prototype.hasOwnProperty.call(baseline.worstByNote, note)) continue;
      var before = baseline.worstByNote[note];
      var after = candidate.worstByNote[note];
      if (after && after.exact < before.exact) reasons.push("worst_group_regressed_midi_" + note);
    }
    if (isFiniteNumber(candidate.latencyP95) && candidate.latencyP95 > 180) {
      reasons.push("p95_latency_above_180ms");
    }

    if (mode === "quick") {
      if (comparison.paired.length < 8) reasons.push("quick_needs_8_safety_takes");
      if (candidate.octave > 0) reasons.push("quick_requires_zero_octave_error");
      if (candidate.other > 0) reasons.push("quick_requires_zero_other_error");
      if (candidateFalse > 0) reasons.push("quick_requires_zero_false_accepted");
      return {
        decision: reasons.length ? "rejected" : "session_provisional",
        reasons: reasons,
        // quick は現在セッション限定。永続 active にしない。
        persistent: false
      };
    }

    if (comparison.paired.length < 51) reasons.push("persistent_needs_51_holdout_takes");
    var perNote = {};
    for (var k = 0; k < comparison.paired.length; k += 1) {
      var midi = String(comparison.paired[k].expected_midi);
      perNote[midi] = (perNote[midi] || 0) + 1;
    }
    for (var note2 in perNote) {
      if (!Object.prototype.hasOwnProperty.call(perNote, note2)) continue;
      if (perNote[note2] < 3) reasons.push("persistent_needs_3_takes_for_midi_" + note2);
    }
    if (input.calibrationTakeIds && input.holdoutTakeIds) {
      for (var m = 0; m < input.holdoutTakeIds.length; m += 1) {
        if (input.calibrationTakeIds.indexOf(input.holdoutTakeIds[m]) >= 0) {
          reasons.push("holdout_overlaps_calibration");
          break;
        }
      }
    }

    return {
      decision: reasons.length ? "rejected" : "persistent_active",
      reasons: reasons,
      persistent: reasons.length === 0
    };
  }

  // ===========================================================================
  // 実装順 4: environment calibration の進行
  // ===========================================================================
  //
  // 仕様 4.2 の手順をそのまま状態機械にする。DOM も MediaStream も知らないので、
  // 画面側は「PCM を渡す」「状態を読む」「評価する」しかしない。
  //
  //   1. 3 秒間、何も鳴らさない
  //   2. 2 秒間、普段どおりの室内音を保つ
  //   3. 突発音や会話が入ったら自動で再試行する
  //   4. noise floor、帯域別 noise、false attack 候補を表示する
  //
  // 750ms では終わらせない。最低 5 秒のうち有効な静音区間を 3 秒以上取る。

  var ENVIRONMENT_PHASES = [
    { id: "quiet", label: "何も鳴らさないでください", ms: 3000 },
    { id: "room", label: "普段どおりの室内音のままにしてください", ms: 2000 }
  ];
  var MIN_VALID_SILENCE_MS = 3000;
  // 静音中のレベルの暴れ幅がこれを超えたら、会話や物音が入ったとみなす。
  // 実測 (48kHz 8秒) は 無音 1.2 / 扇風機 2.0 / 空調ハム 2.6 / 打音 2.1 / 会話 18.7 dB。
  // 定常な環境はすべて 3dB 以内なので、8dB は両者のあいだに十分な余裕を持って置ける。
  // 周期性で判定してはいけない。扇風機のハムは periodicity_p95 が 0.88 まで上がるので、
  // 正常な室内音を会話として弾いてしまう。
  var QUIET_SPREAD_LIMIT_DB = 8;

  function createEnvironmentCalibrationRun(options) {
    options = options || {};
    var engine = requireEngine(options.engine);
    var sampleRate = options.sampleRate;
    if (!sampleRateFamily(sampleRate)) throw new Error("sampleRate must be a positive integer");

    var totalMs = 0;
    for (var p = 0; p < ENVIRONMENT_PHASES.length; p += 1) totalMs += ENVIRONMENT_PHASES[p].ms;
    var totalSamples = Math.round((totalMs / 1000) * sampleRate);
    var buffer = new Float32Array(totalSamples);
    var written = 0;
    var attempts = 0;

    function elapsedMs() {
      return (written / sampleRate) * 1000;
    }

    function currentPhase() {
      var ms = elapsedMs();
      var start = 0;
      for (var i = 0; i < ENVIRONMENT_PHASES.length; i += 1) {
        var phase = ENVIRONMENT_PHASES[i];
        if (ms < start + phase.ms) {
          return {
            index: i,
            id: phase.id,
            label: phase.label,
            elapsedInPhaseMs: ms - start,
            remainingInPhaseMs: start + phase.ms - ms
          };
        }
        start += phase.ms;
      }
      return null;
    }

    function pushSamples(samples) {
      var count = Math.min(samples.length, buffer.length - written);
      for (var i = 0; i < count; i += 1) buffer[written + i] = samples[i];
      written += count;
      return written;
    }

    function getState() {
      var phase = currentPhase();
      return {
        attempts: attempts,
        elapsedMs: elapsedMs(),
        totalMs: totalMs,
        complete: written >= totalSamples,
        phase: phase,
        phases: ENVIRONMENT_PHASES.slice()
      };
    }

    function reset() {
      written = 0;
      buffer = new Float32Array(totalSamples);
    }

    /**
     * 収録を評価する。合格しなければ retry 理由を返し、profile を作らない。
     * 静音を測るのは quiet 区間だけで、室内音区間は「普段の環境」を確認するために使う。
     */
    function evaluate() {
      attempts += 1;
      if (written < totalSamples) {
        return { ok: false, retry: true, recoverable: false, reason: "recording_incomplete", features: null };
      }
      var quietSamples = Math.round((ENVIRONMENT_PHASES[0].ms / 1000) * sampleRate);
      var quiet = analyseEnvironment({
        pcm: buffer.subarray(0, quietSamples), sampleRate: sampleRate, engine: engine
      });
      var whole = analyseEnvironment({ pcm: buffer, sampleRate: sampleRate, engine: engine });

      var spread = quiet.features.broadband_noise_db_p90 - quiet.features.broadband_noise_db_p25;
      var reasons = [];
      if (quiet.features.impulse_count > 0) reasons.push("impulse_during_quiet");
      if (spread > QUIET_SPREAD_LIMIT_DB) reasons.push("voice_or_movement_during_quiet");
      // 有効な静音は収録全体 (5秒) から数える。仕様 4.2 の「最低5秒のうち3秒以上」。
      // quiet 区間 (3秒) だけで数えると、hop の切り捨てで上限が 2997ms になり、
      // 3000ms の条件に構造的に到達できない。
      if (whole.features.valid_silence_ms < MIN_VALID_SILENCE_MS) reasons.push("not_enough_valid_silence");

      if (reasons.length) {
        // 生活音や人の声が一度入っただけで計測を捨てると、家庭環境では終わらない。
        // 判定は落としたまま、使える調整値は作って採否を呼び出し側に委ねる。
        // 有効な静音がゼロのときだけ noise floor を作れないので回復不能にする。
        var recoverable = whole.features.valid_silence_ms > 0;
        return {
          ok: false,
          retry: true,
          recoverable: recoverable,
          reason: reasons[0],
          reasons: reasons,
          features: whole.features,
          quiet_features: quiet.features,
          quiet_spread_db: spread,
          adjustments: recoverable
            ? deriveEnvironmentAdjustments(quiet.features, { durationMs: ENVIRONMENT_PHASES[0].ms })
            : null
        };
      }

      // 表示用と適用用を分ける。適用値は静音区間から、表示は全体から出す。
      var adjustments = deriveEnvironmentAdjustments(quiet.features, { durationMs: ENVIRONMENT_PHASES[0].ms });
      return {
        ok: true,
        retry: false,
        reason: null,
        reasons: [],
        features: whole.features,
        quiet_features: quiet.features,
        quiet_spread_db: spread,
        adjustments: adjustments,
        sample_rate_family: whole.sample_rate_family
      };
    }

    /**
     * 評価結果から environment profile を組み立てる。
     * lifetime は media_stream 固定で、永続化も import もできない。
     */
    function buildProfile(evaluation, context) {
      if (!evaluation || !evaluation.ok) throw new Error("cannot build a profile from a failed run");
      context = context || {};
      if (!isNonEmptyString(context.session_id)) throw new Error("session_id is required");
      if (!isValidFingerprint(context.input_device_fingerprint)) {
        throw new Error("a valid input_device_fingerprint is required");
      }
      return {
        schema_version: SCHEMA_VERSION,
        profile_id: context.profile_id || ("env-" + context.session_id),
        engine_version: context.engine_version || "unknown",
        created_at: context.created_at || new Date(0).toISOString(),
        kind: "environment",
        session_id: context.session_id,
        lifetime: "media_stream",
        input_device_fingerprint: context.input_device_fingerprint,
        sample_rate_family: evaluation.sample_rate_family,
        input_settings: context.input_settings,
        features: evaluation.quiet_features,
        environment_adjustments: evaluation.adjustments,
        expires_on: ENVIRONMENT_EXPIRY.slice()
      };
    }

    return {
      totalMs: totalMs,
      phases: ENVIRONMENT_PHASES.slice(),
      pushSamples: pushSamples,
      getState: getState,
      evaluate: evaluate,
      buildProfile: buildProfile,
      reset: reset
    };
  }

  // ===========================================================================
  // 実装順 5: quick instrument flow
  // ===========================================================================
  //
  // 仕様 4.3。C4 から C5 までの 8 音を各 2 回。
  // 1 回目を特徴抽出、2 回目を安全確認に使い、同じ take を兼用しない。
  // 兼用すると、学習に使った音で学習結果を検証することになり、必ず良く見える。
  //
  // 8 件では 99% 台の精度を推定できないので、quick profile は現在セッション限定の
  // provisional にとどめる。永続 active にできるのは full holdout を通したときだけである。

  var QUICK_NOTES = [60, 62, 64, 65, 67, 69, 71, 72]; // C4 D4 E4 F4 G4 A4 B4 C5

  // pass ごとにまとめて 8 音を回す。同じ音を 2 回続けて弾かせると、
  // 2 回目の take が 1 回目の減衰を拾い、overlapping_notes で落ちやすくなる。
  var QUICK_PASSES = [
    { role: "feature", label: "1周目：音色の特徴を測ります" },
    { role: "safety", label: "2周目：安全確認に使います" }
  ];

  function createQuickInstrumentRun(options) {
    options = options || {};
    var engine = requireEngine(options.engine);
    var sampleRate = options.sampleRate;
    if (!sampleRateFamily(sampleRate)) throw new Error("sampleRate must be a positive integer");
    var environmentProfile = options.environmentProfile || null;

    var steps = [];
    for (var p = 0; p < QUICK_PASSES.length; p += 1) {
      for (var n = 0; n < QUICK_NOTES.length; n += 1) {
        steps.push({
          index: steps.length,
          midi: QUICK_NOTES[n],
          note: midiToName(QUICK_NOTES[n]),
          role: QUICK_PASSES[p].role,
          pass: p + 1,
          passLabel: QUICK_PASSES[p].label,
          take_id: QUICK_PASSES[p].role + "-" + QUICK_NOTES[n]
        });
      }
    }

    var index = 0;
    var featureTakes = [];
    var featureIds = [];
    var safetyTakes = [];

    function getState() {
      return {
        index: index,
        total: steps.length,
        complete: index >= steps.length,
        step: index < steps.length ? steps[index] : null,
        featureCount: featureTakes.length,
        safetyCount: safetyTakes.length
      };
    }

    /**
     * 1 take 分の PCM を渡す。品質を満たさない take は採用せず、同じ音で再試行させる。
     * 期待音は品質判定と倍音位置の測定にだけ使う。検出器へは渡さない。
     */
    function pushTake(pcm) {
      if (index >= steps.length) return { ok: false, reasons: ["run_complete"], advanced: false, step: null };
      var step = steps[index];
      var analysed = analyseTake({
        pcm: pcm, sampleRate: sampleRate, expectedMidi: step.midi, engine: engine
      });
      if (!analysed.ok) {
        return { ok: false, reasons: analysed.reasons, advanced: false, step: step, features: analysed.features };
      }
      if (step.role === "feature") {
        featureTakes.push(analysed);
        featureIds.push(step.take_id);
      } else {
        // 安全確認は検出をやり直して比べるので、PCM をそのまま持っておく。
        safetyTakes.push({
          take_id: step.take_id,
          pcm: pcm,
          sampleRate: sampleRate,
          expectedMidi: step.midi
        });
      }
      index += 1;
      return { ok: true, reasons: [], advanced: true, step: step, features: analysed.features };
    }

    function reset() {
      index = 0;
      featureTakes = [];
      featureIds = [];
      safetyTakes = [];
    }

    /**
     * 収録を締める。candidate profile を作り、安全確認 take だけで採否を出す。
     * 返す adoption.persistent は quick では必ず false になる。
     */
    function finish(context) {
      context = context || {};
      if (index < steps.length) {
        return { ok: false, reason: "run_incomplete", profile: null, adoption: null };
      }
      var summary = summariseTakes(featureTakes);
      if (!summary || !summary.take_count) {
        return { ok: false, reason: "no_usable_takes", profile: null, adoption: null };
      }
      var adjustments = deriveTimbreAdjustments(summary);
      var profile = {
        schema_version: SCHEMA_VERSION,
        profile_id: context.profile_id || ("profile-quick-" + (context.session_id || "session")),
        engine_version: context.engine_version || "unknown",
        created_at: context.created_at || new Date(0).toISOString(),
        kind: "instrument_timbre",
        instrument: context.instrument || "unknown_instrument",
        timbre: context.timbre || "unknown_timbre",
        input_compatibility: {
          input_device_fingerprint: context.input_device_fingerprint,
          sample_rate_family: sampleRateFamily(sampleRate),
          channel_count: context.input_settings ? context.input_settings.channel_count : 1,
          echo_cancellation: context.input_settings ? context.input_settings.echo_cancellation : false,
          noise_suppression: context.input_settings ? context.input_settings.noise_suppression : false,
          auto_gain_control: context.input_settings ? context.input_settings.auto_gain_control : false
        },
        features: summary.features,
        timbre_adjustments: adjustments,
        validation_evidence: {
          calibration_take_ids: featureIds.slice(),
          holdout_take_ids: safetyTakes.map(function (take) { return take.take_id; }),
          baseline_report_id: context.baseline_report_id || null,
          candidate_report_id: context.candidate_report_id || null
        }
      };

      var validation = validateTimbreProfile(profile, { engineVersion: context.engine_version });
      if (!validation.valid) {
        return { ok: false, reason: "invalid_profile", errors: validation.errors, profile: profile, adoption: null };
      }

      // 同じ PCM と同じ environment を通し、timbre profile だけを独立変数にする。
      var comparison = comparePairedTakes({
        takes: safetyTakes,
        environmentProfile: environmentProfile,
        timbreProfile: profile,
        engine: engine
      });
      var adoption = evaluateAdoption({ comparison: comparison, mode: "quick" });

      return {
        ok: adoption.decision === "session_provisional",
        reason: adoption.decision === "session_provisional" ? null : "adoption_rejected",
        profile: profile,
        summary: summary,
        comparison: comparison,
        adoption: adoption,
        // quick は永続 active にしない。仕様 4.3 / 4.5。
        persistent: false,
        appliedOptions: toEngineOptions(engine.getDefaults(), environmentProfile, profile)
      };
    }

    return {
      notes: QUICK_NOTES.slice(),
      steps: steps.slice(),
      getState: getState,
      pushTake: pushTake,
      finish: finish,
      reset: reset
    };
  }

  // ===========================================================================
  // 実装順 8: full calibration と音色切替
  // ===========================================================================
  //
  // 仕様 4.4。C4〜E5 の 17 半音を各 2 回、特徴抽出用に収録する。
  // 採否を決める holdout は「別 run または以後の練習」から各音 3 件以上、合計 51 件以上を集める。
  // holdout が揃うまで永続 active にしない。
  //
  // holdout は raw 音声を溜めずに集める。仕様 11 章が raw 音声の保持を lab の明示録音だけに
  // 限っているので、take が届いた時点で baseline と candidate を両方走らせ、結果だけを残す。
  // こうすると別セッションへ持ち越しても音声を持ち回らずに済む。

  var FULL_MIN_MIDI = 60;
  var FULL_MAX_MIDI = 76;
  var FULL_TAKES_PER_NOTE = 2;
  var PERSISTENT_MIN_HOLDOUT_TOTAL = 51;
  var PERSISTENT_MIN_HOLDOUT_PER_NOTE = 3;

  function fullNotes() {
    var notes = [];
    for (var midi = FULL_MIN_MIDI; midi <= FULL_MAX_MIDI; midi += 1) notes.push(midi);
    return notes;
  }

  /**
   * full の特徴抽出 run。17 音 × 2 周。
   *
   * quick と同じく pass ごとにまとめて回す。同じ音を続けて弾かせると
   * 2 回目が 1 回目の減衰を拾う。
   *
   * 途中中断から再開できるよう、状態は PCM を含まない snapshot で出し入れする。
   * 特徴抽出が終わった take は測定値しか要らないので、音声を保持する理由がない。
   */
  function createFullInstrumentRun(options) {
    options = options || {};
    var engine = requireEngine(options.engine);
    var sampleRate = options.sampleRate;
    if (!sampleRateFamily(sampleRate)) throw new Error("sampleRate must be a positive integer");
    var dynamics = options.dynamics || "mf";

    var steps = [];
    for (var pass = 1; pass <= FULL_TAKES_PER_NOTE; pass += 1) {
      var notes = fullNotes();
      for (var n = 0; n < notes.length; n += 1) {
        steps.push({
          index: steps.length,
          midi: notes[n],
          note: midiToName(notes[n]),
          pass: pass,
          role: "feature",
          take_id: "full-" + dynamics + "-p" + pass + "-" + notes[n]
        });
      }
    }

    var index = 0;
    var takes = [];

    function getState() {
      return {
        index: index,
        total: steps.length,
        complete: index >= steps.length,
        step: index < steps.length ? steps[index] : null,
        dynamics: dynamics,
        takeCount: takes.length
      };
    }

    function pushTake(pcm) {
      if (index >= steps.length) return { ok: false, reasons: ["run_complete"], advanced: false, step: null };
      var step = steps[index];
      var analysed = analyseTake({
        pcm: pcm, sampleRate: sampleRate, expectedMidi: step.midi, engine: engine
      });
      if (!analysed.ok) {
        return { ok: false, reasons: analysed.reasons, advanced: false, step: step, features: analysed.features };
      }
      takes.push({ take_id: step.take_id, midi: step.midi, analysed: analysed });
      index += 1;
      return { ok: true, reasons: [], advanced: true, step: step, features: analysed.features };
    }

    /** 中断・再開用。PCM は入れない。 */
    function toSnapshot() {
      return {
        schema_version: SCHEMA_VERSION,
        sample_rate_family: sampleRateFamily(sampleRate),
        dynamics: dynamics,
        index: index,
        takes: takes.map(function (take) {
          return { take_id: take.take_id, midi: take.midi, features: take.analysed.features };
        })
      };
    }

    function restore(snapshot) {
      if (!isPlainObject(snapshot)) throw new Error("snapshot is required");
      if (snapshot.schema_version !== SCHEMA_VERSION) throw new Error("snapshot schema mismatch");
      if (snapshot.sample_rate_family !== sampleRateFamily(sampleRate)) {
        // sample rate が変わった収録を継ぎ足すと、倍音位置が bin 単位でずれた特徴が混ざる。
        throw new Error("snapshot sample_rate_family mismatch");
      }
      if (snapshot.dynamics !== dynamics) throw new Error("snapshot dynamics mismatch");
      index = Math.min(steps.length, Math.max(0, snapshot.index | 0));
      takes = (snapshot.takes || []).map(function (take) {
        return { take_id: take.take_id, midi: take.midi, analysed: { ok: true, reasons: [], features: take.features } };
      });
      return getState();
    }

    /** candidate profile を作る。採否はここでは決めない。holdout が要る。 */
    function finish(context) {
      context = context || {};
      if (index < steps.length) {
        return { ok: false, reason: "run_incomplete", profile: null };
      }
      var summary = summariseTakes(takes.map(function (take) { return take.analysed; }));
      if (!summary || !summary.take_count) return { ok: false, reason: "no_usable_takes", profile: null };

      var profile = {
        schema_version: SCHEMA_VERSION,
        profile_id: context.profile_id || ("profile-full-" + dynamics + "-" + (context.session_id || "session")),
        engine_version: context.engine_version || "unknown",
        created_at: context.created_at || new Date(0).toISOString(),
        kind: "instrument_timbre",
        instrument: context.instrument || "unknown_instrument",
        timbre: context.timbre || "unknown_timbre",
        input_compatibility: {
          input_device_fingerprint: context.input_device_fingerprint,
          sample_rate_family: sampleRateFamily(sampleRate),
          channel_count: context.input_settings ? context.input_settings.channel_count : 1,
          echo_cancellation: context.input_settings ? context.input_settings.echo_cancellation : false,
          noise_suppression: context.input_settings ? context.input_settings.noise_suppression : false,
          auto_gain_control: context.input_settings ? context.input_settings.auto_gain_control : false
        },
        features: summary.features,
        timbre_adjustments: deriveTimbreAdjustments(summary),
        validation_evidence: {
          calibration_take_ids: takes.map(function (take) { return take.take_id; }),
          holdout_take_ids: [],
          baseline_report_id: context.baseline_report_id || null,
          candidate_report_id: context.candidate_report_id || null
        }
      };
      var validation = validateTimbreProfile(profile, { engineVersion: context.engine_version });
      if (!validation.valid) {
        return { ok: false, reason: "invalid_profile", errors: validation.errors, profile: profile };
      }
      return {
        ok: true,
        reason: null,
        profile: profile,
        summary: summary,
        // holdout がまだ無いので永続 active にはできない。
        persistent: false,
        needsHoldout: true
      };
    }

    return {
      notes: fullNotes(),
      steps: steps.slice(),
      dynamics: dynamics,
      getState: getState,
      pushTake: pushTake,
      finish: finish,
      toSnapshot: toSnapshot,
      restore: restore
    };
  }

  /**
   * holdout の蓄積器。仕様 4.4 / 9 章。
   *
   * take が届くたびに baseline と candidate をその場で走らせ、結果だけを残して PCM を捨てる。
   * calibration に使った take と同じ ID は受け付けない。兼用すると必ず良く見える。
   */
  function createHoldoutCollector(options) {
    options = options || {};
    var engine = requireEngine(options.engine);
    var timbreProfile = options.timbreProfile;
    if (!isPlainObject(timbreProfile)) throw new Error("timbreProfile is required");
    var calibrationIds = ((timbreProfile.validation_evidence || {}).calibration_take_ids || []).slice();
    var comparator = createPairedComparator({
      engine: engine,
      sampleRate: options.sampleRate,
      environmentProfile: options.environmentProfile || null,
      timbreProfile: timbreProfile
    });

    var paired = [];
    var seen = {};

    function add(take) {
      if (!take || !isNonEmptyString(take.take_id)) throw new Error("take_id is required");
      if (calibrationIds.indexOf(take.take_id) >= 0) {
        return { ok: false, reason: "take_used_for_calibration" };
      }
      if (Object.prototype.hasOwnProperty.call(seen, take.take_id)) {
        return { ok: false, reason: "duplicate_take_id" };
      }
      seen[take.take_id] = true;
      var row = comparator.compareOne(take);
      paired.push(row);
      return { ok: true, row: row };
    }

    function getCoverage() {
      var perNote = {};
      for (var i = 0; i < paired.length; i += 1) {
        var key = String(paired[i].expected_midi);
        perNote[key] = (perNote[key] || 0) + 1;
      }
      var notes = fullNotes();
      var missing = [];
      var minPerNote = Infinity;
      for (var n = 0; n < notes.length; n += 1) {
        var count = perNote[String(notes[n])] || 0;
        if (count < minPerNote) minPerNote = count;
        if (count < PERSISTENT_MIN_HOLDOUT_PER_NOTE) {
          missing.push({ midi: notes[n], note: midiToName(notes[n]), have: count, need: PERSISTENT_MIN_HOLDOUT_PER_NOTE });
        }
      }
      return {
        total: paired.length,
        perNote: perNote,
        minPerNote: minPerNote === Infinity ? 0 : minPerNote,
        missing: missing,
        needTotal: PERSISTENT_MIN_HOLDOUT_TOTAL,
        needPerNote: PERSISTENT_MIN_HOLDOUT_PER_NOTE,
        ready: paired.length >= PERSISTENT_MIN_HOLDOUT_TOTAL && missing.length === 0
      };
    }

    function getComparison() {
      return {
        paired: paired.slice(),
        baseline: summarisePaired(paired, "baseline"),
        candidate: summarisePaired(paired, "candidate")
      };
    }

    function evaluate() {
      var coverage = getCoverage();
      if (!coverage.ready) {
        return {
          decision: "rejected",
          persistent: false,
          reasons: ["holdout_not_ready"],
          coverage: coverage
        };
      }
      var comparison = getComparison();
      var adoption = evaluateAdoption({
        comparison: comparison,
        mode: "persistent",
        calibrationTakeIds: calibrationIds,
        holdoutTakeIds: paired.map(function (row) { return row.take_id; })
      });
      adoption.coverage = coverage;
      adoption.comparison = comparison;
      return adoption;
    }

    /** 別セッションへ持ち越すための状態。raw 音声は入らない。 */
    function toSnapshot() {
      return {
        schema_version: SCHEMA_VERSION,
        profile_id: timbreProfile.profile_id,
        paired: paired.slice()
      };
    }

    function restore(snapshot) {
      if (!isPlainObject(snapshot)) throw new Error("snapshot is required");
      if (snapshot.schema_version !== SCHEMA_VERSION) throw new Error("snapshot schema mismatch");
      if (snapshot.profile_id !== timbreProfile.profile_id) {
        // 別 profile の holdout を継ぎ足すと、比べていない profile を採用してしまう。
        throw new Error("snapshot belongs to another profile");
      }
      paired = (snapshot.paired || []).slice();
      seen = {};
      for (var i = 0; i < paired.length; i += 1) seen[paired[i].take_id] = true;
      return getCoverage();
    }

    /** 採用が決まった profile へ holdout の証拠を書き戻す。 */
    function attachEvidence(profile) {
      var copy = JSON.parse(JSON.stringify(profile));
      copy.validation_evidence.holdout_take_ids = paired.map(function (row) { return row.take_id; });
      return copy;
    }

    return {
      add: add,
      getCoverage: getCoverage,
      getComparison: getComparison,
      evaluate: evaluate,
      attachEvidence: attachEvidence,
      toSnapshot: toSnapshot,
      restore: restore
    };
  }

  // ===========================================================================
  // 実装順 7: 保存、選択、削除、version 失効
  // ===========================================================================
  //
  // 仕様 10 章と 11 章。ここが持つ原則は二つある。
  //
  //  1. 一致しない profile があったとき、別の profile へ自動で切り替えない。
  //     generic へ戻して再調整を案内する。似た profile を当てて誤判定するより、
  //     補正なしで正しく鳴らないほうが原因を追える。
  //  2. active かどうかは保存された JSON が自己申告しない。採用判定 (実装順 6) の
  //     結果だけが activation registry へ入る。

  var STORE_SCHEMA_VERSION = 1;
  var ACTIVE_ID_KEY = "onkan_calibration_active_profile_id";
  var REGISTRY_KEY = "__activation_registry__";

  /**
   * 永続 profile のキー。仕様 10 章。
   * environment profile はこのキーを使わない。live stream にしか結び付かないからである。
   */
  function profileKey(profile) {
    if (!isPlainObject(profile)) throw new Error("profile is required");
    if (profile.kind !== "instrument_timbre") {
      throw new Error("only an instrument_timbre profile has a persistent key");
    }
    var compatibility = profile.input_compatibility || {};
    var parts = [
      "v" + profile.schema_version,
      compatibility.input_device_fingerprint || "",
      profile.instrument || "",
      profile.timbre || "",
      compatibility.sample_rate_family || ""
    ];
    return parts.join("|");
  }

  /** テストと非ブラウザ環境用の非同期 key-value。IndexedDB と同じ形にしておく。 */
  function createMemoryAdapter() {
    var map = {};
    return {
      get: function (key) { return Promise.resolve(Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null); },
      put: function (key, value) { map[key] = value; return Promise.resolve(); },
      remove: function (key) { delete map[key]; return Promise.resolve(); },
      keys: function () { return Promise.resolve(Object.keys(map)); },
      clear: function () { map = {}; return Promise.resolve(); }
    };
  }

  /** active profile ID だけを持つ同期ストレージ。仕様 11 章。 */
  function createMemoryKeyValue() {
    var store = {};
    return {
      getItem: function (key) { return Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null; },
      setItem: function (key, value) { store[key] = String(value); },
      removeItem: function (key) { delete store[key]; }
    };
  }

  function createIndexedDbAdapter(options) {
    options = options || {};
    var factory = options.indexedDB || global.indexedDB;
    var dbName = options.dbName || "onkan-calibration";
    var storeName = options.storeName || "profiles";
    if (!factory) throw new Error("indexedDB is not available");

    function open() {
      return new Promise(function (resolve, reject) {
        var request = factory.open(dbName, STORE_SCHEMA_VERSION);
        request.onupgradeneeded = function () {
          var db = request.result;
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
        };
        request.onsuccess = function () { resolve(request.result); };
        request.onerror = function () { reject(request.error); };
      });
    }

    function run(mode, action) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var transaction = db.transaction(storeName, mode);
          var store = transaction.objectStore(storeName);
          var request = action(store);
          transaction.oncomplete = function () { db.close(); resolve(request ? request.result : undefined); };
          transaction.onerror = function () { db.close(); reject(transaction.error); };
        });
      });
    }

    return {
      get: function (key) { return run("readonly", function (s) { return s.get(key); }).then(function (v) { return v === undefined ? null : v; }); },
      put: function (key, value) { return run("readwrite", function (s) { return s.put(value, key); }); },
      remove: function (key) { return run("readwrite", function (s) { return s.delete(key); }); },
      keys: function () { return run("readonly", function (s) { return s.getAllKeys(); }).then(function (v) { return v || []; }); },
      clear: function () { return run("readwrite", function (s) { return s.clear(); }); }
    };
  }

  /**
   * profile の保存庫。
   *
   * adapter は IndexedDB でもメモリでもよい。keyValue は active profile ID だけを持つ。
   * raw 音声も個人識別子もここへ入れない。サーバー同期は実装しない。
   */
  function createProfileStore(options) {
    options = options || {};
    var adapter = options.adapter || createMemoryAdapter();
    var keyValue = options.keyValue || createMemoryKeyValue();
    var engineVersion = options.engineVersion;
    if (!isNonEmptyString(engineVersion)) throw new Error("engineVersion is required");

    function loadRegistry() {
      return adapter.get(REGISTRY_KEY).then(function (value) {
        return isPlainObject(value) ? value : {};
      });
    }

    function saveRegistry(registry) {
      return adapter.put(REGISTRY_KEY, registry);
    }

    /**
     * 保存する。environment profile は保存しない。
     * 不正な profile も保存しない。壊れた profile を後から選べてしまうと、
     * 「なぜか補正が効いている」状態の原因が追えなくなる。
     */
    function save(profile) {
      if (isPlainObject(profile) && profile.kind === "environment") {
        return Promise.reject(new Error("an environment profile belongs to one live MediaStream and is never persisted"));
      }
      var result = validateTimbreProfile(profile, {});
      if (!result.valid) {
        return Promise.reject(new Error("invalid profile: " + result.errors.join("; ")));
      }
      return adapter.put(profileKey(profile), profile).then(function () {
        return { profile_id: profile.profile_id, key: profileKey(profile) };
      });
    }

    /** 保存済み profile を全部返す。activation は registry から導く。 */
    function list() {
      return Promise.all([adapter.keys(), loadRegistry()]).then(function (pair) {
        var keys = pair[0].filter(function (key) { return key !== REGISTRY_KEY; });
        var registry = pair[1];
        return Promise.all(keys.map(function (key) { return adapter.get(key); })).then(function (values) {
          var rows = [];
          for (var i = 0; i < values.length; i += 1) {
            if (!isPlainObject(values[i])) continue;
            var record = registry[values[i].profile_id] || null;
            rows.push({
              key: keys[i],
              profile: values[i],
              activated: !!record,
              activation: record
            });
          }
          return rows;
        });
      });
    }

    /**
     * 採用判定の結果だけを activation registry へ入れる。
     * quick (session_provisional) は永続 active にしない。仕様 9 章。
     */
    function activate(profileId, adoption) {
      if (!isPlainObject(adoption)) {
        return Promise.reject(new Error("an adoption decision is required to activate a profile"));
      }
      if (adoption.decision !== "persistent_active" || !adoption.persistent) {
        return Promise.reject(new Error(
          "only a persistent_active adoption can activate a profile, got " + adoption.decision
        ));
      }
      return list().then(function (rows) {
        var found = null;
        for (var i = 0; i < rows.length; i += 1) {
          if (rows[i].profile.profile_id === profileId) found = rows[i];
        }
        if (!found) throw new Error("unknown profile_id " + profileId);
        return loadRegistry().then(function (registry) {
          registry[profileId] = {
            profile_id: profileId,
            key: found.key,
            engine_version: found.profile.engine_version,
            decision: adoption.decision,
            baseline_report_id: (found.profile.validation_evidence || {}).baseline_report_id || null,
            candidate_report_id: (found.profile.validation_evidence || {}).candidate_report_id || null
          };
          return saveRegistry(registry);
        }).then(function () {
          // localStorage 相当へ入れるのは ID だけ。profile 本体を入れない。
          keyValue.setItem(ACTIVE_ID_KEY, profileId);
          return { profile_id: profileId };
        });
      });
    }

    function deactivate(profileId) {
      return loadRegistry().then(function (registry) {
        delete registry[profileId];
        return saveRegistry(registry);
      }).then(function () {
        if (keyValue.getItem(ACTIVE_ID_KEY) === profileId) keyValue.removeItem(ACTIVE_ID_KEY);
      });
    }

    function remove(profileId) {
      return list().then(function (rows) {
        var target = null;
        for (var i = 0; i < rows.length; i += 1) {
          if (rows[i].profile.profile_id === profileId) target = rows[i];
        }
        if (!target) return null;
        return adapter.remove(target.key).then(function () { return deactivate(profileId); });
      });
    }

    /** 全消去。仕様 11 章の「削除と全リセットを常に提供する」。 */
    function clearAll() {
      return adapter.clear().then(function () {
        keyValue.removeItem(ACTIVE_ID_KEY);
      });
    }

    /**
     * いま使ってよい profile を返す。
     *
     * 一致しなければ null を返し、理由を添える。別の profile で代用しない。
     * 返り値の status が "generic" のときは呼び出し側が無補正で動く。
     */
    function select(context) {
      context = context || {};
      var activeId = keyValue.getItem(ACTIVE_ID_KEY);
      if (!activeId) return Promise.resolve({ profile: null, status: "generic", reason: "no_active_profile" });

      return list().then(function (rows) {
        var found = null;
        for (var i = 0; i < rows.length; i += 1) {
          if (rows[i].profile.profile_id === activeId) found = rows[i];
        }
        if (!found) return { profile: null, status: "generic", reason: "active_profile_missing" };
        if (!found.activated) return { profile: null, status: "generic", reason: "not_activated" };

        var profile = found.profile;
        if (profile.schema_version !== SCHEMA_VERSION) {
          return { profile: null, status: "generic", reason: "schema_version_changed" };
        }
        if (profile.engine_version !== engineVersion) {
          return { profile: null, status: "generic", reason: "engine_version_changed" };
        }

        var compatibility = profile.input_compatibility || {};
        if (isNonEmptyString(context.input_device_fingerprint) &&
            compatibility.input_device_fingerprint !== context.input_device_fingerprint) {
          return { profile: null, status: "generic", reason: "device_changed" };
        }
        if (context.input_settings) {
          var family = sampleRateFamily(context.input_settings.sample_rate);
          if (!family || compatibility.sample_rate_family !== family) {
            return { profile: null, status: "generic", reason: "sample_rate_changed" };
          }
          var flags = ["channel_count", "echo_cancellation", "noise_suppression", "auto_gain_control"];
          for (var f = 0; f < flags.length; f += 1) {
            if (compatibility[flags[f]] !== undefined &&
                compatibility[flags[f]] !== context.input_settings[flags[f]]) {
              return { profile: null, status: "generic", reason: "input_settings_changed" };
            }
          }
        }
        if (isNonEmptyString(context.instrument) && profile.instrument !== context.instrument) {
          return { profile: null, status: "generic", reason: "instrument_changed" };
        }
        if (isNonEmptyString(context.timbre) && profile.timbre !== context.timbre) {
          // 音色を切り替えたら別 profile である。近い profile で代用しない。
          return { profile: null, status: "generic", reason: "timbre_changed" };
        }
        if (context.observed) {
          var drift = detectProfileDrift(profile, context.observed);
          if (drift.drifted) return { profile: null, status: "generic", reason: "diagnostics_drift", drift: drift };
        }
        return { profile: profile, status: "active", reason: null };
      });
    }

    return {
      ACTIVE_ID_KEY: ACTIVE_ID_KEY,
      save: save,
      list: list,
      activate: activate,
      deactivate: deactivate,
      remove: remove,
      clearAll: clearAll,
      select: select,
      activeProfileId: function () { return keyValue.getItem(ACTIVE_ID_KEY); }
    };
  }

  /**
   * 実行時の観測が profile の分布からどれだけ外れているか。仕様 10 章。
   *
   * ばらつきの尺度は profile 自身が持つ MAD を使う。固定の dB 幅で判定すると、
   * ばらつきの大きい音色ほど誤って失効し、小さい音色ほど失効しなくなる。
   */
  function detectProfileDrift(profile, observed, options) {
    options = options || {};
    var limit = isFiniteNumber(options.madLimit) ? options.madLimit : 6;
    // MAD が 0 の profile (完全に同一な take しか無い) で無限大にならないための床。
    var madFloor = isFiniteNumber(options.madFloor) ? options.madFloor : 0.05;
    var features = profile.features || {};
    var median = features.harmonic_log_ratio_median;
    var mad = features.harmonic_log_ratio_mad;
    var current = observed.harmonic_log_ratio;
    if (!Array.isArray(median) || !Array.isArray(current)) {
      return { drifted: false, reason: "no_comparable_features", worst: null };
    }
    var worst = 0;
    var worstIndex = -1;
    for (var i = 0; i < median.length && i < current.length; i += 1) {
      if (!isFiniteNumber(median[i]) || !isFiniteNumber(current[i])) continue;
      var scale = Math.max(madFloor, Array.isArray(mad) && isFiniteNumber(mad[i]) ? mad[i] : 0);
      var distance = Math.abs(current[i] - median[i]) / scale;
      if (distance > worst) {
        worst = distance;
        worstIndex = i;
      }
    }
    return {
      drifted: worst > limit,
      worst: worst,
      partial: worstIndex >= 0 ? worstIndex + 1 : null,
      limit: limit
    };
  }

  global.OnkanPitchCalibration = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    FORBIDDEN_FIELDS: FORBIDDEN_FIELDS,
    ENVIRONMENT_RANGES: ENVIRONMENT_RANGES,
    TIMBRE_RANGES: TIMBRE_RANGES,
    sampleRateFamily: sampleRateFamily,
    buildFingerprintPayload: buildFingerprintPayload,
    formatFingerprint: formatFingerprint,
    ephemeralFingerprint: ephemeralFingerprint,
    isValidFingerprint: isValidFingerprint,
    validateEnvironmentProfile: validateEnvironmentProfile,
    validateTimbreProfile: validateTimbreProfile,
    environmentMatchesStream: environmentMatchesStream,
    toEngineOptions: toEngineOptions,
    // 実装順 2: DOM 非依存の特徴集計
    analyseEnvironment: analyseEnvironment,
    deriveEnvironmentAdjustments: deriveEnvironmentAdjustments,
    analyseTake: analyseTake,
    summariseTakes: summariseTakes,
    deriveTimbreAdjustments: deriveTimbreAdjustments,
    // 実装順 3: offline 比較
    comparePairedTakes: comparePairedTakes,
    // 実装順 4: environment calibration の進行
    ENVIRONMENT_PHASES: ENVIRONMENT_PHASES,
    createEnvironmentCalibrationRun: createEnvironmentCalibrationRun,
    // 実装順 5: quick instrument flow
    QUICK_NOTES: QUICK_NOTES,
    createQuickInstrumentRun: createQuickInstrumentRun,
    // 実装順 8: full calibration と音色切替
    fullNotes: fullNotes,
    createFullInstrumentRun: createFullInstrumentRun,
    createHoldoutCollector: createHoldoutCollector,
    // 実装順 6: holdout 採用判定
    evaluateAdoption: evaluateAdoption,
    // 実装順 7: 保存、選択、削除、version 失効
    profileKey: profileKey,
    createMemoryAdapter: createMemoryAdapter,
    createMemoryKeyValue: createMemoryKeyValue,
    createIndexedDbAdapter: createIndexedDbAdapter,
    createProfileStore: createProfileStore,
    detectProfileDrift: detectProfileDrift
  };
})(typeof window !== "undefined" ? window : this);
