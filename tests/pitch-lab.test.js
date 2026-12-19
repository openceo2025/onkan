const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const vm = require("node:vm");

const core = require("../pitch-lab/core.js");
const { createLabDocument } = require("./helpers/lab-dom.js");
const {
  SAMPLE_RATE,
  noteToFrequency,
  makeTone,
  makeHarmonicSpectrum,
  makeSpectrum,
  makeSilence
} = require("./helpers/tone.js");

const ROOT = path.join(__dirname, "..");
const SWEEP = core.SWEEP_LENGTH; // 17
const EXPECTED_SWEEP_MIDIS = Array.from({ length: SWEEP }, (_, i) => core.TARGET_MIN_MIDI + i);

// 検出器へ渡してよい情報だけを持つ、期待音を含まないイベント。
function detectionEvent(rawNote, overrides = {}) {
  const rawMidi = core.noteToMidi(rawNote);
  return {
    type: "noteon",
    raw_note: rawNote,
    raw_midi: rawMidi,
    effective_note: rawNote,
    effective_midi: rawMidi,
    display_note: rawNote,
    raw_in_target_range: rawMidi >= core.TARGET_MIN_MIDI && rawMidi <= core.TARGET_MAX_MIDI,
    effective_in_target_range: rawMidi >= core.TARGET_MIN_MIDI && rawMidi <= core.TARGET_MAX_MIDI,
    frequency_hz: 440,
    confidence: 0.9,
    candidate_margin: 0.1,
    octave_margin: 0.05,
    rms: 0.03,
    noise_floor: 0.002,
    start_gate: 0.006,
    clipping: false,
    answerable: true,
    timestamp_ms: 1000,
    ...overrides
  };
}

// 期待音を渡さずに 1 trial を演奏したことにする。
function playTrial(session, rawNote, atMs) {
  session.beginTake(atMs);
  session.observeEvent(detectionEvent(rawNote, { timestamp_ms: atMs + 120 }));
  session.next();
}

test("every sweep slice covers MIDI 60-76 ascending without gaps or duplicates", () => {
  for (const mode of ["quick_sweep", "full_sweep"]) {
    const trials = core.buildSequence({ mode });
    assert.equal(trials.length % SWEEP, 0, `${mode} must divide into 17-note sweeps`);

    for (let start = 0; start < trials.length; start += SWEEP) {
      const slice = trials.slice(start, start + SWEEP);
      const midis = slice.map((trial) => trial.expected_midi);
      assert.deepEqual(
        midis,
        EXPECTED_SWEEP_MIDIS,
        `${mode} sweep starting at ${start} must ascend C4..E5 exactly once`
      );
      assert.equal(new Set(midis).size, SWEEP);
    }
    assert.equal(trials[0].expected_note, "C4");
    assert.equal(trials[trials.length - 1].expected_note, "E5");
  }
});

test("quick sweep fixes 51 trials and full sweep fixes 170 trials", () => {
  assert.equal(core.buildSequence({ mode: "quick_sweep" }).length, 51);
  assert.equal(core.buildSequence({ mode: "full_sweep" }).length, 170);
});

test("buildSequence is deterministic and never depends on a seed or the clock", () => {
  const first = core.buildSequence({ mode: "quick_sweep" });
  const second = core.buildSequence({ mode: "quick_sweep" });
  assert.deepEqual(first, second);
});

test("diagnostic retries add takes without changing the primary trial count", () => {
  const session = core.createSession({ mode: "quick_sweep", startedAt: "2026-08-09T10:30:00.000Z" });
  const sequence = session.getSequence();

  // 3 trial だけ進め、最初の trial には診断 retry を 2 回足す。
  session.beginTake(0);
  session.observeEvent(detectionEvent(sequence[0].expected_note, { timestamp_ms: 100 }));
  session.commitTake();

  for (let i = 0; i < 2; i += 1) {
    session.retry();
    session.observeEvent(detectionEvent("C5", { timestamp_ms: 200 + i }));
    session.commitTake();
  }
  session.next();
  playTrial(session, sequence[1].expected_note, 1000);
  playTrial(session, sequence[2].expected_note, 2000);

  const takes = session.getTakes();
  assert.equal(takes.length, 5, "diagnostic retries must be kept as takes");
  assert.equal(takes.filter((take) => take.is_primary).length, 3);

  // 診断 take は primary の結果を置換しない。
  const trialOne = takes.filter((take) => take.trial_id === sequence[0].trial_id);
  assert.equal(trialOne.length, 3);
  assert.equal(trialOne[0].is_primary, true);
  assert.equal(trialOne[0].result, "exact");
  assert.equal(trialOne[1].is_primary, false);
  assert.equal(trialOne[2].is_primary, false);

  const summary = session.getSummary();
  assert.equal(summary.total_takes, 5);
  assert.equal(summary.primary_scored, 3);
  assert.equal(summary.exact_recall, 1);
  assert.equal(session.getSessionRecord().sequence.primary_trials, 51);
});

test("classifyDetection separates exact, octave, other, ambiguous, clipped, and out-of-range", () => {
  assert.equal(core.classifyDetection("C4", detectionEvent("C4")), "exact");
  assert.equal(core.classifyDetection("C4", detectionEvent("C5")), "octave_error");
  assert.equal(core.classifyDetection("C5", detectionEvent("C4")), "octave_error");
  assert.equal(core.classifyDetection("C4", detectionEvent("D4")), "other_error");
  assert.equal(core.classifyDetection("C4", detectionEvent("C4", { clipping: true })), "clipped");
  assert.equal(
    core.classifyDetection("C4", detectionEvent("C4", { reject_reason: "ambiguous" })),
    "ambiguous"
  );
  assert.equal(core.classifyDetection("C4", detectionEvent("C3")), "out_of_range");
  assert.equal(core.classifyDetection("C4", null), "no_output");
  assert.equal(core.classifyDetection("C4", { invalid_reason: "external_noise" }), "invalid");

  // 音名文字列の一致ではなく MIDI 差で判定する。
  assert.equal(core.classifyDetection("C4", detectionEvent("B4")), "other_error");
});

test("only invalid takes are removed from the KPI denominator", () => {
  const session = core.createSession({ mode: "quick_sweep", startedAt: "2026-08-09T10:30:00.000Z" });
  const sequence = session.getSequence();

  // trial 1: 弾き間違いを invalid にすると同じ trial が再発行される。
  session.beginTake(0);
  session.observeEvent(detectionEvent("F4", { timestamp_ms: 50 }));
  session.markInvalid("wrong_key_pressed");
  assert.equal(session.getCurrentTrial().trial_id, sequence[0].trial_id, "invalid must not consume the trial");
  session.next();
  assert.equal(session.getCurrentTrial().trial_id, sequence[0].trial_id);

  playTrial(session, sequence[0].expected_note, 100);
  assert.equal(session.getCurrentTrial().trial_id, sequence[1].trial_id);

  // trial 2: オクターブ誤り。
  playTrial(session, "C#5", 500);
  // trial 3: 無出力。
  session.beginTake(900);
  session.markNoOutput();
  session.next();

  const summary = session.getSummary();
  assert.equal(summary.total_takes, 4);
  assert.equal(summary.invalid_takes, 1);
  assert.equal(summary.primary_scored, 3, "invalid must not enter the denominator");
  assert.equal(summary.counts.exact, 1);
  assert.equal(summary.counts.octave_error, 1);
  assert.equal(summary.counts.no_output, 1);
  assert.equal(summary.counts.invalid, 0, "invalid is not a scored primary outcome");
  // 集計値は 4 桁へ丸めて出す。
  assert.equal(summary.exact_recall, 0.3333);
  assert.equal(summary.coverage, 0.6667);
  assert.equal(summary.accepted_accuracy, 0.5);
  assert.equal(summary.octave_error_rate, 0.3333);
});

test("a non-zero octave correction makes the session non-comparable", () => {
  const corrected = core.createSession({ mode: "quick_sweep", tuning: { octave: -1 } });
  const record = corrected.getSessionRecord();
  assert.equal(record.tuning.octave, -1);
  assert.equal(record.comparable, false);
  assert.deepEqual(record.non_comparable_reasons, ["octave_correction_non_zero"]);
  assert.equal(core.validateSession(corrected).valid, true);

  const neutral = core.createSession({ mode: "quick_sweep", tuning: { octave: 0 } });
  assert.equal(neutral.getSessionRecord().comparable, true);
  assert.deepEqual(neutral.getSessionRecord().non_comparable_reasons, []);
});

test("reloading the JSONL reproduces the same summary", () => {
  const session = core.createSession({
    mode: "quick_sweep",
    startedAt: "2026-08-09T10:30:00.000Z",
    idSuffix: "7f2a"
  });
  const sequence = session.getSequence();
  playTrial(session, sequence[0].expected_note, 0);
  playTrial(session, "C5", 500);
  session.beginTake(900);
  session.observeFrame({ reject_reason: "clipped", clipping: true, timestamp_ms: 950 });
  session.next();

  const jsonl = session.toJsonl();
  const reloaded = core.fromJsonl(jsonl);

  assert.equal(reloaded.session.session_id, session.getSessionRecord().session_id);
  assert.deepEqual(reloaded.summary, session.getSummary());
  assert.deepEqual(core.summarizeAttempts(reloaded.takes), session.getSummary());
  // 再書き出しでも同じ内容になる。
  assert.equal(core.toJsonl(reloaded), jsonl);
  assert.equal(core.validateSession(reloaded).valid, true);
});

test("CSV export neutralises spreadsheet formula injection", () => {
  const session = core.createSession({
    mode: "quick_sweep",
    startedAt: "2026-08-09T10:30:00.000Z",
    context: { device_label: '=cmd|" /C calc"!A0' }
  });
  const sequence = session.getSequence();
  session.beginTake(0);
  session.observeEvent(detectionEvent(sequence[0].expected_note, { timestamp_ms: 100 }));
  session.markInvalid("other");

  // 危険な文字列は take 側の列にも入りうるので、両方を無害化する。
  const takes = session.getTakes();
  takes[0].reject_reason = "=1+1";
  takes[0].raw_detected_note = "+SUM(A1)";
  takes[0].invalid_reason = "@import";
  const csv = core.toCsv({ session: session.getSessionRecord(), takes });

  const lines = csv.trim().split("\r\n");
  assert.equal(lines[0], core.CSV_COLUMNS.join(","));
  const row = lines[1];
  assert.ok(row.includes(`"'=1+1"`), `formula cell must be prefixed: ${row}`);
  assert.ok(row.includes(`"'+SUM(A1)"`), `formula cell must be prefixed: ${row}`);
  assert.ok(row.includes(`"'@import"`), `formula cell must be prefixed: ${row}`);
  assert.ok(!/,=/.test(row), "no cell may start a bare formula");
  assert.ok(!/,\+/.test(row), "no cell may start a bare formula");
  assert.ok(!/,@/.test(row), "no cell may start a bare formula");

  // 負の数値は数値のままにする（クォートも接頭辞も付けない）。
  const numeric = core.toCsv({
    session: session.getSessionRecord(),
    takes: [{ ...takes[0], reject_reason: null, raw_detected_note: null, invalid_reason: null, octave_margin: -0.5 }]
  });
  assert.ok(numeric.includes(",-0.5,"), "numbers must stay numeric");
});

test("the expected note never reaches the detector or the engine", () => {
  const options = core.buildDetectorOptions({ frameIntervalMs: 100 });
  const serialized = JSON.stringify(options);
  assert.ok(!/expected/i.test(serialized), `detector options leaked an expectation: ${serialized}`);
  assert.ok(!/C4|midi|note/i.test(serialized), `detector options leaked note information: ${serialized}`);
  assert.deepEqual(Object.keys(options), ["diagnostics"]);
  assert.deepEqual(Object.keys(options.diagnostics).sort(), ["enabled", "frameIntervalMs"]);

  // observe* は受け取るだけで、期待音を返さない。
  const session = core.createSession({ mode: "quick_sweep" });
  const draft = session.observeEvent(detectionEvent("C4"));
  assert.ok(!/expected/i.test(JSON.stringify(draft.pitch_event)));

  // lab の画面側も、検出器・エンジン呼び出しへ期待値を渡してはいけない。
  const appSource = fs.readFileSync(path.join(ROOT, "pitch-lab", "app.js"), "utf8");
  const leakyCall = /(?:detector|engine|onkanPitchDetector|OnkanPitchEngine)\s*\.\s*\w+\s*\([^)]*expected/i;
  assert.ok(!leakyCall.test(appSource), "pitch-lab/app.js must not pass expected values into the detector");
  assert.ok(
    !/getUserMedia[\s\S]{0,400}expected/i.test(appSource),
    "the microphone request must not carry the expected note"
  );
});

test("a legacy_pitch_only session records no attack timestamp at all", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const sequence = session.getSequence();
  playTrial(session, sequence[0].expected_note, 0);

  const take = session.getTakes()[0];
  assert.equal(take.attack_time_ms, null);
  assert.equal(take.attack_id, null);
  assert.equal(take.timing_grade, null);
  assert.equal(take.attack_stage, "not_produced_legacy_pitch_only");
  // 出題表示から noteon までの往復は測ってよいが、attack 誤差ではない。
  assert.equal(take.prompt_to_pitch_ms, 120);

  const record = session.getSessionRecord();
  assert.equal(record.capability_mode, "legacy_pitch_only");
  assert.equal(record.timing_kpi_available, false);
  // comparable は音程 KPI の話。timing が測れないことは音程 KPI を無効にしない。
  assert.equal(record.comparable, true);

  // legacy 経路の take に attack 時刻が付いていたら、それは捿造値。
  const fabricated = session.snapshot();
  fabricated.takes[0].attack_time_ms = 123.4;
  const verdict = core.validateSession(fabricated);
  assert.equal(verdict.valid, false);
  assert.match(verdict.errors.join(" "), /cannot carry attack timestamps/);
});

test("a two-stage session links attack and terminal pitch by attack_id", () => {
  const session = core.createSession({
    mode: "quick_sweep",
    capability: { mode: "two_stage_v1", twoStage: true }
  });
  const sequence = session.getSequence();

  session.beginTake(0);
  session.observeAttack({ type: "attack", attack_id: 7, timestamp_ms: 100 });
  session.observeTerminalPitch({
    type: "pitch",
    attack_id: 7,
    status: "resolved",
    attack_timestamp_ms: 100,
    timestamp_ms: 193,
    latency_ms: 93
  });
  session.observeEvent(detectionEvent(sequence[0].expected_note, { timestamp_ms: 193 }));
  const take = session.commitTake();

  assert.equal(take.attack_id, 7);
  assert.equal(take.attack_time_ms, 100);
  assert.equal(take.attack_to_pitch_ms, 93);
  assert.equal(take.terminal_status, "resolved");
  assert.equal(take.attack_stage, "two_stage_v1");
  // 昇順スイープには目標拍が無いので grade は作らない。
  assert.equal(take.timing_grade, null);

  const record = session.getSessionRecord();
  assert.equal(record.capability_mode, "two_stage_v1");
  assert.equal(record.timing_kpi_available, true);
  assert.equal(record.comparable, true);

  const summary = session.getSummary();
  assert.equal(summary.takes_with_attack, 1);
  assert.equal(summary.attack_to_pitch_ms.p50, 93);

  // terminal pitch が自分の attack より前に来る記録は不正。
  const fabricated = session.snapshot();
  fabricated.takes[0].attack_to_pitch_ms = -5;
  const verdict = core.validateSession(fabricated);
  assert.equal(verdict.valid, false);
  assert.match(verdict.errors.join(" "), /cannot precede its own attack/);
});

test("a session cannot claim timing KPI beyond the capability it actually had", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const snapshot = session.snapshot();

  snapshot.session.timing_kpi_available = true;
  const verdict = core.validateSession(snapshot);
  assert.equal(verdict.valid, false);
  assert.match(verdict.errors.join(" "), /timing_kpi_available must match the capability mode/);
});

test("encodeWav wraps raw mono PCM without touching the samples", () => {
  // 回帰用 export は 32bit float。量子化もクリップも入れない。
  // ここが 16bit へ戻ると、収録し直せない録音が不可逆に劣化する。
  const samples = new Float32Array([0, 0.5, -0.5, 1.25, -1.25]);
  const buffer = core.encodeWav(samples, 48000);
  const view = new DataView(buffer);

  assert.equal(buffer.byteLength, 44 + samples.length * 4);
  assert.equal(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3)), "RIFF");
  assert.equal(String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11)), "WAVE");
  assert.equal(view.getUint16(20, true), 3, "IEEE float format");
  assert.equal(view.getUint16(22, true), 1, "mono");
  assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint16(34, true), 32, "32-bit samples");
  for (let i = 0; i < samples.length; i += 1) {
    assert.equal(view.getFloat32(44 + i * 4, true), samples[i], `sample ${i} survives untouched`);
  }
  assert.throws(() => core.encodeWav(samples, 0), /sampleRate/);
});

test("undo only clears the uncommitted draft and never a saved take", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const sequence = session.getSequence();

  session.beginTake(0);
  session.observeEvent(detectionEvent("D4", { timestamp_ms: 40 }));
  assert.equal(session.undo(), true, "an uncommitted draft can be undone");
  assert.equal(session.getDraft(), null);
  assert.equal(session.getTakes().length, 0);

  playTrial(session, sequence[0].expected_note, 100);
  assert.equal(session.undo(), false, "a committed take cannot be undone");
  assert.equal(session.getTakes().length, 1);
  assert.equal(session.getTakes()[0].result, "exact");
});

test("repeated detections on one take are counted as duplicates, not extra trials", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const sequence = session.getSequence();

  session.beginTake(0);
  session.observeEvent(detectionEvent(sequence[0].expected_note, { timestamp_ms: 100 }));
  session.observeEvent(detectionEvent("E4", { timestamp_ms: 140, type: "retrigger" }));
  session.observeEvent(detectionEvent("F4", { timestamp_ms: 180 }));
  session.next();

  const takes = session.getTakes();
  assert.equal(takes.length, 1);
  assert.equal(takes[0].result, "exact", "the first detection decides the take");
  assert.equal(takes[0].duplicate_event_count, 2);
  assert.equal(session.getSummary().duplicate_events, 2);
});

// ---- 画面まで含めた起動テスト ----

// pitch-engine.js / detector.js / core.js / app.js を実際に読み込み、
// AudioContext だけを差し替えて lab の導線を通す。
function bootLab() {
  const { document, elements, scriptSources } = createLabDocument();
  const harness = {
    timeFrame: makeSilence(),
    spectrum: makeSpectrum([]),
    clock: 1000,
    pendingRaf: null,
    rafId: 0,
    downloads: [],
    errors: [],
    permissionRequests: 0
  };

  class FakeNode {
    constructor(context) {
      this.context = context;
      this.frequency = { value: 0 };
      this.Q = { value: 0 };
    }
    connect() {}
    disconnect() {}
  }

  class FakeAnalyser extends FakeNode {
    constructor(context) {
      super(context);
      this._fftSize = 4096;
      this.smoothingTimeConstant = 0;
      this.minDecibels = -100;
      this.maxDecibels = -20;
    }
    set fftSize(value) { this._fftSize = value; }
    get fftSize() { return this._fftSize; }
    get frequencyBinCount() { return this._fftSize / 2; }
    getFloatTimeDomainData(target) { target.set(harness.timeFrame.subarray(0, target.length)); }
    getFloatFrequencyData(target) { target.set(harness.spectrum.subarray(0, target.length)); }
    getByteFrequencyData(target) { target.fill(0); }
  }

  class FakeAudioContext {
    constructor() {
      this.sampleRate = SAMPLE_RATE;
      this.state = "running";
    }
    createBiquadFilter() { return new FakeNode(this); }
    createAnalyser() { return new FakeAnalyser(this); }
    createMediaStreamSource() { return new FakeNode(this); }
    resume() { this.state = "running"; return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  }

  const window = {
    isSecureContext: true,
    location: { hostname: "localhost" },
    AudioContext: FakeAudioContext,
    devicePixelRatio: 3,
    screen: { width: 390, height: 844 },
    performance: { now: () => harness.clock },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
    prompt: () => "wrong_key_pressed",
    addEventListener: () => {},
    URL: { createObjectURL: () => "blob:lab", revokeObjectURL: () => {} }
  };

  const sandbox = {
    window,
    document,
    console: { ...console, error: (...args) => harness.errors.push(args.join(" ")) },
    Promise,
    setTimeout,
    clearTimeout,
    Float32Array,
    Uint8Array,
    Math,
    JSON,
    Date,
    Set,
    Map,
    Number,
    Object,
    Array,
    String,
    Boolean,
    RegExp,
    Error,
    isFinite,
    parseFloat,
    parseInt,
    URL: window.URL,
    Blob: class { constructor(parts) { harness.downloads.push(String(parts[0])); } },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: {
      userAgent: "lab-test",
      mediaDevices: {
        getUserMedia: () => {
          harness.permissionRequests += 1;
          return Promise.resolve({
            getAudioTracks: () => [{ getSettings: () => ({ deviceId: "default" }) }],
            getTracks: () => [{ stop() {} }]
          });
        },
        enumerateDevices: () => Promise.resolve([{ kind: "audioinput", deviceId: "default", label: "Test Mic" }])
      }
    },
    performance: window.performance,
    requestAnimationFrame(callback) {
      harness.pendingRaf = callback;
      harness.rafId += 1;
      return harness.rafId;
    },
    cancelAnimationFrame() { harness.pendingRaf = null; }
  };
  sandbox.globalThis = sandbox;
  // ブラウザでは self === window。core.js の UMD が window へ載る経路を再現する。
  sandbox.self = window;

  const context = vm.createContext(sandbox);
  // index.html が読み込む順序をそのまま再現する。
  // 先頭が / のものは配信ルート基準、それ以外はページ基準で解決する（ブラウザと同じ）。
  const loadOrder = scriptSources.map((src) => (
    src.startsWith("/")
      ? path.resolve(ROOT, `.${src}`)
      : path.resolve(ROOT, "pitch-lab", src)
  ));
  for (const file of loadOrder) {
    vm.runInContext(fs.readFileSync(file, "utf8"), context, { filename: path.basename(file) });
  }

  harness.window = window;
  harness.document = document;
  harness.els = elements;
  harness.loadOrder = loadOrder;
  harness.setInput = (timeFrame, spectrum) => {
    harness.timeFrame = timeFrame;
    harness.spectrum = spectrum;
  };
  // 出題は「テスト開始」を押すまで進まない。主ボタンがその役を兼ねている。
  harness.arm = () => elements.get("lab-next").click();
  harness.drive = (durationMs, fps = 60) => {
    const step = 1000 / fps;
    const end = harness.clock + durationMs;
    while (harness.clock <= end) {
      const callback = harness.pendingRaf;
      if (!callback) break;
      harness.pendingRaf = null;
      callback(harness.clock);
      harness.clock += step;
    }
  };
  return harness;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("the lab page boots, resolves every element it needs, and starts at C4", () => {
  const lab = bootLab();

  // index.html の script 順が壊れていないこと。
  assert.deepEqual(
    lab.loadOrder.map((file) => path.basename(file)),
    ["pitch-engine.js", "pitch-calibration.js", "detector.js", "core.js", "app.js"]
  );
  assert.deepEqual(lab.errors, []);

  assert.equal(lab.els.get("lab-target-note").textContent, "C4");
  assert.equal(lab.els.get("lab-progress").textContent, "1 / 51、1周目");
  assert.equal(lab.els.get("lab-secure-context").textContent, "context: secure");
  assert.equal(lab.els.get("lab-mic-toggle").disabled, false);
  // マイク開始前は capability が確定していないので、
  // 録音と WAV export は無効のままにする。
  assert.equal(lab.els.get("lab-record-audio").disabled, true);
  assert.equal(lab.els.get("lab-export-wav").disabled, true);
  // 五線譜が実際に描画されている。
  assert.match(lab.els.get("lab-target-staff").innerHTML, /<svg/);
  assert.match(lab.els.get("lab-target-staff").innerHTML, /note-head/);
});

test("the staff draws a ledger line for C4 and an accidental for C#4", () => {
  const lab = bootLab();
  const staff = lab.els.get("lab-target-staff");
  lab.arm();

  assert.match(staff.innerHTML, /ledger-line/, "C4 needs a ledger line below the staff");
  assert.ok(!/note-accidental/.test(staff.innerHTML), "C4 must not draw a sharp");

  // C#4 は C の符頭位置に嬰記号を付ける。加線は C4 と同じく必要。
  lab.els.get("lab-next").click();
  assert.equal(lab.els.get("lab-target-note").textContent, "C#4");
  assert.match(staff.innerHTML, /note-accidental/, "C#4 needs a sharp glyph");
  assert.match(staff.innerHTML, /ledger-line/, "C#4 shares the C4 ledger position");

  // D4 は五線の下だが加線は不要。
  lab.els.get("lab-next").click();
  assert.equal(lab.els.get("lab-target-note").textContent, "D4");
  assert.ok(!/ledger-line/.test(staff.innerHTML), "D4 hangs below the bottom line without a ledger");
  assert.ok(!/note-accidental/.test(staff.innerHTML), "D4 must not draw a sharp");

  // D#4 は加線なし・嬰記号あり。
  lab.els.get("lab-next").click();
  assert.equal(lab.els.get("lab-target-note").textContent, "D#4");
  assert.ok(!/ledger-line/.test(staff.innerHTML), "D#4 needs no ledger");
  assert.match(staff.innerHTML, /note-accidental/, "D#4 needs a sharp glyph");
});

// 実時間の setTimeout に乗っている処理を待ちながら rAF を回す。
async function settle(lab, predicate, maxTicks = 60) {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return true;
    lab.drive(100);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

test("one microphone grant drives the ascending sweep without re-prompting", async () => {
  const lab = bootLab();
  lab.setInput(makeSilence(), makeSpectrum([]));

  lab.els.get("lab-mic-toggle").click();
  await flush();

  const started = await settle(lab, () => lab.els.get("lab-mic-toggle").textContent === "停止");
  assert.ok(started, "the microphone must start after one grant");
  assert.equal(lab.permissionRequests, 1);
  // マイクを開いただけでは出題は進まない。録音開始とキャリブレーションの間に
  // take が演奏なしで消費されるのを防ぐため、明示的に開始するまで待機する。
  assert.equal(lab.els.get("lab-session-status").textContent, "待機");
  assert.equal(lab.els.get("lab-input-device").textContent, "device: Test Mic");

  lab.arm();
  assert.equal(lab.els.get("lab-session-status").textContent, "評価中");

  // C4 を弾く。検出後は自動で確定して次の半音へ進む。
  lab.setInput(makeTone(noteToFrequency("C4")), makeHarmonicSpectrum(noteToFrequency("C4")));
  const advanced = await settle(lab, () => lab.els.get("lab-target-note").textContent === "C#4");
  assert.ok(advanced, "the sweep must advance to the next semitone after a detection");

  assert.equal(lab.els.get("lab-score-scored").textContent, "1");
  assert.equal(lab.els.get("lab-score-exact").textContent, "100.0%");
  assert.equal(lab.els.get("lab-progress").textContent, "2 / 51、1周目");

  // 出題が進んでも再許可を求めない。
  assert.equal(lab.permissionRequests, 1, "the sweep must not re-prompt for the microphone");
  assert.deepEqual(lab.errors, []);
});

test("octave alternation covers each pitch class in both octaves", () => {
  const trials = core.buildSequence({ mode: "octave_alternation" });
  assert.equal(trials.length, 100);
  for (let i = 0; i < trials.length; i += 2) {
    assert.equal(trials[i + 1].expected_midi - trials[i].expected_midi, 12);
  }
});

test("summary reports the worst note group and an octave-blind diagnostic", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const sequence = session.getSequence();

  playTrial(session, sequence[0].expected_note, 0); // C4 exact
  playTrial(session, "C#5", 500); // C#4 -> C#5 octave error
  playTrial(session, sequence[2].expected_note, 1000); // D4 exact

  const summary = session.getSummary();
  assert.equal(summary.worst_group.expected_note, "C#4");
  assert.equal(summary.worst_group.exact_recall, 0);
  // オクターブを無視すれば 3/3 だが、これは合格判定に使わない診断値。
  assert.equal(summary.raw_chroma_accuracy, 1);
  assert.equal(summary.exact_recall, 0.6667);
  assert.deepEqual(
    summary.confusion.find((row) => row.expected_note === "C#4"),
    { expected_note: "C#4", detected_note: "C#5", count: 1 }
  );
});

test("no trial is consumed until the operator starts the test", () => {
  // マイク開始・条件設定・キャリブレーションの間に出題が進むと、その分の take が
  // 演奏なしで消費される。実測で 51 問中 7 問がこれで失われた。
  const lab = bootLab();
  assert.match(lab.els.get("lab-next").innerHTML, /テスト開始/);

  // 開始前は検出イベントが来ても take へ入らない。
  lab.setInput(makeTone(noteToFrequency("C4")), makeHarmonicSpectrum(noteToFrequency("C4")));
  lab.drive(1500);
  assert.equal(lab.els.get("lab-progress").textContent, "1 / 51、1周目");
  assert.equal(lab.els.get("lab-score-scored").textContent, "0");

  lab.arm();
  assert.match(lab.els.get("lab-next").innerHTML, /次へ/);
  assert.equal(lab.els.get("lab-progress").textContent, "1 / 51、1周目");
});

test("stepping back re-issues the trial and keeps the old take as evidence", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const sequence = session.getSequence();

  playTrial(session, sequence[0].expected_note, 0);
  playTrial(session, "F4", 1000);
  assert.equal(session.getCurrentTrial().trial_id, sequence[2].trial_id);
  assert.equal(session.getSummary().primary_scored, 2);

  const back = session.stepBack();
  assert.equal(back.undone, "take");
  // 同じ出題が戻ってくる。
  assert.equal(session.getCurrentTrial().trial_id, sequence[1].trial_id);
  // 確定済みの観測は消さない。primary の座から降りるだけ。
  const takes = session.getTakes();
  assert.equal(takes.length, 2);
  assert.equal(takes[1].is_primary, false);
  assert.equal(takes[1].undone_by_operator, true);
  assert.equal(takes[1].result, "other_error", "the observed result itself is never rewritten");
  assert.equal(session.getSummary().primary_scored, 1, "the undone take leaves the denominator");

  // 弾き直せば同じ trial が改めて primary を持つ。
  playTrial(session, sequence[1].expected_note, 2000);
  assert.equal(session.getSummary().primary_scored, 2);
  assert.equal(session.getCurrentTrial().trial_id, sequence[2].trial_id);
});

test("stepping back past the first trial does nothing instead of corrupting the cursor", () => {
  const session = core.createSession({ mode: "quick_sweep" });
  const first = session.getSequence()[0];
  assert.equal(session.stepBack().undone, null);
  assert.equal(session.getCurrentTrial().trial_id, first.trial_id);
});
