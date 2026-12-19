const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  SAMPLE_RATE,
  noteToFrequency,
  makeTone,
  makeClippedTone,
  makeHarmonicSpectrum,
  makeSpectrum,
  makeSilence
} = require("./helpers/tone.js");

const ROOT = path.join(__dirname, "..");

// detector.js はブラウザ用の IIFE なので、最小のブラウザ相当環境を作って読み込む。
// エンジンは本物を使い、AudioContext だけを差し替えて同じ経路を通す。
function createBrowser({ tuning = null } = {}) {
  const harness = {
    timeFrame: makeSilence(),
    spectrum: makeSpectrum([]),
    clock: 1000,
    pendingRaf: null,
    rafId: 0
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

  const stored = tuning ? JSON.stringify(tuning) : null;
  const window = {
    isSecureContext: true,
    location: { hostname: "localhost" },
    AudioContext: FakeAudioContext
  };

  const sandbox = {
    window,
    console,
    Promise,
    setTimeout,
    clearTimeout,
    Float32Array,
    Uint8Array,
    Math,
    JSON,
    Date,
    Set,
    Number,
    Object,
    Error,
    localStorage: {
      getItem() { return stored; },
      setItem() {}
    },
    navigator: {
      mediaDevices: {
        getUserMedia() {
          return Promise.resolve({
            getAudioTracks() { return [{ getSettings() { return {}; } }]; },
            getTracks() { return [{ stop() {} }]; }
          });
        }
      }
    },
    performance: { now() { return Date.now(); } },
    requestAnimationFrame(callback) {
      harness.pendingRaf = callback;
      harness.rafId += 1;
      return harness.rafId;
    },
    cancelAnimationFrame() { harness.pendingRaf = null; }
  };
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "pitch-engine.js"), "utf8"), context, { filename: "pitch-engine.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "detector.js"), "utf8"), context, { filename: "detector.js" });

  harness.window = window;
  harness.media = sandbox.navigator.mediaDevices;
  harness.detector = window.onkanPitchDetector;
  harness.setInput = function (timeFrame, spectrum) {
    harness.timeFrame = timeFrame;
    harness.spectrum = spectrum;
  };
  // requestAnimationFrame を手動で回し、表示レートから切り離して駆動する。
  harness.drive = function (durationMs, fps = 60) {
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

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

// 静音校正が終わるまで無音を流し、init の解決を待つ。
async function startDetector(harness, ready) {
  await flush();
  harness.setInput(makeSilence(), makeSpectrum([]));
  harness.drive(900);
  await ready;
}

const LEGACY_DETECTION_KEYS = [
  "note",
  "display",
  "frequency_hz",
  "confidence",
  "periodicity",
  "spectral_confidence",
  "candidate_margin",
  "octave_margin",
  "threshold",
  "clipping",
  "retrigger",
  "timestamp_ms"
];

test("clipped input reaches the observer but never the answer callback", async () => {
  const c4 = noteToFrequency("C4");
  const c3 = noteToFrequency("C3");
  const harness = createBrowser();
  const detector = harness.detector;

  const answers = [];
  const events = [];
  const frames = [];
  detector.onDetection((payload) => answers.push(payload));
  detector.onEvent((event) => events.push(event));
  detector.setDiagnostics({ enabled: true, frameIntervalMs: 100 });
  detector.onFrame((frame) => frames.push(frame));

  await startDetector(harness, detector.init());

  // 1. 0dB に張り付いた入力では回答もイベントも出ない。
  harness.setInput(makeClippedTone(c4), makeHarmonicSpectrum(c4));
  harness.drive(500);

  assert.deepEqual(answers, []);
  assert.deepEqual(events, []);
  const clipped = frames.filter((frame) => frame.clipping);
  assert.ok(clipped.length > 0, "clipping frames should be observable");
  assert.equal(clipped[clipped.length - 1].reject_reason, "clipped");
  assert.equal(clipped[clipped.length - 1].candidate_note, "C4");

  // 2. クリッピングが解けたら通常どおり回答が出る。
  harness.setInput(makeTone(c4), makeHarmonicSpectrum(c4));
  harness.drive(300);

  assert.equal(answers.length, 1);
  assert.equal(answers[0].note, "C4");
  assert.equal(answers[0].clipping, false);
  assert.deepEqual(Object.keys(answers[0]).sort(), [...LEGACY_DETECTION_KEYS].sort());

  const noteons = events.filter((event) => event.type === "noteon");
  assert.equal(noteons.length, 1);
  assert.equal(noteons[0].answerable, true);
  assert.equal(noteons[0].raw_note, "C4");
  assert.equal(noteons[0].raw_midi, 60);
  assert.equal(noteons[0].effective_note, "C4");
  assert.equal(noteons[0].raw_in_target_range, true);
  assert.ok(noteons[0].start_gate > 0);
  assert.ok(noteons[0].noise_floor > 0);
  assert.ok(!("threshold" in noteons[0]), "new event API must not use the ambiguous 'threshold' name");

  // 3. 受理音域外の音は観測できるが回答にはならない。
  harness.setInput(makeSilence(), makeSpectrum([]));
  harness.drive(400);
  assert.ok(events.some((event) => event.type === "noteoff"));

  harness.setInput(makeTone(c3), makeHarmonicSpectrum(c3));
  harness.drive(300);

  const outOfRange = events.filter((event) => event.type === "noteon" && event.raw_note === "C3");
  assert.equal(outOfRange.length, 1);
  assert.equal(outOfRange[0].answerable, false);
  assert.equal(outOfRange[0].raw_in_target_range, false);
  assert.equal(outOfRange[0].effective_in_target_range, false);
  assert.equal(answers.length, 1, "an out-of-range note must not consume a question");

  await detector.stop();
});

test("diagnostic frames are throttled and carry candidate detail", async () => {
  const c4 = noteToFrequency("C4");
  const harness = createBrowser();
  const detector = harness.detector;

  const frames = [];
  detector.setDiagnostics({ enabled: true, frameIntervalMs: 100 });
  detector.onFrame((frame) => frames.push(frame));

  await startDetector(harness, detector.init());
  harness.setInput(makeTone(c4), makeHarmonicSpectrum(c4));
  harness.drive(600);

  assert.ok(frames.length >= 4, `expected several frames, got ${frames.length}`);
  for (let i = 1; i < frames.length; i += 1) {
    const delta = frames[i].timestamp_ms - frames[i - 1].timestamp_ms;
    assert.ok(delta >= 100, `frames must be throttled to 100ms, got ${delta}`);
  }
  const detailed = frames.find((frame) => frame.diagnostics && frame.diagnostics.candidates.length);
  assert.ok(detailed, "diagnostics mode should expose candidate detail");
  assert.equal(detailed.diagnostics.candidates[0].rawNote, "C4");
  assert.equal(detailed.diagnostics.targetMinMidi, 60);
  assert.equal(detailed.diagnostics.analysisMinHz, 105);
  assert.equal(detailed.reject_reason, null);

  await detector.stop();
});

test("an explicit octave correction changes the answer note but not the raw observation", async () => {
  const c5 = noteToFrequency("C5");
  const harness = createBrowser({ tuning: { octave: -1, sensitivity: 50, noteLength: 25 } });
  const detector = harness.detector;

  const answers = [];
  const events = [];
  detector.onDetection((payload) => answers.push(payload));
  detector.onEvent((event) => events.push(event));

  assert.equal(detector.getTuning().octave, -1);
  await startDetector(harness, detector.init());

  harness.setInput(makeTone(c5), makeHarmonicSpectrum(c5));
  harness.drive(300);

  assert.equal(answers.length, 1);
  assert.equal(answers[0].note, "C4");
  const noteon = events.find((event) => event.type === "noteon");
  assert.equal(noteon.raw_note, "C5");
  assert.equal(noteon.raw_midi, 72);
  assert.equal(noteon.effective_note, "C4");
  assert.equal(noteon.effective_midi, 60);
  assert.equal(noteon.display_note, "C4");
  assert.equal(noteon.octave_shift, -1);

  await detector.stop();
});

test("isAnswerable rejects clipping and out-of-range effective notes", () => {
  const harness = createBrowser();
  const isAnswerable = harness.detector.isAnswerable;
  const base = { type: "noteon", clipping: false, effective_in_target_range: true };

  assert.equal(isAnswerable(base), true);
  assert.equal(isAnswerable({ ...base, type: "retrigger" }), true);
  assert.equal(isAnswerable({ ...base, clipping: true }), false);
  assert.equal(isAnswerable({ ...base, effective_in_target_range: false }), false);
  assert.equal(isAnswerable({ ...base, type: "noteoff" }), false);
  assert.equal(isAnswerable(null), false);
});

test("moving a tuning slider does not silently drop the environment calibration", async () => {
  // tuning と calibration はどちらも noiseFactorStart と retriggerMinMs を書く。
  // 合成順は generic -> environment なので、感度を動かしても calibration が残る。
  const harness = createBrowser();
  const detector = harness.detector;
  const ready = detector.init({});
  await startDetector(harness, ready);

  const applied = { noiseFloorInitial: 0.00042, noiseFactorStart: 2.9, retriggerMinMs: 128 };
  detector.applyCalibration(applied);
  assert.deepEqual(detector.getCalibrationOptions(), applied);

  const before = detector.getStatus();
  detector.setTuning({ sensitivity: 90, noteLength: 90 });
  assert.deepEqual(
    detector.getCalibrationOptions(), applied,
    "the calibration must survive a tuning change"
  );
  assert.equal(detector.getStatus().startGate > 0, true);
  assert.equal(typeof before, "object");

  // 明示的に外すとgenericへ戻る。
  detector.clearCalibration();
  assert.equal(detector.getCalibrationOptions(), null);

  // マイクを止めれば environment profile は失効する。track_ended で expires する契約。
  detector.applyCalibration(applied);
  await detector.stop();
  assert.equal(detector.getCalibrationOptions(), null,
    "stopping the stream must expire the environment calibration");
});

test("a delayed microphone grant after stop releases its track, even after a newer start", async () => {
  const h = createBrowser();
  let resolveOld;
  let stops = 0;
  const original = h.media.getUserMedia;
  h.media.getUserMedia = () => new Promise((resolve) => { resolveOld = resolve; });
  const pending = h.detector.init();
  await h.detector.stop();
  h.media.getUserMedia = original;
  await startDetector(h, h.detector.init());
  const ctx = h.window.sharedAudioContext;
  resolveOld({ getTracks: () => [{ stop() { stops++; } }] });
  assert.equal(await pending, false);
  assert.equal(stops, 1);
  assert.equal(h.window.sharedAudioContext, ctx);
  assert.equal(ctx.state, "running");
  await h.detector.stop();
});

test("a failure after getting permission releases the track and audio context", async () => {
  const h = createBrowser();
  let stops = 0;
  let context;
  h.media.getUserMedia = async () => ({ getTracks: () => [{ stop() { stops++; } }] });
  h.window.AudioContext.prototype.createMediaStreamSource = function () {
    context = this;
    throw new Error("synthetic");
  };
  await assert.rejects(h.detector.init());
  assert.equal(stops, 1);
  assert.equal(context.state, "closed");
  assert.equal(h.pendingRaf, null);
});
