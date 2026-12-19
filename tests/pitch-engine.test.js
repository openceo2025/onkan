const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");

const {
  SAMPLE_RATE,
  FRAME_SIZE,
  SPEC_BIN_HZ,
  noteToFrequency,
  frequencyToNote,
  makeTone,
  makeClippedTone,
  makeSpectrum,
  makeHarmonicSpectrum
} = require("./helpers/tone.js");

const ENGINE_OPTS = { ...OnkanPitchEngine.__test.defaults };

function analyze(frame, spectrum, sampleRate = SAMPLE_RATE) {
  const binHz = (sampleRate / 2) / spectrum.length;
  return OnkanPitchEngine.__test.analyzePitchFrame(
    frame,
    sampleRate,
    spectrum,
    binHz,
    ENGINE_OPTS,
    "db"
  );
}

test("MPM plus harmonic evidence keeps a dominant-second-harmonic C4 in C4", () => {
  const c4 = noteToFrequency("C4");
  const frame = makeTone(c4, [0.45, 1, 0.75, 0.55]);
  const spectrum = makeSpectrum([
    [c4, -75],
    [c4 * 2, -37],
    [c4 * 3, -51],
    [c4 * 4, -62]
  ]);

  const pitch = analyze(frame, spectrum);

  assert.ok(pitch);
  assert.equal(frequencyToNote(pitch.frequency), "C4");
  assert.equal(pitch.ambiguous, false);
  assert.ok(pitch.octaveMargin >= ENGINE_OPTS.octaveMarginStart);
});

// T-606 以前はこの入力を ambiguous で棄却していた。1 オクターブ上を推測しないという
// 意味では正しかったが、弾いた音を答えられない点では失敗である。
// 3 次 (-52dB) と 5 次 (-68dB) が雑音床の上に残っているので、C5 側から見れば
// c/2 と 1.5c に成分があることになり、C4 が基音だと確定できる。
test("an almost absent fundamental resolves to the played note instead of the octave above", () => {
  const c4 = noteToFrequency("C4");
  const frame = makeTone(c4, [0.05, 1, 0.65, 0.45, 0.28]);
  const spectrum = makeSpectrum([
    [c4, -94],
    [c4 * 2, -37],
    [c4 * 3, -52],
    [c4 * 4, -60],
    [c4 * 5, -68]
  ]);

  const pitch = analyze(frame, spectrum);

  assert.ok(pitch);
  assert.equal(frequencyToNote(pitch.frequency), "C4");
  assert.equal(pitch.ambiguous, false);
  assert.ok(pitch.octaveMargin >= ENGINE_OPTS.octaveMarginStart);
});

test("a real higher-octave candidate beats the low NSDF multiple", () => {
  const c5 = noteToFrequency("C5");
  const spectrum = makeSpectrum([
    [c5, -31],
    [c5 * 2, -40],
    [c5 * 3, -50]
  ]);

  const pitch = OnkanPitchEngine.__test.refinePitchWithSpectrum({
    frequency: c5 / 2,
    clarity: 0.95,
    globalClarity: 0.95,
    candidates: [
      { frequency: c5 / 2, clarity: 0.95 },
      { frequency: c5, clarity: 0.91 }
    ]
  }, spectrum, SPEC_BIN_HZ, ENGINE_OPTS, "db");

  assert.equal(frequencyToNote(pitch.frequency), "C5");
  assert.equal(pitch.ambiguous, false);
});

test("notes one octave outside both sides remain outside instead of folding into the lesson", () => {
  for (const note of ["C3", "C6"]) {
    const frequency = noteToFrequency(note);
    const frame = makeTone(frequency, [1, 0.55, 0.34, 0.20]);
    const spectrum = makeSpectrum([
      [frequency, -30],
      [frequency * 2, -38],
      [frequency * 3, -46],
      [frequency * 4, -55]
    ]);
    const pitch = analyze(frame, spectrum);
    assert.ok(pitch, note);
    assert.equal(frequencyToNote(pitch.frequency), note);
    assert.equal(pitch.ambiguous, false);
  }
});

function fftSpectrum(frame) {
  const size = frame.length;
  const real = new Float64Array(size);
  const imag = new Float64Array(size);
  for (let i = 0; i < size; i += 1) {
    const blackman = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / size) + 0.08 * Math.cos(4 * Math.PI * i / size);
    real[i] = frame[i] * blackman;
  }
  for (let i = 1, j = 0; i < size; i += 1) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imag[i], imag[j]] = [imag[j], imag[i]];
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = -2 * Math.PI / length;
    const wLengthReal = Math.cos(angle);
    const wLengthImag = Math.sin(angle);
    for (let start = 0; start < size; start += length) {
      let wr = 1;
      let wi = 0;
      for (let offset = 0; offset < length / 2; offset += 1) {
        const even = start + offset;
        const odd = even + length / 2;
        const oddReal = real[odd] * wr - imag[odd] * wi;
        const oddImag = real[odd] * wi + imag[odd] * wr;
        real[odd] = real[even] - oddReal;
        imag[odd] = imag[even] - oddImag;
        real[even] += oddReal;
        imag[even] += oddImag;
        const nextWr = wr * wLengthReal - wi * wLengthImag;
        wi = wr * wLengthImag + wi * wLengthReal;
        wr = nextWr;
      }
    }
  }
  const spectrum = new Float32Array(size / 2);
  for (let i = 0; i < spectrum.length; i += 1) {
    const magnitude = 2 * Math.hypot(real[i], imag[i]) / size;
    spectrum[i] = Math.max(-120, 20 * Math.log10(Math.max(1e-9, magnitude)));
  }
  return spectrum;
}

function readPcm16Wav(filePath) {
  const data = fs.readFileSync(filePath);
  let offset = 12;
  let format;
  let pcm;
  while (offset + 8 <= data.length) {
    const id = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    if (id === "fmt ") {
      format = {
        codec: data.readUInt16LE(offset + 8),
        channels: data.readUInt16LE(offset + 10),
        sampleRate: data.readUInt32LE(offset + 12),
        bits: data.readUInt16LE(offset + 22)
      };
    } else if (id === "data") {
      pcm = data.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size + (size % 2);
  }
  assert.deepEqual({ codec: format.codec, bits: format.bits }, { codec: 1, bits: 16 });
  const sampleCount = pcm.length / (format.channels * 2);
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    let value = 0;
    for (let channel = 0; channel < format.channels; channel += 1) {
      value += pcm.readInt16LE((i * format.channels + channel) * 2) / 32768;
    }
    samples[i] = value / format.channels;
  }
  return { samples, sampleRate: format.sampleRate };
}

test("all 17 bundled keyboard samples keep their exact octave", () => {
  for (let fileNumber = 40; fileNumber <= 56; fileNumber += 1) {
    const fileName = `${String(fileNumber).padStart(3, "0")}.wav`;
    const wav = readPcm16Wav(path.join(__dirname, "..", "legacy", "original", "wav", fileName));
    const frame = wav.samples.slice(1024, 1024 + FRAME_SIZE);
    const spectrum = fftSpectrum(frame);
    const pitch = OnkanPitchEngine.__test.analyzePitchFrame(
      frame,
      wav.sampleRate,
      spectrum,
      (wav.sampleRate / 2) / spectrum.length,
      ENGINE_OPTS,
      "db"
    );
    const expectedMidi = fileNumber + 20;
    assert.ok(pitch, fileName);
    assert.equal(frequencyToNote(pitch.frequency), OnkanPitchEngine.midiToName(expectedMidi), fileName);
    assert.equal(pitch.ambiguous, false, `${fileName} should have a decisive winner`);
  }
});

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
  constructor(context, kind) {
    super(context);
    this.kind = kind;
    this._fftSize = FRAME_SIZE;
    this.smoothingTimeConstant = 0;
    this.minDecibels = -100;
    this.maxDecibels = -20;
  }
  set fftSize(value) { this._fftSize = value; }
  get fftSize() { return this._fftSize; }
  get frequencyBinCount() { return this._fftSize / 2; }
  getFloatTimeDomainData(target) { target.set(this.context.timeFrame.subarray(0, target.length)); }
  getFloatFrequencyData(target) { target.set(this.context.spectrum.subarray(0, target.length)); }
  getByteFrequencyData(target) { target.fill(0); }
}

class FakeAudioContext {
  constructor(timeFrame, spectrum) {
    this.sampleRate = SAMPLE_RATE;
    this.timeFrame = timeFrame;
    this.spectrum = spectrum;
    this.analyserCount = 0;
  }
  createBiquadFilter() { return new FakeNode(this); }
  createAnalyser() {
    const kinds = ["pitch", "spectrum", "visual"];
    return new FakeAnalyser(this, kinds[this.analyserCount++]);
  }
}

function firstOnsetAtFps(fps) {
  const c4 = noteToFrequency("C4");
  const frame = makeTone(c4);
  const spectrum = makeSpectrum([
    [c4, -30], [c4 * 2, -38], [c4 * 3, -46], [c4 * 4, -54]
  ]);
  const context = new FakeAudioContext(frame, spectrum);
  const source = new FakeNode(context);
  const events = [];
  const engine = OnkanPitchEngine.create({
    audioContext: context,
    source,
    onEvent: (event) => events.push(event),
    calibrationMs: 0
  });
  for (let elapsed = 0; elapsed <= 150; elapsed += 1000 / fps) engine.process(1000 + elapsed);
  return events.find((event) => event.type === "noteon");
}

test("note-on timing is based on milliseconds, not 60/90/120 Hz display frames", () => {
  const onsets = [60, 90, 120].map(firstOnsetAtFps);
  assert.deepEqual(onsets.map((event) => event.note), ["C4", "C4", "C4"]);
  const relativeTimes = onsets.map((event) => event.timestamp_ms - 1000);
  assert.ok(Math.max(...relativeTimes) - Math.min(...relativeTimes) <= 12, relativeTimes.join(", "));
});

test("a brief same-pitch-class octave wobble cannot replace a held note", () => {
  const c4 = noteToFrequency("C4");
  const c5 = noteToFrequency("C5");
  const c4Frame = makeTone(c4);
  const c5Frame = makeTone(c5);
  const c4Spectrum = makeSpectrum([[c4, -30], [c4 * 2, -38], [c4 * 3, -46]]);
  const c5Spectrum = makeSpectrum([[c5, -30], [c5 * 2, -38], [c5 * 3, -46]]);
  const context = new FakeAudioContext(c4Frame, c4Spectrum);
  const events = [];
  const engine = OnkanPitchEngine.create({
    audioContext: context,
    source: new FakeNode(context),
    onEvent: (event) => events.push(event),
    calibrationMs: 0
  });

  for (let elapsed = 0; elapsed <= 100; elapsed += 1000 / 60) engine.process(1000 + elapsed);
  context.timeFrame = c5Frame;
  context.spectrum = c5Spectrum;
  for (let elapsed = 117; elapsed <= 167; elapsed += 1000 / 60) engine.process(1000 + elapsed);
  context.timeFrame = c4Frame;
  context.spectrum = c4Spectrum;
  for (let elapsed = 184; elapsed <= 250; elapsed += 1000 / 60) engine.process(1000 + elapsed);

  assert.deepEqual(events.filter((event) => event.type === "noteon").map((event) => event.note), ["C4"]);
  assert.equal(engine.getStatus().note, "C4");
});

// ---- T-602: clipping suppression, raw/effective/display separation, diagnostics ----

function createHarness({ timeFrame, spectrum, options = {} }) {
  const context = new FakeAudioContext(timeFrame, spectrum);
  const events = [];
  const frames = [];
  const engine = OnkanPitchEngine.create({
    audioContext: context,
    source: new FakeNode(context),
    onEvent: (event) => events.push(event),
    calibrationMs: 0,
    ...options
  });
  let clock = 1000;
  return {
    context,
    engine,
    events,
    frames,
    run(durationMs, fps = 60) {
      const step = 1000 / fps;
      const end = clock + durationMs;
      while (clock <= end) {
        frames.push(engine.process(clock));
        clock += step;
      }
    },
    setInput(nextFrame, nextSpectrum) {
      context.timeFrame = nextFrame;
      context.spectrum = nextSpectrum;
    },
    lastFrame() {
      return frames[frames.length - 1];
    },
    onsets() {
      return events.filter((event) => event.type === "noteon" || event.type === "retrigger");
    }
  };
}

const C4_SPECTRUM = makeHarmonicSpectrum(noteToFrequency("C4"));

test("a clipped input emits no noteon or retrigger and reports the clipped reason", () => {
  const c4 = noteToFrequency("C4");
  const harness = createHarness({ timeFrame: makeClippedTone(c4), spectrum: C4_SPECTRUM });

  harness.run(600);

  assert.deepEqual(harness.onsets(), []);
  const frame = harness.lastFrame();
  assert.equal(frame.clipping, true);
  assert.equal(frame.rejectReason, "clipped");
  assert.equal(frame.note, null);
  assert.ok(frame.clippingRatio >= ENGINE_OPTS.clippingRatioWarn, String(frame.clippingRatio));
  // 歪んでいても音名候補自体は観測できる。抑止しているのは回答であって観測ではない。
  assert.equal(frame.candidateNote, "C4");
});

test("a clipped attack on a decaying held note is not counted as a retrigger", () => {
  const c4 = noteToFrequency("C4");
  const quiet = makeTone(c4).map((value) => value * 0.25);
  const harness = createHarness({ timeFrame: makeTone(c4), spectrum: C4_SPECTRUM });

  harness.run(200);
  assert.equal(harness.onsets().length, 1);

  // 減衰させて retrigger 待機状態にしてから、歪んだ再打鍵を入れる。
  harness.setInput(quiet, C4_SPECTRUM);
  harness.run(200);
  harness.setInput(makeClippedTone(c4), C4_SPECTRUM);
  harness.run(400);

  assert.deepEqual(harness.onsets().map((event) => event.type), ["noteon"]);
  assert.equal(harness.lastFrame().rejectReason, "clipped");
});

test("detection recovers after clipping clears", () => {
  const c4 = noteToFrequency("C4");
  const harness = createHarness({ timeFrame: makeClippedTone(c4), spectrum: C4_SPECTRUM });

  harness.run(400);
  assert.deepEqual(harness.onsets(), []);

  harness.setInput(makeTone(c4), C4_SPECTRUM);
  harness.run(300);

  const onsets = harness.onsets();
  assert.equal(onsets.length, 1);
  assert.equal(onsets[0].type, "noteon");
  assert.equal(onsets[0].note, "C4");
  assert.equal(onsets[0].clipping, false);
  assert.equal(harness.lastFrame().rejectReason, null);
});

test("an explicit octave correction moves the effective answer but never the raw estimate", () => {
  const c5 = noteToFrequency("C5");
  const spectrum = makeSpectrum([[c5, -30], [c5 * 2, -38], [c5 * 3, -46]]);
  const harness = createHarness({
    timeFrame: makeTone(c5),
    spectrum,
    options: { octaveShift: -1 }
  });

  harness.run(200);

  const onset = harness.events.find((event) => event.type === "noteon");
  assert.ok(onset);
  assert.deepEqual({
    note: onset.note,
    rawNote: onset.rawNote,
    rawMidi: onset.rawMidi,
    effectiveNote: onset.effectiveNote,
    effectiveMidi: onset.effectiveMidi,
    displayNote: onset.displayNote,
    rawInTargetRange: onset.rawInTargetRange,
    effectiveInTargetRange: onset.effectiveInTargetRange,
    octaveShift: onset.octaveShift
  }, {
    note: "C4",
    rawNote: "C5",
    rawMidi: 72,
    effectiveNote: "C4",
    effectiveMidi: 60,
    displayNote: "C4",
    rawInTargetRange: true,
    effectiveInTargetRange: true,
    octaveShift: -1
  });
});

test("an out-of-range note keeps its own octave and is flagged, not folded into C4-E5", () => {
  const c3 = noteToFrequency("C3");
  const spectrum = makeSpectrum([[c3, -30], [c3 * 2, -38], [c3 * 3, -46], [c3 * 4, -54]]);

  const plain = createHarness({ timeFrame: makeTone(c3), spectrum });
  plain.run(220);
  const plainOnset = plain.events.find((event) => event.type === "noteon");
  assert.ok(plainOnset);
  assert.equal(plainOnset.rawNote, "C3");
  assert.equal(plainOnset.rawMidi, 48);
  assert.equal(plainOnset.rawInTargetRange, false);
  assert.equal(plainOnset.effectiveInTargetRange, false);

  // 手動補正は raw を動かさない。raw の正式 KPI は補正で救済されない。
  const corrected = createHarness({ timeFrame: makeTone(c3), spectrum, options: { octaveShift: 1 } });
  corrected.run(220);
  const correctedOnset = corrected.events.find((event) => event.type === "noteon");
  assert.ok(correctedOnset);
  assert.equal(correctedOnset.rawNote, "C3");
  assert.equal(correctedOnset.rawMidi, 48);
  assert.equal(correctedOnset.rawInTargetRange, false);
  assert.equal(correctedOnset.effectiveNote, "C4");
  assert.equal(correctedOnset.effectiveInTargetRange, true);
});

test("noteoff reports the raw and effective note that ended", () => {
  const c4 = noteToFrequency("C4");
  const harness = createHarness({ timeFrame: makeTone(c4), spectrum: C4_SPECTRUM });

  harness.run(200);
  harness.setInput(new Float32Array(FRAME_SIZE), makeSpectrum([]));
  harness.run(400);

  const off = harness.events.find((event) => event.type === "noteoff");
  assert.ok(off);
  assert.equal(off.note, "C4");
  assert.equal(off.rawNote, "C4");
  assert.equal(off.rawMidi, 60);
  assert.equal(off.effectiveNote, "C4");
  assert.equal(off.effectiveInTargetRange, true);
  assert.equal(typeof off.timestamp_ms, "number");
});

test("diagnostics mode adds candidate detail without changing any decision", () => {
  const c4 = noteToFrequency("C4");
  const plain = createHarness({ timeFrame: makeTone(c4), spectrum: C4_SPECTRUM });
  const diagnostic = createHarness({
    timeFrame: makeTone(c4),
    spectrum: C4_SPECTRUM,
    options: { diagnostics: true }
  });

  plain.run(300);
  diagnostic.run(300);

  assert.deepEqual(
    diagnostic.events.map((event) => ({ ...event })),
    plain.events.map((event) => ({ ...event }))
  );
  assert.equal(plain.lastFrame().diagnostics, undefined);

  const detailed = diagnostic.frames.find((frame) => frame.diagnostics && frame.diagnostics.candidates.length);
  assert.ok(detailed, "diagnostics mode should expose candidate detail");
  assert.equal(detailed.diagnostics.candidates[0].rawNote, "C4");
  assert.ok(detailed.diagnostics.candidates[0].score >= detailed.diagnostics.candidates[detailed.diagnostics.candidates.length - 1].score);
  assert.deepEqual(
    diagnostic.frames.map((frame) => frame.rejectReason),
    plain.frames.map((frame) => frame.rejectReason)
  );
});

test("root and legacy engines remain byte-identical", () => {
  const rootEngine = fs.readFileSync(path.join(__dirname, "..", "pitch-engine.js"));
  const legacyEngine = fs.readFileSync(path.join(__dirname, "..", "legacy", "original", "pitch-engine.js"));
  assert.deepEqual(rootEngine, legacyEngine);
});
