"use strict";

// T-605 のブラウザ側経路。
//
// 実機での可視遅延は T-609 で測る。ここで固定するのは配線と capability の分岐:
//  1. worklet は PCM を絶対 sample index つきで渡すだけで、音名も attack も決めない。
//  2. worker は pitch-engine.js の createProcessor をそのまま使う（別実装を持たない）。
//  3. detector は full / 非対応 / module load 失敗の三経路を、黙って混ぜずに区別する。
//  4. full mode の検出は requestAnimationFrame を一度も回さなくても進む。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  SAMPLE_RATE,
  noteToFrequency,
  renderNotes,
  makeSilence,
  makeSpectrum
} = require("./helpers/tone.js");
const { OnkanPitchEngine } = require("../pitch-engine.js");

const ROOT = path.join(__dirname, "..");
const WORKLET_SOURCE = fs.readFileSync(path.join(ROOT, "audio", "onset-worklet.js"), "utf8");
const WORKER_SOURCE = fs.readFileSync(path.join(ROOT, "audio", "pitch-worker.js"), "utf8");
const ENGINE_SOURCE = fs.readFileSync(path.join(ROOT, "pitch-engine.js"), "utf8");

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---- MessagePort / Worker の最小実装 ----
//
// 構造化複製は行わず参照で渡す。transfer list は受け取るが無視する。
// ここで検証したいのは配線とイベント順であって、複製の意味論ではない。

function createPortPair() {
  const a = { onmessage: null, start() {} };
  const b = { onmessage: null, start() {} };
  a.postMessage = (data, transfer) => {
    setImmediate(() => { if (b.onmessage) b.onmessage({ data, ports: transfer || [] }); });
  };
  b.postMessage = (data, transfer) => {
    setImmediate(() => { if (a.onmessage) a.onmessage({ data, ports: transfer || [] }); });
  };
  return { port1: a, port2: b };
}

function loadWorklet() {
  const registered = new Map();
  const sandbox = {
    console,
    Float32Array,
    Math,
    Object,
    Error,
    AudioWorkletProcessor: class {
      constructor() {
        const pair = createPortPair();
        this.port = pair.port1;
        this.outsidePort = pair.port2;
      }
    },
    registerProcessor(name, ctor) { registered.set(name, ctor); }
  };
  sandbox.globalThis = sandbox;
  vm.runInContext(WORKLET_SOURCE, vm.createContext(sandbox), { filename: "onset-worklet.js" });
  return registered;
}

function createWorkerFromSource(onMessageToMain) {
  // 実際の Worker では self === globalThis。importScripts が付ける
  // OnkanPitchEngine が self から見えないと、経路の再現になっていない。
  const sandbox = {
    console,
    Float32Array,
    ArrayBuffer,
    Math,
    Object,
    Error,
    String,
    setImmediate,
    onmessage: null,
    postMessage(data) { setImmediate(() => onMessageToMain({ data })); },
    importScripts(url) {
      if (!/pitch-engine\.js$/.test(String(url))) throw new Error("unexpected importScripts: " + url);
      vm.runInContext(ENGINE_SOURCE, context, { filename: "pitch-engine.js" });
    }
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(WORKER_SOURCE, context, { filename: "pitch-worker.js" });
  return {
    postMessage(data, transfer) {
      setImmediate(() => { if (sandbox.onmessage) sandbox.onmessage({ data, ports: transfer || [] }); });
    },
    terminate() {},
    _self: sandbox
  };
}

// ---- 1. worklet ----

test("the onset worklet only forwards PCM with absolute sample indices", async () => {
  const registered = loadWorklet();
  assert.ok(registered.has("onkan-onset"), "the worklet must register onkan-onset");

  const Processor = registered.get("onkan-onset");
  const node = new Processor({ processorOptions: { blockSamples: 128 } });
  const received = [];
  node.outsidePort.onmessage = (event) => received.push(event.data);

  const pcm = renderNotes([{ startMs: 20, durationMs: 120, frequency: noteToFrequency("C4") }]);
  for (let offset = 0; offset + 128 <= 1280; offset += 128) {
    node.process([[pcm.subarray(offset, offset + 128)]], [[new Float32Array(128)]], {});
  }
  await flush();

  assert.equal(received.length, 10);
  received.forEach((message, index) => {
    assert.equal(message.type, "pcm");
    assert.equal(message.startSampleIndex, index * 128);
    assert.equal(new Float32Array(message.samples).length, 128);
    // 第1段の判定は共有エンジン側の唯一の実装が持つ。worklet は音名も attack も決めない。
    assert.equal(message.note, undefined);
    assert.equal(message.attack_id, undefined);
  });
});

test("the worklet prefers the direct port to the worker over the main-thread relay", async () => {
  const Processor = loadWorklet().get("onkan-onset");
  const node = new Processor({ processorOptions: { blockSamples: 128 } });

  const viaMainThread = [];
  node.outsidePort.onmessage = (event) => viaMainThread.push(event.data);
  const direct = [];
  const channel = createPortPair();
  channel.port2.onmessage = (event) => direct.push(event.data);

  node.outsidePort.postMessage({ type: "sink" }, [channel.port1]);
  await flush();

  const pcm = new Float32Array(256).fill(0.1);
  node.process([[pcm.subarray(0, 128)]], [[new Float32Array(128)]], {});
  node.process([[pcm.subarray(128, 256)]], [[new Float32Array(128)]], {});
  await flush();

  assert.equal(direct.length, 2, "PCM must go straight to the worker port");
  assert.equal(viaMainThread.length, 0, "the main thread must not relay when a direct port exists");
});

// ---- 2. worker ----

test("the pitch worker runs the shared processor, not a second implementation", async () => {
  const fromWorker = [];
  const worker = createWorkerFromSource((event) => fromWorker.push(event.data));

  worker.postMessage({
    type: "init",
    sampleRate: SAMPLE_RATE,
    enginePath: "/pitch-engine.js",
    emitObservations: false,
    options: { calibrationMs: 0 }
  });
  await flush();
  await flush();
  assert.equal(fromWorker[0].type, "ready");

  const pcm = renderNotes([
    { startMs: 250, durationMs: 500, frequency: noteToFrequency("C4") },
    { startMs: 900, durationMs: 500, frequency: noteToFrequency("G4") }
  ]);
  for (let offset = 0; offset < pcm.length; offset += 128) {
    const block = pcm.slice(offset, Math.min(pcm.length, offset + 128));
    worker.postMessage({ type: "pcm", startSampleIndex: offset, samples: block.buffer });
    await flush();
  }
  worker.postMessage({ type: "stop" });
  await flush();
  await flush();

  const workerEvents = fromWorker.filter((e) => e.type === "attack" || e.type === "pitch");

  // 同じ PCM を createProcessor へ直接流したときと完全に一致すること。
  // 一致しなくなったら、worker がどこかで独自の判定を持ち始めている。
  const direct = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate: SAMPLE_RATE,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    onEvent: (event) => direct.push(event)
  });
  processor.pushSamples(pcm, 0);
  processor.flush();

  assert.deepEqual(
    workerEvents.map((e) => JSON.parse(JSON.stringify(e))),
    direct.filter((e) => e.type === "attack" || e.type === "pitch")
      .map((e) => JSON.parse(JSON.stringify(e)))
  );
  assert.ok(workerEvents.some((e) => e.type === "attack"));
});

test("the worker reports a fatal reason instead of pretending to be ready", async () => {
  const fromWorker = [];
  const worker = createWorkerFromSource((event) => fromWorker.push(event.data));

  worker.postMessage({ type: "init", sampleRate: SAMPLE_RATE, enginePath: "/missing-engine.js" });
  await flush();
  await flush();

  assert.equal(fromWorker[0].type, "fatal");
  assert.equal(fromWorker[0].reason, "engine_load_failed");
  assert.ok(!fromWorker.some((e) => e.type === "ready"));
});

test("the worker records raw PCM so a replay can reproduce the live run", async () => {
  const fromWorker = [];
  const worker = createWorkerFromSource((event) => fromWorker.push(event.data));

  worker.postMessage({
    type: "init",
    sampleRate: SAMPLE_RATE,
    enginePath: "/pitch-engine.js",
    emitObservations: false,
    options: { calibrationMs: 0 }
  });
  await flush();
  await flush();

  worker.postMessage({ type: "record", enabled: true, maxSeconds: 10 });
  await flush();

  const pcm = renderNotes([{ startMs: 200, durationMs: 400, frequency: noteToFrequency("E4") }]);
  for (let offset = 0; offset < pcm.length; offset += 128) {
    const block = pcm.slice(offset, Math.min(pcm.length, offset + 128));
    worker.postMessage({ type: "pcm", startSampleIndex: offset, samples: block.buffer });
    await flush();
  }
  worker.postMessage({ type: "export" });
  await flush();
  await flush();

  const recorded = fromWorker.find((e) => e.type === "recording");
  assert.ok(recorded, "the worker must return the recording it was asked for");
  // 書き出しは確保済みバッファをそのまま転送し、有効長だけ添える。
  // 長さぶんのコピーをもう一本作ると、長い録音で端末の空きを二倍食う。
  assert.equal(typeof recorded.sampleCount, "number");
  const samples = new Float32Array(recorded.samples, 0, recorded.sampleCount);
  assert.equal(recorded.sampleRate, SAMPLE_RATE);
  // filter を通す前の生 PCM がそのまま返ること。加工すると再現性が壊れる。
  assert.equal(samples.length, pcm.length);
  for (let i = 0; i < pcm.length; i += 997) assert.equal(samples[i], pcm[i]);
  // 録音先頭のストリーム位置。これが無いと後から WAV と take を突き合わせられない。
  assert.equal(recorded.startSampleIndex, 0);
});

test("the recording reports where in the stream it started", async () => {
  // 録音を途中から始めた場合、その位置がイベントの timestamp_ms と同じ原点で返ること。
  // ここが壊れると、収録済みの録音が全部突き合わせ不能になる。
  const fromWorker = [];
  const worker = createWorkerFromSource((event) => fromWorker.push(event.data));

  worker.postMessage({
    type: "init",
    sampleRate: SAMPLE_RATE,
    enginePath: "/pitch-engine.js",
    emitObservations: false,
    options: { calibrationMs: 0 }
  });
  await flush();
  await flush();

  const pcm = renderNotes([{ startMs: 100, durationMs: 300, frequency: noteToFrequency("E4") }]);
  const startAt = 128 * 20;
  for (let offset = 0; offset < pcm.length; offset += 128) {
    if (offset === startAt) {
      worker.postMessage({ type: "record", enabled: true, maxSeconds: 5 });
      await flush();
    }
    const block = pcm.slice(offset, Math.min(pcm.length, offset + 128));
    worker.postMessage({ type: "pcm", startSampleIndex: offset, samples: block.buffer });
    await flush();
  }
  worker.postMessage({ type: "export" });
  await flush();
  await flush();

  const recorded = fromWorker.find((e) => e.type === "recording");
  assert.equal(recorded.startSampleIndex, startAt);
  assert.equal(recorded.sampleCount, pcm.length - startAt);
  const samples = new Float32Array(recorded.samples, 0, recorded.sampleCount);
  assert.equal(samples[0], pcm[startAt]);
});

// ---- 3. detector の capability 分岐 ----

function createBrowser({ audioWorklet = "ok", worker = "ok" } = {}) {
  const harness = {
    timeFrame: makeSilence(),
    spectrum: makeSpectrum([]),
    clock: 1000,
    pendingRaf: null,
    rafId: 0,
    workletNodes: [],
    workers: [],
    fromWorker: []
  };

  class FakeNode {
    constructor(context) {
      this.context = context;
      this.frequency = { value: 0 };
      this.Q = { value: 0 };
      this.gain = { value: 1 };
    }
    connect() {}
    disconnect() {}
  }

  class FakeAnalyser extends FakeNode {
    constructor(context) {
      super(context);
      this._fftSize = 4096;
      this.smoothingTimeConstant = 0;
    }
    set fftSize(value) { this._fftSize = value; }
    get fftSize() { return this._fftSize; }
    get frequencyBinCount() { return this._fftSize / 2; }
    getFloatTimeDomainData(target) { target.set(harness.timeFrame.subarray(0, target.length)); }
    getFloatFrequencyData(target) { target.set(harness.spectrum.subarray(0, target.length)); }
    getByteFrequencyData(target) { target.fill(0); }
  }

  const registered = audioWorklet === "ok" ? loadWorklet() : new Map();

  class FakeAudioContext {
    constructor() {
      this.sampleRate = SAMPLE_RATE;
      this.state = "running";
      this.destination = new FakeNode(this);
      if (audioWorklet !== "absent") {
        this.audioWorklet = {
          addModule: (url) => (audioWorklet === "ok"
            ? Promise.resolve()
            : Promise.reject(new Error("failed to load " + url)))
        };
      }
    }
    createBiquadFilter() { return new FakeNode(this); }
    createAnalyser() { return new FakeAnalyser(this); }
    createGain() { return new FakeNode(this); }
    createMediaStreamSource() { return new FakeNode(this); }
    resume() { this.state = "running"; return Promise.resolve(); }
    close() { this.state = "closed"; return Promise.resolve(); }
  }

  class FakeAudioWorkletNode extends FakeNode {
    constructor(context, name, options) {
      super(context);
      const Processor = registered.get(name);
      if (!Processor) throw new Error("unknown AudioWorkletProcessor: " + name);
      this.processor = new Processor(options);
      this.port = this.processor.outsidePort;
      harness.workletNodes.push(this);
    }
    // 音声 render thread の代わりに、テストから 128 サンプルずつ回す。
    render(pcm) {
      for (let offset = 0; offset + 128 <= pcm.length; offset += 128) {
        this.processor.process([[pcm.subarray(offset, offset + 128)]], [[new Float32Array(128)]], {});
      }
    }
  }

  const sandbox = {
    console,
    Promise,
    setTimeout,
    clearTimeout,
    setImmediate,
    Float32Array,
    Uint8Array,
    ArrayBuffer,
    Math,
    JSON,
    Date,
    Set,
    Map,
    Number,
    Object,
    Error,
    String,
    localStorage: { getItem() { return null; }, setItem() {} },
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

  const windowObject = {
    isSecureContext: true,
    location: { hostname: "localhost" },
    AudioContext: FakeAudioContext,
    MessageChannel: function () { return createPortPair(); }
  };
  if (audioWorklet !== "absent") windowObject.AudioWorkletNode = FakeAudioWorkletNode;
  if (worker !== "absent") {
    windowObject.Worker = function () {
      const instance = createWorkerFromSource((event) => {
        harness.fromWorker.push(event.data);
        if (instance.onmessage) instance.onmessage(event);
      });
      instance.onmessage = null;
      instance.onerror = null;
      harness.workers.push(instance);
      return instance;
    };
  }

  sandbox.window = windowObject;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(ENGINE_SOURCE, context, { filename: "pitch-engine.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "detector.js"), "utf8"), context, { filename: "detector.js" });

  harness.window = windowObject;
  harness.detector = windowObject.onkanPitchDetector;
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

async function settle(times = 40) {
  for (let i = 0; i < times; i += 1) await flush();
}

test("a capable browser reaches full two-stage mode and emits attack before pitch", async () => {
  const harness = createBrowser();
  const detector = harness.detector;

  const attacks = [];
  const terminals = [];
  const answers = [];
  detector.onAttack((event) => attacks.push(event));
  detector.onPitch((event) => terminals.push(event));
  detector.onDetection((event) => answers.push(event));

  const ready = detector.init();
  await settle();
  harness.drive(900);
  await ready;

  assert.equal(detector.getCapability().mode, "full");
  assert.equal(detector.getCapability().twoStage, true);
  assert.equal(detector.getCapability().timingKpiAvailable, true);

  const pcm = renderNotes([{ startMs: 200, durationMs: 600, frequency: noteToFrequency("C4") }]);
  harness.workletNodes[0].render(pcm);
  await settle(400);

  assert.equal(attacks.length, 1);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].attack_id, attacks[0].attack_id);
  assert.equal(terminals[0].status, "resolved");
  assert.equal(terminals[0].raw_note, "C4");
  assert.ok(terminals[0].latency_ms <= 250);

  // canonical pitch から legacy noteon を一度だけ派生させる。二重回答にしない。
  assert.equal(answers.length, 1);
  assert.equal(answers[0].note, "C4");
  assert.equal(answers[0].retrigger, false);
});

test("full mode detection does not need a single animation frame", async () => {
  const harness = createBrowser();
  const detector = harness.detector;

  const attacks = [];
  const terminals = [];
  detector.onAttack((event) => attacks.push(event));
  detector.onPitch((event) => terminals.push(event));

  const ready = detector.init();
  await settle();
  harness.drive(900);
  await ready;

  // ここから先は rAF を一度も回さない。描画が完全に止まっていても検出は進む。
  harness.pendingRaf = null;
  const pcm = renderNotes([{ startMs: 200, durationMs: 600, frequency: noteToFrequency("A4") }]);
  harness.workletNodes[0].render(pcm);
  await settle(400);

  assert.equal(attacks.length, 1);
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].raw_note, "A4");
});

test("a browser without AudioWorklet falls back to legacy_pitch_only with a stated reason", async () => {
  const harness = createBrowser({ audioWorklet: "absent" });
  const detector = harness.detector;

  const attacks = [];
  detector.onAttack((event) => attacks.push(event));

  const ready = detector.init();
  await settle();
  harness.drive(900);
  await ready;

  const capability = detector.getCapability();
  assert.equal(capability.mode, "legacy_pitch_only");
  assert.equal(capability.twoStage, false);
  assert.equal(capability.timingKpiAvailable, false);
  assert.equal(capability.reason, "feature_unavailable");
  assert.match(capability.message, /二段階検出/);
  assert.equal(attacks.length, 0, "legacy_pitch_only must never produce attacks");
});

test("a failed worklet module load is reported, not silently downgraded", async () => {
  const harness = createBrowser({ audioWorklet: "module_error" });
  const detector = harness.detector;

  const ready = detector.init();
  await settle();
  harness.drive(900);
  await ready;

  const capability = detector.getCapability();
  assert.equal(capability.mode, "legacy_pitch_only");
  assert.equal(capability.reason, "worklet_module_failed");
  assert.match(capability.message, /onset-worklet\.js/);
});

test("legacy_pitch_only still answers from the rAF-driven engine", async () => {
  const harness = createBrowser({ worker: "absent" });
  const detector = harness.detector;

  const answers = [];
  detector.onDetection((event) => answers.push(event));

  const ready = detector.init();
  await settle();
  harness.drive(900);
  await ready;

  assert.equal(detector.getCapability().mode, "legacy_pitch_only");

  const { makeTone, makeHarmonicSpectrum } = require("./helpers/tone.js");
  const c4 = noteToFrequency("C4");
  harness.timeFrame = makeTone(c4);
  harness.spectrum = makeHarmonicSpectrum(c4);
  harness.drive(400);

  assert.ok(answers.length >= 1, "the legacy path must keep answering");
  assert.equal(answers[0].note, "C4");
});

test("recording is only offered where the two-stage worker exists", async () => {
  const legacy = createBrowser({ audioWorklet: "absent" });
  const ready = legacy.detector.init();
  await settle();
  legacy.drive(900);
  await ready;

  assert.equal(legacy.detector.startRecording(), false);
  assert.equal(await legacy.detector.stopRecording(), null);
});
