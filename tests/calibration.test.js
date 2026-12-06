"use strict";

/*
 * T-608 実装順 1: schema、validator、単体テスト。
 *
 * docs/PITCH_CALIBRATION_SPEC.md の 13 章「単体」のうち、schema と適用に関わるものを固定する。
 * IndexedDB、UI、実機は後続の実装順で扱う。
 *
 * ここで守りたい不変条件は一つである。
 *   キャリブレーションは周波数・半音境界・MIDI番号・受理音域・オクターブを動かさない。
 */

const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");

const { OnkanPitchCalibration } = require("../pitch-calibration.js");
const { OnkanPitchEngine } = require("../pitch-engine.js");

const ENGINE_VERSION = "test-engine-0001";
const SESSION_ID = "session-20260812-0001";
const FINGERPRINT = OnkanPitchCalibration.formatFingerprint("a".repeat(64));

function environmentProfile(overrides) {
  return Object.assign({
    schema_version: 1,
    profile_id: "env-20260812-0001",
    engine_version: ENGINE_VERSION,
    created_at: "2026-08-12T01:00:00.000Z",
    kind: "environment",
    session_id: SESSION_ID,
    lifetime: "media_stream",
    input_device_fingerprint: FINGERPRINT,
    sample_rate_family: "hz_48000",
    input_settings: {
      sample_rate: 48000,
      channel_count: 1,
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false
    },
    features: {
      broadband_noise_db_p25: -67.2,
      valid_silence_ms: 3420,
      impulse_count: 0
    },
    environment_adjustments: {
      noise_floor_db: -67.2,
      onset_snr_delta_db: 2.0,
      onset_flux_multiplier: 1.08,
      noise_band_weight: [0.9, 1.2, 0.9]
    },
    expires_on: ["track_ended", "page_unload", "devicechange", "input_settings_change"]
  }, overrides || {});
}

function timbreProfile(overrides) {
  return Object.assign({
    schema_version: 1,
    profile_id: "profile-20260812-0001",
    engine_version: ENGINE_VERSION,
    created_at: "2026-08-12T01:30:00.000Z",
    kind: "instrument_timbre",
    instrument: "electronic_piano",
    timbre: "piano_1",
    input_compatibility: {
      input_device_fingerprint: FINGERPRINT,
      sample_rate_family: "hz_48000",
      channel_count: 1,
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false
    },
    features: {
      harmonic_log_ratio_median: [0, -0.7, -1.2, -1.8, -2.1, -2.5, -2.9, -3.2],
      odd_even_ratio_median: 0.83
    },
    timbre_adjustments: {
      harmonic_tolerance_scale: 1.08,
      partial_weight_multipliers: [1.0, 1.08, 0.96, 1.04, 1.0, 0.94, 0.92, 0.9],
      minimum_observation_delta_ms: 12,
      vibrato_tracking_cents: 0
    },
    validation_evidence: {
      calibration_take_ids: ["take-1", "take-2"],
      holdout_take_ids: ["take-9", "take-10"],
      baseline_report_id: "report-before",
      candidate_report_id: "report-after"
    }
  }, overrides || {});
}

function errorsOf(result) {
  return result.errors.join(" | ");
}

// ---------------------------------------------------------------------------
// sample rate family
// ---------------------------------------------------------------------------

test("sample rate families are exact and never rounded to a neighbour", () => {
  const { sampleRateFamily } = OnkanPitchCalibration;
  assert.strictEqual(sampleRateFamily(44100), "hz_44100");
  assert.strictEqual(sampleRateFamily(48000), "hz_48000");
  assert.strictEqual(sampleRateFamily(88200), "hz_88200");
  assert.strictEqual(sampleRateFamily(96000), "hz_96000");
  // 44101 を 44100 へ丸めると、倍音位置が bin 単位でずれたまま一致したことになる。
  assert.strictEqual(sampleRateFamily(44101), "hz_other_44101");
  for (const bad of [0, -48000, 48000.5, NaN, Infinity, null, undefined, "48000"]) {
    assert.strictEqual(sampleRateFamily(bad), null, `${bad} should be rejected`);
  }
});

// ---------------------------------------------------------------------------
// fingerprint
// ---------------------------------------------------------------------------

test("the fingerprint payload is deterministic and salted", () => {
  const settings = {
    sample_rate: 48000,
    channel_count: 1,
    device_id: "device-abc",
    echo_cancellation: false,
    noise_suppression: false,
    auto_gain_control: false
  };
  const salt = "f".repeat(32);
  const first = OnkanPitchCalibration.buildFingerprintPayload(salt, settings);
  // キー順が挿入順に依存しないこと。順番が変わると同じ端末が別 profile になる。
  const shuffled = {
    auto_gain_control: false,
    noise_suppression: false,
    device_id: "device-abc",
    echo_cancellation: false,
    channel_count: 1,
    sample_rate: 48000
  };
  assert.strictEqual(first, OnkanPitchCalibration.buildFingerprintPayload(salt, shuffled));
  // salt が違えば別 origin で同じ端末を追跡できない。
  assert.notStrictEqual(first, OnkanPitchCalibration.buildFingerprintPayload("0".repeat(32), settings));

  const hash = crypto.createHash("sha256").update(first).digest("hex");
  const formatted = OnkanPitchCalibration.formatFingerprint(hash);
  assert.match(formatted, /^sha256:[0-9a-f]{64}$/);
  assert.ok(OnkanPitchCalibration.isValidFingerprint(formatted));
});

test("a profile never carries the raw device id, the label or the salt", () => {
  for (const field of ["device_id", "deviceId", "label", "salt"]) {
    const profile = environmentProfile();
    profile.input_settings[field] = "leaked";
    const result = OnkanPitchCalibration.validateEnvironmentProfile(profile);
    assert.strictEqual(result.valid, false, `${field} should be rejected`);
    assert.match(errorsOf(result), new RegExp(field));
  }
});

test("an empty device id produces an ephemeral fingerprint tied to one session", () => {
  const value = OnkanPitchCalibration.ephemeralFingerprint(SESSION_ID);
  assert.strictEqual(value, `ephemeral:${SESSION_ID}`);
  assert.ok(OnkanPitchCalibration.isValidFingerprint(value));
});

// ---------------------------------------------------------------------------
// 禁止フィールド
// ---------------------------------------------------------------------------

test("every field that could move frequency, MIDI or the accepted range is rejected", () => {
  for (const field of OnkanPitchCalibration.FORBIDDEN_FIELDS) {
    const profile = timbreProfile();
    profile.timbre_adjustments[field] = 1;
    const result = OnkanPitchCalibration.validateTimbreProfile(profile);
    assert.strictEqual(result.valid, false, `${field} should be rejected`);
    assert.match(errorsOf(result), new RegExp(field));
  }
});

test("a forbidden field is rejected however deeply it is nested", () => {
  const profile = timbreProfile();
  profile.features.extra = { nested: [{ octave_shift: -1 }] };
  const result = OnkanPitchCalibration.validateTimbreProfile(profile);
  assert.strictEqual(result.valid, false);
  assert.match(errorsOf(result), /octave_shift/);
});

test("activation cannot be claimed by the imported JSON itself", () => {
  for (const field of ["accepted", "active"]) {
    const profile = timbreProfile();
    profile[field] = true;
    const result = OnkanPitchCalibration.validateTimbreProfile(profile);
    assert.strictEqual(result.valid, false, `${field} should be rejected`);
    assert.match(errorsOf(result), /self-declared/);
  }
});

// ---------------------------------------------------------------------------
// 数値の健全性
// ---------------------------------------------------------------------------

test("NaN, Infinity and out-of-range adjustments are rejected", () => {
  const cases = [
    ["harmonic_tolerance_scale", NaN],
    ["harmonic_tolerance_scale", Infinity],
    ["harmonic_tolerance_scale", 2.0],
    ["harmonic_tolerance_scale", 0.5],
    ["minimum_observation_delta_ms", -500],
    ["minimum_observation_delta_ms", 500],
    ["vibrato_tracking_cents", -1],
    ["vibrato_tracking_cents", 400]
  ];
  for (const [field, value] of cases) {
    const profile = timbreProfile();
    profile.timbre_adjustments[field] = value;
    const result = OnkanPitchCalibration.validateTimbreProfile(profile);
    assert.strictEqual(result.valid, false, `${field}=${value} should be rejected`);
  }
});

test("a partial weight vector of the wrong length or with a bad entry is rejected", () => {
  const short = timbreProfile();
  short.timbre_adjustments.partial_weight_multipliers = [1, 1, 1];
  assert.strictEqual(OnkanPitchCalibration.validateTimbreProfile(short).valid, false);

  const bad = timbreProfile();
  bad.timbre_adjustments.partial_weight_multipliers = [1, 1, 1, 1, 1, 1, 1, 9];
  assert.strictEqual(OnkanPitchCalibration.validateTimbreProfile(bad).valid, false);
});

test("negative durations and impossible silence lengths are rejected", () => {
  const profile = environmentProfile();
  profile.features.valid_silence_ms = -1;
  assert.strictEqual(OnkanPitchCalibration.validateEnvironmentProfile(profile).valid, false);
});

// ---------------------------------------------------------------------------
// environment / timbre の責務分離
// ---------------------------------------------------------------------------

test("a valid environment profile and a valid timbre profile both pass", () => {
  const env = OnkanPitchCalibration.validateEnvironmentProfile(environmentProfile());
  assert.strictEqual(env.valid, true, errorsOf(env));

  const timbre = OnkanPitchCalibration.validateTimbreProfile(timbreProfile(), {
    engineVersion: ENGINE_VERSION
  });
  assert.strictEqual(timbre.valid, true, errorsOf(timbre));
  assert.strictEqual(timbre.active, true);
});

test("a timbre profile cannot own an absolute noise or onset threshold", () => {
  for (const field of ["noise_floor_db", "onset_snr_delta_db", "onset_flux_multiplier", "noise_band_weight"]) {
    const profile = timbreProfile();
    profile.timbre_adjustments[field] = field === "noise_band_weight" ? [1, 1, 1] : 1;
    const result = OnkanPitchCalibration.validateTimbreProfile(profile);
    assert.strictEqual(result.valid, false, `${field} should belong to the environment profile`);
    assert.match(errorsOf(result), /environment profile/);
  }
});

test("an environment profile can never be imported or persisted", () => {
  const imported = OnkanPitchCalibration.validateEnvironmentProfile(environmentProfile(), { imported: true });
  assert.strictEqual(imported.valid, false);
  assert.match(errorsOf(imported), /imported/);

  const persisted = OnkanPitchCalibration.validateEnvironmentProfile(environmentProfile(), { persisted: true });
  assert.strictEqual(persisted.valid, false);
  assert.match(errorsOf(persisted), /persisted/);
});

test("a timbre profile is not allowed to bind itself to one session", () => {
  const profile = timbreProfile({ session_id: SESSION_ID });
  const result = OnkanPitchCalibration.validateTimbreProfile(profile);
  assert.strictEqual(result.valid, false);
  assert.match(errorsOf(result), /session/);
});

// ---------------------------------------------------------------------------
// take の分離と失効
// ---------------------------------------------------------------------------

test("a holdout take that was also used for calibration invalidates the profile", () => {
  const profile = timbreProfile();
  profile.validation_evidence.holdout_take_ids = ["take-2", "take-9"];
  const result = OnkanPitchCalibration.validateTimbreProfile(profile);
  assert.strictEqual(result.valid, false);
  assert.match(errorsOf(result), /overlap/);
});

test("an engine version mismatch makes the profile inactive without corrupting it", () => {
  const result = OnkanPitchCalibration.validateTimbreProfile(timbreProfile(), {
    engineVersion: "some-other-engine"
  });
  assert.strictEqual(result.valid, true, errorsOf(result));
  assert.strictEqual(result.active, false);
  assert.strictEqual(result.inactiveReason, "engine_version_mismatch");
});

test("the environment profile expires when the stream it was measured on changes", () => {
  const profile = environmentProfile();
  const live = {
    session_id: SESSION_ID,
    input_device_fingerprint: FINGERPRINT,
    input_settings: {
      sample_rate: 48000,
      channel_count: 1,
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false
    },
    track_ended: false
  };
  assert.deepStrictEqual(
    OnkanPitchCalibration.environmentMatchesStream(profile, live),
    { usable: true, reason: null }
  );

  const cases = [
    ["session_changed", (l) => { l.session_id = "session-other"; }],
    ["device_changed", (l) => { l.input_device_fingerprint = OnkanPitchCalibration.formatFingerprint("b".repeat(64)); }],
    ["sample_rate_changed", (l) => { l.input_settings.sample_rate = 44100; }],
    ["input_settings_changed", (l) => { l.input_settings.auto_gain_control = true; }],
    ["track_ended", (l) => { l.track_ended = true; }]
  ];
  for (const [reason, mutate] of cases) {
    const copy = JSON.parse(JSON.stringify(live));
    mutate(copy);
    const result = OnkanPitchCalibration.environmentMatchesStream(profile, copy);
    assert.strictEqual(result.usable, false, `${reason} should invalidate the profile`);
    assert.strictEqual(result.reason, reason);
  }
});

// ---------------------------------------------------------------------------
// 適用
// ---------------------------------------------------------------------------

test("applying profiles never changes frequency, MIDI or the accepted range", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const { options } = OnkanPitchCalibration.toEngineOptions(
    defaults, environmentProfile(), timbreProfile()
  );
  for (const key of ["minMidi", "maxMidi", "octaveShift", "minFrequencyHz", "maxFrequencyHz",
    "octaveMarginStart", "octaveMarginSustain", "pitchDecisionDeadlineMs"]) {
    assert.ok(!(key in options), `calibration must not touch ${key}`);
  }
});

test("an empty calibration is a no-op, so the generic detector is the fallback", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const result = OnkanPitchCalibration.toEngineOptions(defaults, null, null);
  assert.deepStrictEqual(result.options, {});
  assert.deepStrictEqual(result.applied, []);
  assert.deepStrictEqual(result.pending, []);
});

test("environment adjustments land on the gate parameters the engine actually exposes", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const result = OnkanPitchCalibration.toEngineOptions(defaults, environmentProfile(), null);

  assert.ok(result.applied.includes("noise_floor_db"));
  assert.ok(result.applied.includes("onset_snr_delta_db"));
  assert.ok(result.applied.includes("onset_flux_multiplier"));

  // -67.2 dBFS = 10^(-67.2/20)
  assert.ok(Math.abs(result.options.noiseFloorInitial - Math.pow(10, -67.2 / 20)) < 1e-12);
  // +2 dB on top of the generic start factor.
  const genericDb = 20 * Math.log10(defaults.noiseFactorStart);
  assert.ok(Math.abs(20 * Math.log10(result.options.noiseFactorStart) - (genericDb + 2)) < 1e-9);
  assert.ok(Math.abs(result.options.attackFluxDb - defaults.attackFluxDb * 1.08) < 1e-12);
});

test("the final onset SNR stays inside the absolute clamp even at the range edges", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const profile = environmentProfile();
  profile.environment_adjustments.onset_snr_delta_db = -3;
  const low = OnkanPitchCalibration.toEngineOptions(defaults, profile, null);
  const lowDb = 20 * Math.log10(low.options.noiseFactorStart);
  assert.ok(lowDb >= 6 - 1e-9, `final onset SNR ${lowDb} dB fell below the 6 dB floor`);
  assert.ok(low.clamped.includes("onset_snr_delta_db"),
    "clamping the final value must be reported, not silent");
});

test("a timbre delta is bounded by the final observation window, not just by the delta range", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const profile = timbreProfile();
  profile.timbre_adjustments.minimum_observation_delta_ms = 60;
  const result = OnkanPitchCalibration.toEngineOptions(defaults, null, profile);
  assert.ok(result.options.retriggerMinMs >= 60 && result.options.retriggerMinMs <= 180);
  assert.strictEqual(result.options.retriggerMinMs, defaults.retriggerMinMs + 60);
});

test("adjustments the engine cannot honour yet are reported, not silently dropped", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const result = OnkanPitchCalibration.toEngineOptions(
    defaults, environmentProfile(), timbreProfile()
  );
  // 倍音重み・帯域ウェイト・vibrato 幅はまだ反映していない。
  // ここで黙って捨てると、profile が効いていないのに効いているつもりの評価が回る。
  assert.deepStrictEqual(result.pending.sort(), [
    "noise_band_weight",
    "partial_weight_multipliers",
    "vibrato_tracking_cents"
  ]);
  // harmonic_tolerance_scale はエンジンへ届く。届かないと quick flow が何も変えられない。
  assert.ok(result.applied.includes("harmonic_tolerance_scale"));
  assert.strictEqual(result.options.harmonicToleranceScale, 1.08);
});

test("the harmonic tolerance scale is a no-op at its default", () => {
  // 既定 1.0 は従来と完全に同じ挙動でなければならない。
  // ここが崩れると、profile を当てていない全ユーザーの検出が静かに変わる。
  const defaults = OnkanPitchEngine.getDefaults();
  assert.strictEqual(defaults.harmonicToleranceScale, 1.0);

  const { renderCase: render, TIMBRES: timbres } = require("./fixtures/pitch/octave-cases.js");
  const piano = timbres.find((entry) => entry.id === "acoustic_piano");
  const detect = (extra) => {
    const events = [];
    const processor = OnkanPitchEngine.createProcessor(Object.assign({
      sampleRate: 48000, twoStage: true, emitObservations: false, calibrationMs: 0,
      onEvent: (event) => events.push(event)
    }, extra));
    processor.pushSamples(render(piano, "G4", 48000), 0);
    processor.flush();
    const terminal = events.find((event) => event.type === "pitch");
    return terminal && terminal.status === "resolved" ? terminal.rawMidi : null;
  };
  assert.strictEqual(detect({}), 67);
  assert.strictEqual(detect({ harmonicToleranceScale: 1.0 }), 67);
});

test("the tolerance scale widens the search window without moving the partials", () => {
  // 探索幅だけを変える。倍音の位置そのものを動かすと、周波数→MIDI 変換を変えたのと同じになる。
  const profile = OnkanPitchEngine.__test.makeSpectrumProfile(
    (() => {
      const bins = new Float32Array(2048).fill(-100);
      // 440Hz の第2倍音を理論位置から 40 cent 上へずらして置く。
      const binHz = 24000 / 2048;
      bins[Math.round(440 / binHz)] = -30;
      bins[Math.round(880 * Math.pow(2, 40 / 1200) / binHz)] = -34;
      return bins;
    })(),
    24000 / 2048,
    "db"
  );
  const narrow = OnkanPitchEngine.__test.spectralEvidence(profile, 440, 1.0);
  const wide = OnkanPitchEngine.__test.spectralEvidence(profile, 440, 1.25);
  assert.ok(wide.harmonic >= narrow.harmonic,
    "a wider window may only find more partial energy, never less");
});

test("every option a profile produces is a real engine option", () => {
  const defaults = OnkanPitchEngine.getDefaults();
  const { options } = OnkanPitchCalibration.toEngineOptions(
    defaults, environmentProfile(), timbreProfile()
  );
  for (const key of Object.keys(options)) {
    assert.ok(key in defaults, `${key} is not an engine option, so updateOptions would drop it`);
  }
});

test("a calibrated engine still names the same note as the generic engine", () => {
  // 適用しても音名が動かないことを、schema ではなく実際の検出で確かめる。
  const { renderCase, TIMBRES } = require("./fixtures/pitch/octave-cases.js");
  const timbre = TIMBRES.find((entry) => entry.id === "acoustic_piano");
  assert.ok(timbre, "the acoustic_piano timbre must exist");
  const defaults = OnkanPitchEngine.getDefaults();
  const { options } = OnkanPitchCalibration.toEngineOptions(
    defaults, environmentProfile(), timbreProfile()
  );
  const expected = { C4: 60, G4: 67, E5: 76 };

  for (const note of ["C4", "G4", "E5"]) {
    const pcm = renderCase(timbre, note, 48000);
    const run = (extra) => {
      const events = [];
      const processor = OnkanPitchEngine.createProcessor(Object.assign({
        sampleRate: 48000,
        twoStage: true,
        emitObservations: false,
        calibrationMs: 0,
        onEvent: (event) => events.push(event)
      }, extra));
      processor.pushSamples(pcm, 0);
      processor.flush();
      const terminal = events.find((event) => event.type === "pitch");
      return terminal && terminal.status === "resolved" ? terminal.rawMidi : null;
    };
    const generic = run({});
    // 両方 null で「一致」してしまう空振りを防ぐ。generic が実際に当てていることを先に固定する。
    assert.strictEqual(generic, expected[note], `the generic engine must identify ${note} for this test to mean anything`);
    assert.strictEqual(run(options), generic, `${note} changed identity under calibration`);
  }
});

// ===========================================================================
// 実装順 2: DOM 非依存の特徴集計
// ===========================================================================

const { renderCase, TIMBRES } = require("./fixtures/pitch/octave-cases.js");
const { renderScene } = require("./fixtures/pitch/noise-cases.js");

const PIANO = TIMBRES.find((entry) => entry.id === "acoustic_piano");
const RATE = 48000;
const NOTE_MIDI = { C4: 60, E4: 64, G4: 67, C5: 72 };

function environmentOf(sceneId, ms) {
  const scene = renderScene(sceneId, RATE);
  const pcm = scene.pcm.slice(0, (RATE / 1000) * ms);
  const measured = OnkanPitchCalibration.analyseEnvironment({
    pcm, sampleRate: RATE, engine: OnkanPitchEngine
  });
  return {
    features: measured.features,
    adjustments: OnkanPitchCalibration.deriveEnvironmentAdjustments(measured.features, { durationMs: ms })
  };
}

test("feature extraction refuses to run without an engine", () => {
  // Node では engine がグローバルに載らない。暗黙に空の profile を作らせない。
  assert.throws(
    () => OnkanPitchCalibration.analyseTake({ pcm: new Float32Array(4096), sampleRate: RATE, expectedMidi: 60 }),
    /OnkanPitchEngine is required/
  );
});

test("environment features separate a steady room from a talking one", () => {
  const fan = environmentOf("fan_steady", 8000);
  const speech = environmentOf("speech_nearby", 8000);
  const silence = environmentOf("silence", 8000);
  const spread = (f) => f.broadband_noise_db_p90 - f.broadband_noise_db_p25;

  assert.ok(spread(speech.features) > 10, `speech spread ${spread(speech.features)} should be large`);
  assert.ok(spread(fan.features) < 5, "a steady fan must not look non-stationary");
  assert.ok(silence.features.broadband_noise_db_p25 < fan.features.broadband_noise_db_p25 - 20,
    "silence must measure a much lower floor than a running fan");
});

test("the flux multiplier is driven by impulses, not by the normalised flux figure", () => {
  // stationary_flux_p95 は総パワーで正規化した値なので、無音のほうが扇風機より大きく出る。
  // これで倍率を決めると、静かな環境ほど flux 閾値を締める逆向きの調整になる。
  const silence = environmentOf("silence", 8000);
  const knocks = environmentOf("impulse_knocks", 8000);

  assert.ok(silence.features.stationary_flux_p95 > knocks.features.stationary_flux_p95 * 0.8,
    "this guard only means something while silence still reports a comparable normalised flux");
  assert.ok(knocks.features.impulse_count > silence.features.impulse_count,
    "the knocking room must record more impulses than silence");
  assert.ok(knocks.adjustments.onset_flux_multiplier > silence.adjustments.onset_flux_multiplier,
    "the impulsive room must tighten the flux gate more than silence, not less");
  assert.strictEqual(silence.adjustments.onset_flux_multiplier, 1.0);
});

test("derived environment adjustments always stay inside the schema ranges", () => {
  const ranges = OnkanPitchCalibration.ENVIRONMENT_RANGES;
  for (const scene of ["silence", "fan_steady", "room_tone_hum", "impulse_knocks", "speech_nearby"]) {
    const { adjustments } = environmentOf(scene, 8000);
    assert.ok(adjustments.noise_floor_db >= ranges.noise_floor_db.min &&
      adjustments.noise_floor_db <= ranges.noise_floor_db.max, `${scene} noise_floor_db`);
    assert.ok(adjustments.onset_snr_delta_db >= ranges.onset_snr_delta_db.min &&
      adjustments.onset_snr_delta_db <= ranges.onset_snr_delta_db.max, `${scene} onset_snr_delta_db`);
    assert.ok(adjustments.onset_flux_multiplier >= ranges.onset_flux_multiplier.min &&
      adjustments.onset_flux_multiplier <= ranges.onset_flux_multiplier.max, `${scene} onset_flux_multiplier`);
    for (const weight of adjustments.noise_band_weight) {
      assert.ok(weight >= ranges.noise_band_weight.min && weight <= ranges.noise_band_weight.max,
        `${scene} noise_band_weight ${weight}`);
    }
    // 測った結果がそのまま schema を通ること。通らないと profile を作れない。
    const profile = environmentProfile();
    profile.environment_adjustments = adjustments;
    const result = OnkanPitchCalibration.validateEnvironmentProfile(profile);
    assert.strictEqual(result.valid, true, `${scene}: ${errorsOf(result)}`);
  }
});

test("a clean take passes every quality gate", () => {
  const take = OnkanPitchCalibration.analyseTake({
    pcm: renderCase(PIANO, "C4", RATE), sampleRate: RATE, expectedMidi: 60, engine: OnkanPitchEngine
  });
  assert.strictEqual(take.ok, true, take.reasons.join(", "));
  assert.ok(take.features.snr_db > 20);
  assert.ok(take.features.stable_ms > 200);
  assert.strictEqual(take.features.harmonic_log_ratio[0], 0, "the fundamental is the reference partial");
});

test("the expected note is a measurement reference, never a correction target", () => {
  // 期待音へ測定値を寄せる実装なら、どの expectedMidi でも 0 cent になってしまう。
  const pcm = renderCase(PIANO, "C4", RATE);
  const at = (midi) => OnkanPitchCalibration.analyseTake({
    pcm, sampleRate: RATE, expectedMidi: midi, engine: OnkanPitchEngine
  });
  assert.ok(Math.abs(at(60).features.stable_cents_median) < 5);
  assert.ok(Math.abs(at(61).features.stable_cents_median + 100) < 5,
    "a C4 measured against C#4 must read about -100 cents, not 0");
});

test("a take played on the wrong key is rejected instead of being learned", () => {
  const take = OnkanPitchCalibration.analyseTake({
    pcm: renderCase(PIANO, "C4", RATE), sampleRate: RATE, expectedMidi: 61, engine: OnkanPitchEngine
  });
  assert.strictEqual(take.ok, false);
  assert.ok(take.reasons.includes("wrong_note_for_expected_fundamental"), take.reasons.join(", "));
});

test("clipped, silent and overlapping takes are rejected with their own reason", () => {
  const loud = renderCase(PIANO, "C4", RATE);
  const clipped = new Float32Array(loud.length);
  for (let i = 0; i < loud.length; i += 1) clipped[i] = Math.max(-1, Math.min(1, loud[i] * 12));
  const clippedTake = OnkanPitchCalibration.analyseTake({
    pcm: clipped, sampleRate: RATE, expectedMidi: 60, engine: OnkanPitchEngine
  });
  assert.strictEqual(clippedTake.ok, false);
  assert.ok(clippedTake.reasons.includes("clipped"), clippedTake.reasons.join(", "));

  const silent = OnkanPitchCalibration.analyseTake({
    pcm: new Float32Array(RATE), sampleRate: RATE, expectedMidi: 60, engine: OnkanPitchEngine
  });
  assert.strictEqual(silent.ok, false);
  assert.ok(silent.reasons.includes("no_attack"), silent.reasons.join(", "));

  // 8分連打シーンの先頭部分。1 take に複数の打鍵が入っている。
  const repeated = renderScene("repeat_eighth", RATE).pcm.slice(0, (RATE / 1000) * 2100);
  const overlapping = OnkanPitchCalibration.analyseTake({
    pcm: repeated, sampleRate: RATE, expectedMidi: 69, engine: OnkanPitchEngine
  });
  assert.ok(overlapping.reasons.includes("overlapping_notes"), overlapping.reasons.join(", "));
});

test("summarising takes ignores the ones that failed their quality gates", () => {
  const good = OnkanPitchCalibration.analyseTake({
    pcm: renderCase(PIANO, "C4", RATE), sampleRate: RATE, expectedMidi: 60, engine: OnkanPitchEngine
  });
  const bad = { ok: false, reasons: ["clipped"], features: { harmonic_log_ratio: [9, 9, 9, 9, 9, 9, 9, 9] } };
  const summary = OnkanPitchCalibration.summariseTakes([good, bad, good]);
  assert.strictEqual(summary.take_count, 2, "only the passing takes may reach the profile");
  assert.strictEqual(summary.features.harmonic_log_ratio_median[0], 0);
});

test("derived timbre adjustments stay in range and produce a valid profile", () => {
  const takes = Object.keys(NOTE_MIDI).map((note) => OnkanPitchCalibration.analyseTake({
    pcm: renderCase(PIANO, note, RATE), sampleRate: RATE, expectedMidi: NOTE_MIDI[note], engine: OnkanPitchEngine
  }));
  const summary = OnkanPitchCalibration.summariseTakes(takes);
  assert.ok(summary && summary.take_count === 4, "all four synthetic takes should pass");

  const adjustments = OnkanPitchCalibration.deriveTimbreAdjustments(summary);
  const ranges = OnkanPitchCalibration.TIMBRE_RANGES;
  assert.ok(adjustments.harmonic_tolerance_scale >= ranges.harmonic_tolerance_scale.min &&
    adjustments.harmonic_tolerance_scale <= ranges.harmonic_tolerance_scale.max);
  assert.strictEqual(adjustments.partial_weight_multipliers.length, 8);

  const profile = timbreProfile();
  profile.timbre_adjustments = adjustments;
  const result = OnkanPitchCalibration.validateTimbreProfile(profile);
  assert.strictEqual(result.valid, true, errorsOf(result));
});

// ===========================================================================
// 実装順 3: offline 比較
// ===========================================================================

test("only the timbre profile differs between baseline and candidate", () => {
  const takes = ["C4", "E4", "G4"].map((note, index) => ({
    take_id: `holdout-${index}`,
    pcm: renderCase(PIANO, note, RATE),
    sampleRate: RATE,
    expectedMidi: NOTE_MIDI[note]
  }));
  const comparison = OnkanPitchCalibration.comparePairedTakes({
    takes,
    environmentProfile: environmentProfile(),
    timbreProfile: null,
    engine: OnkanPitchEngine
  });
  // timbre を入れていないので baseline と candidate は同じ結果でなければならない。
  assert.deepStrictEqual(
    comparison.paired.map((row) => row.baseline.outcome),
    comparison.paired.map((row) => row.candidate.outcome)
  );
  assert.strictEqual(comparison.baseline.exact, 3, "the generic engine must identify these takes");
});

// ===========================================================================
// 実装順 6: holdout 採用判定
// ===========================================================================

function fakeComparison(rows) {
  const paired = rows.map((row, index) => ({
    take_id: row.take_id || `t-${index}`,
    expected_midi: row.midi,
    baseline: { outcome: row.baseline, accepted: row.baseline !== "no_output", latencyMs: 100 },
    candidate: { outcome: row.candidate, accepted: row.candidate !== "no_output", latencyMs: row.latency || 100 }
  }));
  const summarise = (side) => {
    const summary = {
      total: paired.length, exact: 0, octave: 0, other: 0, noOutput: 0,
      accepted: 0, clippingAccepted: 0, latencies: [], worstByNote: {}
    };
    for (const pair of paired) {
      const result = pair[side];
      if (result.outcome === "exact") summary.exact += 1;
      else if (result.outcome === "octave") summary.octave += 1;
      else if (result.outcome === "other") summary.other += 1;
      else summary.noOutput += 1;
      if (result.accepted) summary.accepted += 1;
      summary.latencies.push(result.latencyMs);
      const key = String(pair.expected_midi);
      if (!summary.worstByNote[key]) summary.worstByNote[key] = { total: 0, exact: 0 };
      summary.worstByNote[key].total += 1;
      if (result.outcome === "exact") summary.worstByNote[key].exact += 1;
    }
    summary.latencyP95 = Math.max(...summary.latencies);
    summary.exactRecall = summary.exact / summary.total;
    summary.acceptedAccuracy = summary.accepted ? summary.exact / summary.accepted : 0;
    summary.coverage = summary.accepted / summary.total;
    return summary;
  };
  return { paired, baseline: summarise("baseline"), candidate: summarise("candidate") };
}

function cleanRows(count) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push({ midi: 60 + (i % 17), baseline: "exact", candidate: "exact" });
  }
  return rows;
}

test("a quick profile needs eight clean safety takes and stays session-scoped", () => {
  const tooFew = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(cleanRows(4)), mode: "quick"
  });
  assert.strictEqual(tooFew.decision, "rejected");
  assert.ok(tooFew.reasons.includes("quick_needs_8_safety_takes"));

  const clean = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(cleanRows(8)), mode: "quick"
  });
  assert.strictEqual(clean.decision, "session_provisional", clean.reasons.join(", "));
  assert.strictEqual(clean.persistent, false, "a quick profile must never become persistently active");
});

test("a candidate that turns a correct take into an error is rejected", () => {
  const rows = cleanRows(8);
  rows[3] = { take_id: "bad", midi: 63, baseline: "exact", candidate: "octave" };
  const result = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(rows), mode: "quick"
  });
  assert.strictEqual(result.decision, "rejected");
  assert.ok(result.reasons.includes("regressed_take_bad"), result.reasons.join(", "));
  assert.ok(result.reasons.includes("octave_error_increased"));
});

test("persistent activation needs 51 holdout takes with at least three per note", () => {
  const short = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(cleanRows(20)), mode: "persistent"
  });
  assert.strictEqual(short.decision, "rejected");
  assert.ok(short.reasons.includes("persistent_needs_51_holdout_takes"));

  const rows = [];
  for (let note = 0; note < 17; note += 1) {
    for (let take = 0; take < 3; take += 1) {
      rows.push({ midi: 60 + note, baseline: "exact", candidate: "exact" });
    }
  }
  const full = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(rows), mode: "persistent"
  });
  assert.strictEqual(full.decision, "persistent_active", full.reasons.join(", "));
  assert.strictEqual(full.persistent, true);
});

test("a holdout take that was also a calibration take blocks persistent activation", () => {
  const rows = [];
  for (let note = 0; note < 17; note += 1) {
    for (let take = 0; take < 3; take += 1) {
      rows.push({ take_id: `h-${note}-${take}`, midi: 60 + note, baseline: "exact", candidate: "exact" });
    }
  }
  const result = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(rows),
    mode: "persistent",
    calibrationTakeIds: ["h-5-1"],
    holdoutTakeIds: rows.map((row) => row.take_id)
  });
  assert.strictEqual(result.decision, "rejected");
  assert.ok(result.reasons.includes("holdout_overlaps_calibration"));
});

test("coverage bought by lowering accepted accuracy is rejected", () => {
  const rows = cleanRows(8);
  // candidate は no_output を 1 件拾って coverage を上げるが、拾った先が誤りである。
  rows[0] = { midi: 60, baseline: "no_output", candidate: "other" };
  const result = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(rows), mode: "quick"
  });
  assert.strictEqual(result.decision, "rejected");
  assert.ok(result.reasons.includes("coverage_gained_by_lowering_accepted_accuracy") ||
    result.reasons.includes("other_error_increased"), result.reasons.join(", "));
});

test("a candidate slower than the 180 ms p95 budget is rejected", () => {
  const rows = cleanRows(8);
  rows[2] = { midi: 62, baseline: "exact", candidate: "exact", latency: 240 };
  const result = OnkanPitchCalibration.evaluateAdoption({
    comparison: fakeComparison(rows), mode: "quick"
  });
  assert.strictEqual(result.decision, "rejected");
  assert.ok(result.reasons.includes("p95_latency_above_180ms"));
});

// ===========================================================================
// 実装順 7: 保存、選択、削除、version 失効
// ===========================================================================

const ADOPTED = { decision: "persistent_active", persistent: true, reasons: [] };

function newStore(overrides) {
  return OnkanPitchCalibration.createProfileStore(Object.assign({
    adapter: OnkanPitchCalibration.createMemoryAdapter(),
    keyValue: OnkanPitchCalibration.createMemoryKeyValue(),
    engineVersion: ENGINE_VERSION
  }, overrides || {}));
}

function liveContext(overrides) {
  return Object.assign({
    input_device_fingerprint: FINGERPRINT,
    input_settings: {
      sample_rate: 48000,
      channel_count: 1,
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false
    },
    instrument: "electronic_piano",
    timbre: "piano_1"
  }, overrides || {});
}

/** 保存 → 採用 → 選択、まで進めた store を作る。 */
async function activatedStore(profile) {
  const store = newStore();
  const target = profile || timbreProfile();
  await store.save(target);
  await store.activate(target.profile_id, ADOPTED);
  return { store, profile: target };
}

test("the persistent key is built only from the five identifying fields", () => {
  const profile = timbreProfile();
  const key = OnkanPitchCalibration.profileKey(profile);
  assert.strictEqual(key, `v1|${FINGERPRINT}|electronic_piano|piano_1|hz_48000`);

  // 音色だけ変えれば別キーになる。近い profile で代用させないため。
  const other = timbreProfile({ timbre: "strings_1" });
  assert.notStrictEqual(OnkanPitchCalibration.profileKey(other), key);

  // environment profile には永続キーが無い。
  assert.throws(() => OnkanPitchCalibration.profileKey(environmentProfile()), /persistent key/);
});

test("an environment profile is refused by the persistent store", async () => {
  const store = newStore();
  await assert.rejects(() => store.save(environmentProfile()), /never persisted/);
});

test("an invalid profile is never written to the store", async () => {
  const store = newStore();
  const broken = timbreProfile();
  broken.timbre_adjustments.octave_shift = -1;
  await assert.rejects(() => store.save(broken), /invalid profile/);
  assert.deepStrictEqual(await store.list(), []);
});

test("a saved profile round-trips without gaining an activation flag", async () => {
  const store = newStore();
  const profile = timbreProfile();
  await store.save(profile);

  const rows = await store.list();
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].profile, profile, "the stored JSON must survive unchanged");
  assert.strictEqual(rows[0].activated, false, "saving is not activating");
  assert.strictEqual(store.activeProfileId(), null);
});

test("only a persistent_active adoption can activate a profile", async () => {
  const store = newStore();
  const profile = timbreProfile();
  await store.save(profile);

  await assert.rejects(() => store.activate(profile.profile_id, {
    decision: "session_provisional", persistent: false, reasons: []
  }), /only a persistent_active adoption/);
  await assert.rejects(() => store.activate(profile.profile_id, {
    decision: "rejected", persistent: false, reasons: ["octave_error_increased"]
  }), /only a persistent_active adoption/);
  await assert.rejects(() => store.activate(profile.profile_id, null), /adoption decision is required/);

  assert.strictEqual(store.activeProfileId(), null, "a rejected profile must not become active");
});

test("only the profile id is written to the key-value store, never the profile", async () => {
  const keyValue = OnkanPitchCalibration.createMemoryKeyValue();
  const store = newStore({ keyValue });
  const profile = timbreProfile();
  await store.save(profile);
  await store.activate(profile.profile_id, ADOPTED);

  const stored = keyValue.getItem(store.ACTIVE_ID_KEY);
  assert.strictEqual(stored, profile.profile_id);
  assert.ok(!stored.includes("{"), "the key-value store must not hold the profile body");
});

test("an activated profile is selected when the input still matches", async () => {
  const { store, profile } = await activatedStore();
  const result = await store.select(liveContext());
  assert.strictEqual(result.status, "active", result.reason);
  assert.strictEqual(result.profile.profile_id, profile.profile_id);
});

test("every documented change falls back to generic instead of another profile", async () => {
  const cases = [
    ["device_changed", { input_device_fingerprint: OnkanPitchCalibration.formatFingerprint("b".repeat(64)) }],
    ["sample_rate_changed", { input_settings: { sample_rate: 44100, channel_count: 1, echo_cancellation: false, noise_suppression: false, auto_gain_control: false } }],
    ["input_settings_changed", { input_settings: { sample_rate: 48000, channel_count: 1, echo_cancellation: false, noise_suppression: false, auto_gain_control: true } }],
    ["instrument_changed", { instrument: "acoustic_piano" }],
    ["timbre_changed", { timbre: "strings_1" }]
  ];
  for (const [reason, overrides] of cases) {
    const { store } = await activatedStore();
    const result = await store.select(liveContext(overrides));
    assert.strictEqual(result.status, "generic", `${reason} should fall back to generic`);
    assert.strictEqual(result.profile, null, "no substitute profile may be returned");
    assert.strictEqual(result.reason, reason);
  }
});

test("an engine or schema version change deactivates the profile", async () => {
  const { store } = await activatedStore();
  // 同じ保存内容でも、エンジンが変われば選ばれない。
  const moved = newStore({ engineVersion: "another-engine" });
  const profile = timbreProfile();
  await moved.save(profile);
  await moved.activate(profile.profile_id, ADOPTED);
  assert.strictEqual((await moved.select(liveContext())).reason, "engine_version_changed");

  // schema_version は validator が 1 以外を弾くので、
  // 「古い schema で保存された profile が後から読まれた」状況を adapter へ直接書いて作る。
  // list() が返したオブジェクトを書き換える方法は、参照を共有しないIndexedDBでは成立しない。
  const adapter = OnkanPitchCalibration.createMemoryAdapter();
  const legacy = newStore({ adapter });
  const stale = timbreProfile();
  await legacy.save(stale);
  await legacy.activate(stale.profile_id, ADOPTED);
  const key = OnkanPitchCalibration.profileKey(stale);
  const persisted = JSON.parse(JSON.stringify(await adapter.get(key)));
  persisted.schema_version = 2;
  await adapter.put(key, persisted);
  assert.strictEqual((await legacy.select(liveContext())).reason, "schema_version_changed");

  assert.strictEqual((await store.select(liveContext())).status, "active", "the untouched store still works");
});

test("runtime diagnostics far outside the profile distribution fall back to generic", async () => {
  const { store, profile } = await activatedStore();
  const median = profile.features.harmonic_log_ratio_median;

  const near = await store.select(liveContext({ observed: { harmonic_log_ratio: median.slice() } }));
  assert.strictEqual(near.status, "active", near.reason);

  const far = median.map((value) => value + 5);
  const drifted = await store.select(liveContext({ observed: { harmonic_log_ratio: far } }));
  assert.strictEqual(drifted.status, "generic");
  assert.strictEqual(drifted.reason, "diagnostics_drift");
});

test("drift is measured in units of the profile's own spread, not a fixed dB window", () => {
  const tight = { features: { harmonic_log_ratio_median: [0, -1], harmonic_log_ratio_mad: [0.1, 0.1] } };
  const loose = { features: { harmonic_log_ratio_median: [0, -1], harmonic_log_ratio_mad: [1.0, 1.0] } };
  const observed = { harmonic_log_ratio: [0, -2] };

  // 同じ 1.0 のずれでも、ばらつきの小さい音色では異常、大きい音色では正常。
  assert.strictEqual(OnkanPitchCalibration.detectProfileDrift(tight, observed).drifted, true);
  assert.strictEqual(OnkanPitchCalibration.detectProfileDrift(loose, observed).drifted, false);
});

test("deleting a profile returns the detector to generic", async () => {
  const { store, profile } = await activatedStore();
  assert.strictEqual((await store.select(liveContext())).status, "active");

  await store.remove(profile.profile_id);
  assert.deepStrictEqual(await store.list(), []);
  assert.strictEqual(store.activeProfileId(), null);

  const result = await store.select(liveContext());
  assert.strictEqual(result.status, "generic");
  assert.strictEqual(result.reason, "no_active_profile");
});

test("a full reset clears both the profiles and the active id", async () => {
  const { store } = await activatedStore();
  await store.save(timbreProfile({ profile_id: "profile-second", timbre: "strings_1" }));
  assert.strictEqual((await store.list()).length, 2);

  await store.clearAll();
  assert.deepStrictEqual(await store.list(), []);
  assert.strictEqual(store.activeProfileId(), null);
  assert.strictEqual((await store.select(liveContext())).status, "generic");
});

test("deactivating keeps the profile but stops applying it", async () => {
  const { store, profile } = await activatedStore();
  await store.deactivate(profile.profile_id);

  const rows = await store.list();
  assert.strictEqual(rows.length, 1, "the profile itself is kept so it can be re-run");
  assert.strictEqual(rows[0].activated, false);
  assert.strictEqual((await store.select(liveContext())).status, "generic");
});

/**
 * 最小の偽 IndexedDB。値は structuredClone で複製するので、
 * メモリ adapter と違って参照を共有しない。実物と同じ性質を持たせている。
 */
function createFakeIndexedDB() {
  const databases = {};
  return {
    open(name, version) {
      const request = { onupgradeneeded: null, onsuccess: null, onerror: null, result: null };
      setTimeout(() => {
        if (!databases[name]) databases[name] = { stores: {}, version: 0 };
        const raw = databases[name];
        request.result = {
          objectStoreNames: { contains: (storeName) => storeName in raw.stores },
          createObjectStore: (storeName) => { raw.stores[storeName] = new Map(); return {}; },
          close() {},
          transaction(storeName, mode) {
            const transaction = { oncomplete: null, onerror: null, error: null };
            const operations = [];
            transaction.objectStore = () => {
              const map = raw.stores[storeName];
              const defer = (fn) => { const req = {}; operations.push(() => fn(req, map)); return req; };
              return {
                get: (key) => defer((req, m) => { req.result = m.has(key) ? structuredClone(m.get(key)) : undefined; }),
                put: (value, key) => defer((req, m) => { m.set(key, structuredClone(value)); }),
                delete: (key) => defer((req, m) => { m.delete(key); }),
                getAllKeys: () => defer((req, m) => { req.result = [...m.keys()]; }),
                clear: () => defer((req, m) => { m.clear(); })
              };
            };
            setTimeout(() => {
              operations.forEach((operation) => operation());
              if (transaction.oncomplete) transaction.oncomplete();
            }, 0);
            return transaction;
          }
        };
        if (raw.version < version) {
          raw.version = version;
          if (request.onupgradeneeded) request.onupgradeneeded();
        }
        if (request.onsuccess) request.onsuccess();
      }, 0);
      return request;
    }
  };
}

test("the IndexedDB adapter satisfies the same store contract", async () => {
  // ブラウザでしか動かない経路なので、配線だけでも実行して確かめる。
  const adapter = OnkanPitchCalibration.createIndexedDbAdapter({
    indexedDB: createFakeIndexedDB(),
    dbName: "onkan-calibration-test",
    storeName: "profiles"
  });
  const store = newStore({ adapter });
  const profile = timbreProfile();

  await store.save(profile);
  const rows = await store.list();
  assert.strictEqual(rows.length, 1);
  assert.deepStrictEqual(rows[0].profile, profile, "the profile must survive a structured-clone round trip");

  await store.activate(profile.profile_id, ADOPTED);
  assert.strictEqual((await store.select(liveContext())).status, "active");

  await store.remove(profile.profile_id);
  assert.deepStrictEqual(await store.list(), []);
  assert.strictEqual((await store.select(liveContext())).status, "generic");
});

test("two timbres of the same instrument are stored side by side", async () => {
  const store = newStore();
  const piano = timbreProfile();
  const strings = timbreProfile({ profile_id: "profile-strings", timbre: "strings_1" });
  await store.save(piano);
  await store.save(strings);
  await store.activate(strings.profile_id, ADOPTED);

  assert.strictEqual((await store.list()).length, 2);
  const chosen = await store.select(liveContext({ timbre: "strings_1" }));
  assert.strictEqual(chosen.profile.profile_id, "profile-strings");
  // piano の音色を選んでいるあいだは strings profile を当てない。
  assert.strictEqual((await store.select(liveContext({ timbre: "piano_1" }))).status, "generic");
});

// ===========================================================================
// 実装順 4: environment calibration の進行
// ===========================================================================

function runEnvironment(sceneId, seconds) {
  const scene = renderScene(sceneId, RATE);
  const run = OnkanPitchCalibration.createEnvironmentCalibrationRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  run.pushSamples(scene.pcm.subarray(0, RATE * (seconds || 5)));
  return { run, evaluation: run.evaluate() };
}

test("the environment run follows the three-then-two second script", () => {
  const run = OnkanPitchCalibration.createEnvironmentCalibrationRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  // 750ms で終わらせない。仕様 4.2。
  assert.strictEqual(run.totalMs, 5000);
  assert.deepStrictEqual(run.phases.map((phase) => [phase.id, phase.ms]), [["quiet", 3000], ["room", 2000]]);

  assert.strictEqual(run.getState().phase.id, "quiet");
  run.pushSamples(new Float32Array(RATE * 1));
  let state = run.getState();
  assert.strictEqual(state.phase.id, "quiet");
  assert.strictEqual(Math.round(state.phase.remainingInPhaseMs), 2000);
  assert.strictEqual(state.complete, false);

  run.pushSamples(new Float32Array(RATE * 3));
  assert.strictEqual(run.getState().phase.id, "room", "after three seconds the room-tone phase starts");

  run.pushSamples(new Float32Array(RATE * 1));
  assert.strictEqual(run.getState().complete, true);
});

test("an incomplete recording asks for a retry instead of producing a profile", () => {
  const { evaluation } = runEnvironment("silence", 2);
  assert.strictEqual(evaluation.ok, false);
  assert.strictEqual(evaluation.reason, "recording_incomplete");
  assert.strictEqual(evaluation.features, null);
});

test("a quiet room passes and reports what the user needs to see", () => {
  const { evaluation } = runEnvironment("silence");
  assert.strictEqual(evaluation.ok, true, evaluation.reason);
  // 仕様 4.2 の表示項目: noise floor / 帯域別 noise / false attack 候補。
  assert.ok(evaluation.adjustments.noise_floor_db < -10);
  assert.strictEqual(evaluation.adjustments.noise_band_weight.length, 3);
  assert.strictEqual(evaluation.features.false_attack_candidates, 0);
  assert.ok(evaluation.features.valid_silence_ms >= 3000,
    "at least three seconds of the five must be valid silence");
});

test("a running fan is a normal room, not a voice", () => {
  // 周期性で会話を判定すると、扇風機のハム (periodicity_p95 = 0.88) を弾いてしまう。
  // 判定はレベルの暴れ幅で行う。ここが崩れると、普通の部屋で永久に再試行になる。
  for (const scene of ["fan_steady", "room_tone_hum"]) {
    const { evaluation } = runEnvironment(scene);
    assert.strictEqual(evaluation.ok, true, `${scene}: ${evaluation.reason}`);
    assert.ok(evaluation.quiet_spread_db < 8, `${scene} spread ${evaluation.quiet_spread_db}`);
  }
});

test("a knock or a conversation during the quiet phase triggers an automatic retry", () => {
  const knocks = runEnvironment("impulse_knocks").evaluation;
  assert.strictEqual(knocks.ok, false);
  assert.strictEqual(knocks.retry, true);
  assert.strictEqual(knocks.reason, "impulse_during_quiet");

  const speech = runEnvironment("speech_nearby").evaluation;
  assert.strictEqual(speech.ok, false);
  assert.strictEqual(speech.retry, true);
  assert.strictEqual(speech.reason, "voice_or_movement_during_quiet");
  // 会話は false attack 候補としても見えていること。数字を出せないと原因を説明できない。
  assert.ok(speech.features.false_attack_candidates > 0);
});

test("a contaminated run still finishes with usable adjustments so the user can decide", () => {
  // 家庭では誰かが一言喋るだけで再試行になり、いつまでも終わらなかった。
  // 判定は落としたままにするが、計測は完走させて採否を利用者へ渡す。
  for (const scene of ["impulse_knocks", "speech_nearby"]) {
    const evaluation = runEnvironment(scene).evaluation;
    assert.strictEqual(evaluation.ok, false, scene);
    assert.strictEqual(evaluation.recoverable, true, `${scene} must stay usable`);
    assert.ok(evaluation.adjustments, `${scene} must still carry adjustments`);
    assert.strictEqual(evaluation.adjustments.noise_band_weight.length, 3, scene);
  }

  // 採用しても profile にはならない。永続化の経路は合格した run だけに閉じたままにする。
  const { run, evaluation } = runEnvironment("speech_nearby");
  assert.throws(() => run.buildProfile(evaluation, {
    session_id: SESSION_ID, input_device_fingerprint: FINGERPRINT
  }), /failed run/);
});

test("a failed run cannot be turned into a profile", () => {
  const { run, evaluation } = runEnvironment("speech_nearby");
  assert.strictEqual(evaluation.ok, false);
  assert.throws(() => run.buildProfile(evaluation, {
    session_id: SESSION_ID, input_device_fingerprint: FINGERPRINT
  }), /failed run/);
});

test("a passing run builds a profile that the validator accepts", () => {
  const { run, evaluation } = runEnvironment("fan_steady");
  const profile = run.buildProfile(evaluation, {
    session_id: SESSION_ID,
    input_device_fingerprint: FINGERPRINT,
    engine_version: ENGINE_VERSION,
    created_at: "2026-08-14T00:00:00.000Z",
    input_settings: {
      sample_rate: RATE,
      channel_count: 1,
      echo_cancellation: false,
      noise_suppression: false,
      auto_gain_control: false
    }
  });
  const result = OnkanPitchCalibration.validateEnvironmentProfile(profile);
  assert.strictEqual(result.valid, true, errorsOf(result));
  assert.strictEqual(profile.lifetime, "media_stream");

  // 作った直後でも永続化はできない。live MediaStream にしか属さないため。
  const store = newStore();
  return assert.rejects(() => store.save(profile), /never persisted/);
});

// ===========================================================================
// 実装順 5: quick instrument flow
// ===========================================================================

function quickContext(overrides) {
  return Object.assign({
    session_id: SESSION_ID,
    engine_version: ENGINE_VERSION,
    created_at: "2026-08-14T00:00:00.000Z",
    instrument: "electronic_piano",
    timbre: "piano_1",
    input_device_fingerprint: FINGERPRINT,
    input_settings: {
      sample_rate: RATE, channel_count: 1,
      echo_cancellation: false, noise_suppression: false, auto_gain_control: false
    }
  }, overrides || {});
}

function playQuickRun(timbre) {
  const run = OnkanPitchCalibration.createQuickInstrumentRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  const rejected = [];
  while (!run.getState().complete) {
    const step = run.getState().step;
    const result = run.pushTake(renderCase(timbre || PIANO, step.note, RATE));
    if (!result.ok) {
      rejected.push(step.note + ":" + result.reasons.join("/"));
      break;
    }
  }
  return { run, rejected };
}

test("the quick flow asks for the eight notes twice, one pass at a time", () => {
  const run = OnkanPitchCalibration.createQuickInstrumentRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  assert.deepStrictEqual(run.notes, [60, 62, 64, 65, 67, 69, 71, 72]);
  assert.strictEqual(run.steps.length, 16);
  assert.deepStrictEqual(
    run.steps.slice(0, 8).map((step) => step.note),
    ["C4", "D4", "E4", "F4", "G4", "A4", "B4", "C5"]
  );
  // 同じ音を 2 回続けて弾かせない。2 回目が 1 回目の減衰を拾って overlapping で落ちる。
  assert.strictEqual(run.steps[0].role, "feature");
  assert.strictEqual(run.steps[8].role, "safety");
  assert.strictEqual(run.steps[8].note, "C4");
});

test("a take that fails its quality gate does not advance the flow", () => {
  const run = OnkanPitchCalibration.createQuickInstrumentRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  const before = run.getState().index;
  const silent = run.pushTake(new Float32Array(RATE));
  assert.strictEqual(silent.ok, false);
  assert.strictEqual(silent.advanced, false);
  assert.strictEqual(run.getState().index, before, "a rejected take must not consume the step");

  // 正しい音を弾けば進む。
  const good = run.pushTake(renderCase(PIANO, run.getState().step.note, RATE));
  assert.strictEqual(good.ok, true);
  assert.strictEqual(run.getState().index, before + 1);
});

test("finishing early is refused instead of producing a thin profile", () => {
  const run = OnkanPitchCalibration.createQuickInstrumentRun({
    sampleRate: RATE, engine: OnkanPitchEngine
  });
  run.pushTake(renderCase(PIANO, "C4", RATE));
  const result = run.finish(quickContext());
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "run_incomplete");
  assert.strictEqual(result.profile, null);
});

test("a completed quick run produces a valid profile with disjoint take roles", () => {
  const { run, rejected } = playQuickRun();
  assert.deepStrictEqual(rejected, [], "the synthetic piano should pass every take");

  const result = run.finish(quickContext());
  assert.strictEqual(result.ok, true, result.reason);

  const validation = OnkanPitchCalibration.validateTimbreProfile(result.profile, {
    engineVersion: ENGINE_VERSION
  });
  assert.strictEqual(validation.valid, true, errorsOf(validation));

  // 学習に使った take で学習結果を検証しない。兼用すると必ず良く見える。
  const evidence = result.profile.validation_evidence;
  assert.strictEqual(evidence.calibration_take_ids.length, 8);
  assert.strictEqual(evidence.holdout_take_ids.length, 8);
  for (const id of evidence.holdout_take_ids) {
    assert.ok(!evidence.calibration_take_ids.includes(id), `${id} was used for both roles`);
  }
});

test("a quick profile is session-provisional and can never become persistent", async () => {
  const { run } = playQuickRun();
  const result = run.finish(quickContext());
  assert.strictEqual(result.adoption.decision, "session_provisional");
  assert.strictEqual(result.adoption.persistent, false);
  assert.strictEqual(result.persistent, false);

  // 保存庫も受け付けない。8 件では 99% 台の精度を推定できない。
  const store = newStore();
  await store.save(result.profile);
  await assert.rejects(
    () => store.activate(result.profile.profile_id, result.adoption),
    /only a persistent_active adoption/
  );
  assert.strictEqual(store.activeProfileId(), null);
});

test("the quick profile reaches the engine through both timbre adjustments", () => {
  const { run } = playQuickRun();
  const result = run.finish(quickContext());
  assert.ok(result.appliedOptions.applied.includes("harmonic_tolerance_scale"));
  assert.ok(result.appliedOptions.applied.includes("minimum_observation_delta_ms"));
  for (const key of Object.keys(result.appliedOptions.options)) {
    assert.ok(key in OnkanPitchEngine.getDefaults(), `${key} is not an engine option`);
  }
});

test("a built environment profile drives the engine gates it owns", () => {
  const { run, evaluation } = runEnvironment("fan_steady");
  const profile = run.buildProfile(evaluation, {
    session_id: SESSION_ID,
    input_device_fingerprint: FINGERPRINT,
    engine_version: ENGINE_VERSION,
    input_settings: {
      sample_rate: RATE, channel_count: 1,
      echo_cancellation: false, noise_suppression: false, auto_gain_control: false
    }
  });
  const applied = OnkanPitchCalibration.toEngineOptions(
    OnkanPitchEngine.getDefaults(), profile, null
  );
  assert.ok(applied.applied.includes("noise_floor_db"));
  assert.ok(applied.applied.includes("onset_snr_delta_db"));
  for (const key of Object.keys(applied.options)) {
    assert.ok(key in OnkanPitchEngine.getDefaults(), `${key} is not an engine option`);
  }
});

// ===========================================================================
// 実装順 8: full calibration と音色切替
// ===========================================================================

// 17音 x 2周 + holdout 51件は重いので、一度だけ作って共有する。
const FULL_PCM = {};
for (const midi of OnkanPitchCalibration.fullNotes()) {
  FULL_PCM[midi] = renderCase(PIANO, OnkanPitchEngine.midiToName(midi), RATE);
}

function playFullRun(overrides) {
  const run = OnkanPitchCalibration.createFullInstrumentRun(Object.assign({
    sampleRate: RATE, engine: OnkanPitchEngine
  }, overrides || {}));
  while (!run.getState().complete) {
    const step = run.getState().step;
    const result = run.pushTake(FULL_PCM[step.midi]);
    if (!result.ok) throw new Error(`${step.note} rejected: ${result.reasons.join("/")}`);
  }
  return run;
}

function fullContext(overrides) {
  return Object.assign(quickContext(), { profile_id: "profile-full-1" }, overrides || {});
}

const FULL_RUN = playFullRun();
const FULL_RESULT = FULL_RUN.finish(fullContext());

function newCollector(profile) {
  return OnkanPitchCalibration.createHoldoutCollector({
    sampleRate: RATE,
    engine: OnkanPitchEngine,
    timbreProfile: profile || FULL_RESULT.profile,
    environmentProfile: null
  });
}

function fillHoldout(collector, reps) {
  for (let rep = 0; rep < (reps === undefined ? 3 : reps); rep += 1) {
    for (const midi of OnkanPitchCalibration.fullNotes()) {
      collector.add({ take_id: `h-${rep}-${midi}`, pcm: FULL_PCM[midi], sampleRate: RATE, expectedMidi: midi });
    }
  }
  return collector;
}

// 51件の holdout 判定は重いので、共有できるものは一度だけ作る。
const READY_COLLECTOR = fillHoldout(newCollector());
const READY_ADOPTION = READY_COLLECTOR.evaluate();
const READY_PROFILE = READY_COLLECTOR.attachEvidence(FULL_RESULT.profile);

test("the full flow records all seventeen semitones twice", () => {
  const run = OnkanPitchCalibration.createFullInstrumentRun({ sampleRate: RATE, engine: OnkanPitchEngine });
  assert.strictEqual(run.notes.length, 17);
  assert.strictEqual(run.steps.length, 34);
  assert.strictEqual(run.steps[0].note, "C4");
  assert.strictEqual(run.steps[16].note, "E5");
  // quick と同じ理由で pass ごとに回す。同じ音を続けて弾かせない。
  assert.strictEqual(run.steps[17].note, "C4");
  assert.strictEqual(run.steps[17].pass, 2);
});

test("an interrupted full run resumes on the same note without keeping any audio", () => {
  const run = OnkanPitchCalibration.createFullInstrumentRun({ sampleRate: RATE, engine: OnkanPitchEngine });
  for (let i = 0; i < 5; i += 1) run.pushTake(FULL_PCM[run.getState().step.midi]);
  const expectedNote = run.getState().step.note;
  const snapshot = run.toSnapshot();

  assert.strictEqual(JSON.stringify(snapshot).includes("pcm"), false, "a snapshot must not carry audio");
  assert.strictEqual(snapshot.takes.length, 5);

  const resumed = OnkanPitchCalibration.createFullInstrumentRun({ sampleRate: RATE, engine: OnkanPitchEngine });
  resumed.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.strictEqual(resumed.getState().step.note, expectedNote);
  assert.strictEqual(resumed.getState().index, 5);
});

test("a snapshot from a different sample rate or dynamics is refused", () => {
  const run = OnkanPitchCalibration.createFullInstrumentRun({ sampleRate: RATE, engine: OnkanPitchEngine });
  run.pushTake(FULL_PCM[60]);
  const snapshot = run.toSnapshot();

  const otherRate = OnkanPitchCalibration.createFullInstrumentRun({ sampleRate: 44100, engine: OnkanPitchEngine });
  assert.throws(() => otherRate.restore(snapshot), /sample_rate_family mismatch/);

  const otherDynamics = OnkanPitchCalibration.createFullInstrumentRun({
    sampleRate: RATE, engine: OnkanPitchEngine, dynamics: "ff"
  });
  assert.throws(() => otherDynamics.restore(snapshot), /dynamics mismatch/);
});

test("a finished full run is a candidate, never persistently active on its own", () => {
  assert.strictEqual(FULL_RESULT.ok, true, FULL_RESULT.reason);
  assert.strictEqual(FULL_RESULT.persistent, false);
  assert.strictEqual(FULL_RESULT.needsHoldout, true);
  assert.strictEqual(FULL_RESULT.profile.validation_evidence.calibration_take_ids.length, 34);
  assert.strictEqual(FULL_RESULT.profile.validation_evidence.holdout_take_ids.length, 0);

  const validation = OnkanPitchCalibration.validateTimbreProfile(FULL_RESULT.profile, {
    engineVersion: ENGINE_VERSION
  });
  assert.strictEqual(validation.valid, true, errorsOf(validation));
});

test("a calibration take can never be reused as a holdout take", () => {
  const collector = newCollector();
  const reused = FULL_RESULT.profile.validation_evidence.calibration_take_ids[0];
  const result = collector.add({ take_id: reused, pcm: FULL_PCM[60], sampleRate: RATE, expectedMidi: 60 });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, "take_used_for_calibration");
  assert.strictEqual(collector.getCoverage().total, 0);

  collector.add({ take_id: "h-1", pcm: FULL_PCM[60], sampleRate: RATE, expectedMidi: 60 });
  const duplicate = collector.add({ take_id: "h-1", pcm: FULL_PCM[60], sampleRate: RATE, expectedMidi: 60 });
  assert.strictEqual(duplicate.reason, "duplicate_take_id");
  assert.strictEqual(collector.getCoverage().total, 1);
});

test("persistent activation waits for 51 takes with three per note", () => {
  const thin = fillHoldout(newCollector(), 2);
  const coverage = thin.getCoverage();
  assert.strictEqual(coverage.total, 34);
  assert.strictEqual(coverage.minPerNote, 2);
  assert.strictEqual(coverage.ready, false);
  assert.strictEqual(coverage.missing.length, 17);

  const adoption = thin.evaluate();
  assert.deepStrictEqual(adoption.reasons, ["holdout_not_ready"]);
  assert.strictEqual(adoption.persistent, false);
});

test("a complete holdout adopts the profile and the store accepts it", async () => {
  const coverage = READY_COLLECTOR.getCoverage();
  assert.strictEqual(coverage.total, 51);
  assert.strictEqual(coverage.ready, true);
  assert.strictEqual(READY_ADOPTION.decision, "persistent_active", READY_ADOPTION.reasons.join(", "));
  assert.strictEqual(READY_ADOPTION.persistent, true);

  // 採用が決まって初めて holdout の証拠を profile へ書き戻す。
  assert.strictEqual(READY_PROFILE.validation_evidence.holdout_take_ids.length, 51);
  const validation = OnkanPitchCalibration.validateTimbreProfile(READY_PROFILE, { engineVersion: ENGINE_VERSION });
  assert.strictEqual(validation.valid, true, errorsOf(validation));

  const store = newStore();
  await store.save(READY_PROFILE);
  await store.activate(READY_PROFILE.profile_id, READY_ADOPTION);
  assert.strictEqual(store.activeProfileId(), READY_PROFILE.profile_id);
  assert.strictEqual((await store.select(liveContext())).status, "active");
});

test("holdout progress survives a session without carrying any audio", () => {
  const snapshot = READY_COLLECTOR.toSnapshot();
  assert.strictEqual(JSON.stringify(snapshot).includes("pcm"), false, "a snapshot must not carry audio");

  const resumed = newCollector();
  resumed.restore(JSON.parse(JSON.stringify(snapshot)));
  assert.strictEqual(resumed.getCoverage().total, 51);
  assert.strictEqual(resumed.evaluate().decision, "persistent_active");
});

test("holdout collected for one profile cannot be spent on another", () => {
  const otherProfile = JSON.parse(JSON.stringify(FULL_RESULT.profile));
  otherProfile.profile_id = "profile-full-2";
  otherProfile.timbre = "strings_1";
  const other = newCollector(otherProfile);
  assert.throws(() => other.restore(READY_COLLECTOR.toSnapshot()), /another profile/);
});

test("switching timbre produces a different profile and never reuses the old one", async () => {
  const strings = JSON.parse(JSON.stringify(READY_PROFILE));
  strings.profile_id = "profile-full-strings";
  strings.timbre = "strings_1";

  assert.notStrictEqual(
    OnkanPitchCalibration.profileKey(READY_PROFILE),
    OnkanPitchCalibration.profileKey(strings)
  );

  const store = newStore();
  await store.save(READY_PROFILE);
  await store.save(strings);
  await store.activate(READY_PROFILE.profile_id, READY_ADOPTION);

  // piano を有効にしたまま音色を strings へ切り替えても、piano profile を当てない。
  const switched = await store.select(liveContext({ timbre: "strings_1" }));
  assert.strictEqual(switched.status, "generic");
  assert.strictEqual(switched.reason, "timbre_changed");
});

test("changing the device audio settings asks for recalibration instead of applying the profile", async () => {
  const store = newStore();
  await store.save(READY_PROFILE);
  await store.activate(READY_PROFILE.profile_id, READY_ADOPTION);
  assert.strictEqual((await store.select(liveContext())).status, "active");

  // getSettings() が変わった状況。自動で別 profile へ逃げず、generic へ戻して理由を返す。
  const changed = await store.select(liveContext({
    input_settings: {
      sample_rate: RATE, channel_count: 1,
      echo_cancellation: false, noise_suppression: true, auto_gain_control: false
    }
  }));
  assert.strictEqual(changed.status, "generic");
  assert.strictEqual(changed.reason, "input_settings_changed");
});

test("the same PCM and environment can be compared with the timbre profile off and on", () => {
  // 仕様 13 章の統合条件。timbre だけを独立変数にできることを直接確かめる。
  const takes = OnkanPitchCalibration.fullNotes().slice(0, 6).map((midi) => ({
    take_id: `ab-${midi}`, pcm: FULL_PCM[midi], sampleRate: RATE, expectedMidi: midi
  }));
  const off = OnkanPitchCalibration.comparePairedTakes({
    takes, environmentProfile: environmentProfile(), timbreProfile: null, engine: OnkanPitchEngine
  });
  const on = OnkanPitchCalibration.comparePairedTakes({
    takes, environmentProfile: environmentProfile(), timbreProfile: FULL_RESULT.profile, engine: OnkanPitchEngine
  });
  // profile を外したときの candidate は baseline と一致しなければならない。
  assert.deepStrictEqual(
    off.paired.map((row) => row.candidate.outcome),
    off.paired.map((row) => row.baseline.outcome)
  );
  // timbre を入れ替えても baseline は動かない。動くなら独立変数になっていない。
  assert.deepStrictEqual(
    on.paired.map((row) => row.baseline.outcome),
    off.paired.map((row) => row.baseline.outcome)
  );
});
