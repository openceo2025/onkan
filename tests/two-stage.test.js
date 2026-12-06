"use strict";

// T-605: attack (第1段) と terminal pitch (第2段) の二段階検出。
//
// ここで固定するのは次の4点。
//  1. attack が音の立ち上がりの近くで、1 打鍵につき 1 回だけ出ること。
//  2. terminal pitch が同じ attack_id で、締切 (pitchDecisionDeadlineMs) 以内に必ず 1 回出ること。
//  3. 同じ PCM なら chunk の切り方によらず同じイベント列になること。
//  4. 第1段が第2段の結果を先取りせず、第2段が attack 無しに音名を確定させないこと。

const test = require("node:test");
const assert = require("node:assert/strict");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const {
  SAMPLE_RATE,
  noteToFrequency,
  frequencyToNote,
  renderNotes,
  renderNoiseBurst,
  irregularChunks,
  fixedChunks
} = require("./helpers/tone.js");

const DEFAULTS = OnkanPitchEngine.__test.defaults;
// 締切は「締切 + 一度だけの延長」が上限。延長は答えが出かけている打鍵にしか掛からない。
const DEADLINE_BOUND_MS = DEFAULTS.pitchDecisionDeadlineMs + (DEFAULTS.pitchDeadlineExtensionMs || 0);

function runProcessor(pcm, {
  sampleRate = SAMPLE_RATE,
  chunks = null,
  options = {},
  twoStage = true,
  emitObservations = false
} = {}) {
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate,
    twoStage,
    emitObservations,
    // 校正待ちを外して、テスト用 PCM の先頭から状態機械を動かす。
    calibrationMs: 0,
    onEvent: (event) => events.push(event),
    ...options
  });
  const blocks = chunks || [pcm];
  let index = 0;
  for (const block of blocks) {
    processor.pushSamples(block, index);
    index += block.length;
  }
  processor.flush();
  return { events, processor };
}

const attacks = (events) => events.filter((e) => e.type === "attack");
const pitches = (events) => events.filter((e) => e.type === "pitch");

// ---- 1. attack ----

test("each keystroke produces exactly one attack near its onset", () => {
  const c4 = noteToFrequency("C4");
  const e4 = noteToFrequency("E4");
  const pcm = renderNotes([
    { startMs: 300, durationMs: 500, frequency: c4 },
    { startMs: 1000, durationMs: 500, frequency: e4 }
  ]);

  const { events } = runProcessor(pcm);
  const found = attacks(events);

  assert.equal(found.length, 2, "one attack per keystroke");
  assert.ok(Math.abs(found[0].timestamp_ms - 300) <= 40, `first attack at ${found[0].timestamp_ms}ms`);
  assert.ok(Math.abs(found[1].timestamp_ms - 1000) <= 40, `second attack at ${found[1].timestamp_ms}ms`);
  assert.deepEqual(found.map((a) => a.attack_id), [1, 2]);
});

test("the attack stage reports no note name of its own", () => {
  const pcm = renderNotes([{ startMs: 250, durationMs: 400, frequency: noteToFrequency("G4") }]);
  const { events } = runProcessor(pcm);
  const attack = attacks(events)[0];

  assert.ok(attack);
  // 第1段が音名を持つと、二段階に分けた意味が消えて UX の分離も崩れる。
  assert.equal(attack.note, undefined);
  assert.equal(attack.rawMidi, undefined);
  assert.equal(attack.frequency, undefined);
});

test("a sustained note does not keep re-firing the attack stage", () => {
  const pcm = renderNotes([
    { startMs: 200, durationMs: 1500, frequency: noteToFrequency("A4"), decayMs: 4000 }
  ]);
  const { events } = runProcessor(pcm);

  assert.equal(attacks(events).length, 1);
});

test("repeated strikes of the same note stay separate attacks", () => {
  const a4 = noteToFrequency("A4");
  const pcm = renderNotes([
    { startMs: 200, durationMs: 180, frequency: a4, decayMs: 130 },
    { startMs: 420, durationMs: 180, frequency: a4, decayMs: 130 },
    { startMs: 640, durationMs: 180, frequency: a4, decayMs: 130 }
  ]);
  const { events } = runProcessor(pcm);

  assert.equal(attacks(events).length, 3);
});

// ---- 2. terminal pitch ----

test("every attack gets exactly one terminal pitch inside the decision deadline", () => {
  const pcm = renderNotes([
    { startMs: 300, durationMs: 600, frequency: noteToFrequency("C4") },
    { startMs: 1100, durationMs: 600, frequency: noteToFrequency("F4") }
  ]);
  const { events } = runProcessor(pcm);
  const found = attacks(events);
  const terminals = pitches(events);

  assert.equal(terminals.length, found.length);
  for (const attack of found) {
    const matching = terminals.filter((p) => p.attack_id === attack.attack_id);
    assert.equal(matching.length, 1, `attack ${attack.attack_id} needs exactly one terminal pitch`);
    assert.ok(
      matching[0].latencyMs <= DEADLINE_BOUND_MS,
      `terminal latency ${matching[0].latencyMs}ms must not exceed the ${DEADLINE_BOUND_MS}ms deadline`
    );
  }
});

test("the terminal pitch names the note that was actually played", () => {
  const pcm = renderNotes([
    { startMs: 300, durationMs: 700, frequency: noteToFrequency("C4") },
    { startMs: 1200, durationMs: 700, frequency: noteToFrequency("E4") },
    { startMs: 2100, durationMs: 700, frequency: noteToFrequency("G4") }
  ]);
  const { events } = runProcessor(pcm);
  const resolved = pitches(events).filter((p) => p.status === "resolved");

  assert.deepEqual(resolved.map((p) => p.rawNote), ["C4", "E4", "G4"]);
  for (const p of resolved) {
    assert.equal(frequencyToNote(p.frequency), p.rawNote);
    assert.equal(p.rawInTargetRange, true);
  }
});

test("an attack always precedes its own terminal pitch", () => {
  const pcm = renderNotes([
    { startMs: 250, durationMs: 400, frequency: noteToFrequency("D4") },
    { startMs: 800, durationMs: 400, frequency: noteToFrequency("B4") }
  ]);
  const { events } = runProcessor(pcm);
  const ordered = events.filter((e) => e.type === "attack" || e.type === "pitch");

  const seen = new Set();
  for (const event of ordered) {
    if (event.type === "attack") {
      seen.add(event.attack_id);
    } else {
      assert.ok(seen.has(event.attack_id), `pitch for ${event.attack_id} arrived before its attack`);
      assert.ok(event.timestamp_ms >= event.attack_timestamp_ms);
    }
  }
});

test("a pitchless noise burst resolves as timeout instead of a guessed note", () => {
  const pcm = renderNoiseBurst({});
  const { events } = runProcessor(pcm);
  const terminals = pitches(events);

  for (const terminal of terminals) {
    assert.notEqual(terminal.status, "resolved");
    assert.equal(terminal.rawNote, null);
    assert.equal(terminal.legacyType, null);
  }
});

test("a clipped attack is rejected and never derives a legacy note-on", () => {
  const pcm = renderNotes([
    { startMs: 300, durationMs: 600, frequency: noteToFrequency("C4"), amplitude: 6 }
  ]);
  const { events } = runProcessor(pcm);
  const terminals = pitches(events);

  assert.ok(terminals.length >= 1);
  for (const terminal of terminals) {
    assert.equal(terminal.status, "rejected");
    assert.equal(terminal.rejectReason, "clipped");
    assert.equal(terminal.legacyType, null);
  }
});

test("the same note struck twice derives note-on then retrigger exactly once each", () => {
  const c4 = noteToFrequency("C4");
  const pcm = renderNotes([
    { startMs: 300, durationMs: 500, frequency: c4, decayMs: 380 },
    { startMs: 1000, durationMs: 500, frequency: c4, decayMs: 380 }
  ]);
  const { events } = runProcessor(pcm);
  const resolved = pitches(events).filter((p) => p.status === "resolved");

  assert.equal(resolved.length, 2);
  assert.equal(resolved[0].legacyType, "noteon");
  assert.ok(["noteon", "retrigger"].includes(resolved[1].legacyType));
});

// ---- 3. chunk 境界不変性 ----

function eventSignature(events) {
  return JSON.stringify(events.map((event) => {
    const copy = { ...event };
    // 数値は sample index 由来なので丸め誤差は入らないが、
    // 浮動小数の表現差だけで落ちないよう桁を揃える。
    for (const key of Object.keys(copy)) {
      if (typeof copy[key] === "number") copy[key] = Number(copy[key].toFixed(6));
    }
    return copy;
  }));
}

test("the same PCM yields the same two-stage events for any chunk boundary", () => {
  const pcm = renderNotes([
    { startMs: 250, durationMs: 500, frequency: noteToFrequency("C4") },
    { startMs: 900, durationMs: 500, frequency: noteToFrequency("A4") }
  ]);

  const whole = eventSignature(runProcessor(pcm).events);
  for (const size of [128, 441, 4096]) {
    assert.equal(
      eventSignature(runProcessor(pcm, { chunks: fixedChunks(pcm, size) }).events),
      whole,
      `chunk size ${size} changed the event stream`
    );
  }
  assert.equal(
    eventSignature(runProcessor(pcm, { chunks: irregularChunks(pcm) }).events),
    whole,
    "irregular chunk sizes changed the event stream"
  );
});

test("observations are also chunk-boundary invariant", () => {
  const pcm = renderNotes([{ startMs: 200, durationMs: 500, frequency: noteToFrequency("E4") }]);

  const whole = eventSignature(runProcessor(pcm, { emitObservations: true }).events);
  const split = eventSignature(
    runProcessor(pcm, { emitObservations: true, chunks: fixedChunks(pcm, 441) }).events
  );
  assert.equal(split, whole);
});

test("pushSamples rejects a gap or an overlap instead of silently realigning", () => {
  const pcm = renderNotes([{ startMs: 100, durationMs: 200, frequency: noteToFrequency("C4") }]);
  const processor = OnkanPitchEngine.createProcessor({ sampleRate: SAMPLE_RATE, twoStage: true });

  processor.pushSamples(pcm.subarray(0, 1000), 0);
  assert.throws(() => processor.pushSamples(pcm.subarray(1200, 2000), 1200), /sample gap/);
  assert.throws(() => processor.pushSamples(pcm.subarray(500, 1500), 500), /sample overlap/);
});

// ---- 4. 段の分離 ----

test("the T-604 processor stays single-stage until two-stage mode is asked for", () => {
  const pcm = renderNotes([{ startMs: 300, durationMs: 500, frequency: noteToFrequency("C4") }]);
  const { events } = runProcessor(pcm, { twoStage: false, emitObservations: true });

  assert.equal(attacks(events).length, 0);
  assert.equal(pitches(events).length, 0);
  assert.ok(events.some((e) => e.type === "pitch_observation"));
});

test("the deadline is measured from the attack, not from the frame that resolved it", () => {
  const pcm = renderNotes([{ startMs: 300, durationMs: 900, frequency: noteToFrequency("C4") }]);
  const { events } = runProcessor(pcm);
  const attack = attacks(events)[0];
  const terminal = pitches(events)[0];

  assert.equal(terminal.attack_timestamp_ms, attack.timestamp_ms);
  assert.equal(
    Number((terminal.timestamp_ms - terminal.attack_timestamp_ms).toFixed(6)),
    Number(terminal.latencyMs.toFixed(6))
  );
});

test("48 kHz input keeps the same deadline in milliseconds", () => {
  const sampleRate = 48000;
  const pcm = renderNotes(
    [{ startMs: 300, durationMs: 700, frequency: noteToFrequency("C4") }],
    { sampleRate }
  );
  const { events } = runProcessor(pcm, { sampleRate });
  const terminals = pitches(events);

  assert.ok(terminals.length >= 1);
  for (const terminal of terminals) {
    assert.ok(terminal.latencyMs <= DEADLINE_BOUND_MS);
  }
  assert.equal(terminals[0].rawNote, "C4");
});
