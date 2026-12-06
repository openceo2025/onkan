"use strict";

/*
 * 音の変わり目からの attack（レガート）。
 *
 * 第1段は音量の立ち上がりしか見ないので、前の音が鳴り終わらないうちに次を弾くと
 * attack が立たず、その音は第2段へ届かない。連続観測の状態機械が新しい音名を確定したら、
 * それを attack として第2段へ回す。ここではその入口が
 *   - レガートの音を拾うこと
 *   - 押さえているだけの音・物音・状態機械の追いつきからは何も出さないこと
 *   - 前から鳴っていた音を新しい音として答えないこと
 *   - attack を新しい音が鳴り始めた位置に置き、重なりの最中の見かけの音で確定しないこと
 * を固定する。期待音は検出器へ渡さない。実音での確認は tests/legato-melody.test.js。
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const tone = require("./helpers/tone.js");

const SR = 48000;

function run(pcm, options, chunks) {
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: SR,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { if (event.type === "attack" || event.type === "pitch") events.push(event); }
  });
  let offset = 0;
  for (const chunk of chunks || tone.fixedChunks(pcm, 4096)) {
    processor.pushSamples(chunk, offset);
    offset += chunk.length;
  }
  processor.flush();
  return events;
}

function answers(events) {
  return events.filter((e) => e.type === "pitch" && e.status === "resolved" && e.rawInTargetRange)
    .map((e) => ({ note: e.rawNote, source: e.attackSource, at: e.timestamp_ms, attackAt: e.attack_timestamp_ms }));
}

/**
 * 伸びる音色（減衰しない）でつないだ旋律。次の音は前の音と 100ms 重なり、
 * 同じ大きさでゆっくり立ち上がるので、音量はほとんど上がらない。
 */
function legato(notes, options) {
  const opts = options || {};
  const ioi = opts.ioiMs || 700;
  const overlap = opts.overlapMs === undefined ? 100 : opts.overlapMs;
  return tone.renderNotes(notes.map((name, index) => ({
    startMs: 1500 + index * ioi,
    durationMs: index === notes.length - 1 ? 900 : ioi + overlap,
    frequency: tone.noteToFrequency(name),
    amplitude: 0.12,
    attackMs: 35,
    decayMs: 20000
  })), { sampleRate: SR, totalMs: 1500 + notes.length * ioi + 1200 });
}

test("a legato note with no rise in level is still answered", () => {
  const pcm = legato(["C4", "E4", "G4", "D4"]);
  const heard = answers(run(pcm));
  assert.deepEqual(heard.map((a) => a.note), ["C4", "E4", "G4", "D4"]);
  // 最初の音は音量の attack、続く音は変わり目からの attack で届く。
  assert.equal(heard[0].source, "energy");
  assert.ok(heard.slice(1).every((a) => a.source === "pitch_change"), JSON.stringify(heard));
  // 発音から答えまで。状態機械の確定を待つぶん音量の attack より遅いが、300ms を超えない。
  heard.slice(1).forEach((a, index) => {
    const onset = 1500 + (index + 1) * 700;
    assert.ok(a.at - onset > 0 && a.at - onset <= 300, `${a.note} answered ${Math.round(a.at - onset)}ms after its onset`);
  });
});

test("a pitch-change attack is placed at the onset of the new note", () => {
  // 状態機械が確定するのは発音の 200ms 以上あとだが、attack は発音の位置へ置く。
  const events = run(legato(["C4", "E4", "G4", "D4"]));
  const placed = events.filter((e) => e.type === "attack" && e.source === "pitch_change")
    .map((e, index) => Math.round(e.timestamp_ms - (1500 + (index + 1) * 700)));
  assert.equal(placed.length, 3);
  for (const offset of placed) assert.ok(Math.abs(offset) <= 40, `placed ${offset}ms from the onset`);
});

test("two overlapping notes are not confirmed as the low note they seem to share", () => {
  // C4 と G4 が重なっているあいだ、混ざった音は 2 音に共通の周期（C3）を持つ。
  // そこで C3 として確定すると attack が終わり、重なりが解けた後の G4 を答えられない。
  const events = run(legato(["C4", "G4", "C4", "F4"]));
  const resolved = events.filter((e) => e.type === "pitch" && e.status === "resolved");
  assert.ok(resolved.every((e) => e.rawInTargetRange), JSON.stringify(resolved.map((e) => e.rawNote)));
  assert.deepEqual(answers(events).map((a) => a.note), ["C4", "G4", "C4", "F4"]);
});

test("an answer outside the accepted range does not open the pitch-change entry", () => {
  // 入口を開くのは「答えになる音」を受理したときだけ。音域外の確定（部屋の低いうなりを
  // 掴んだ場合など）で開くと、物音しか無い部屋でも変わり目からの attack が立つ。
  const events = run(legato(["A3", "E4", "G4"]));
  const resolved = events.filter((e) => e.type === "pitch" && e.status === "resolved");
  assert.deepEqual(resolved.map((e) => e.rawNote), ["A3"]);
  assert.equal(resolved[0].rawInTargetRange, false);
  assert.equal(events.filter((e) => e.type === "attack" && e.source === "pitch_change").length, 0);
});

test("without the pitch-change entry the same legato notes are never heard", () => {
  // 直した穴そのもの。入口を閉じると、最初の 1 音しか答えにならない。
  const pcm = legato(["C4", "E4", "G4", "D4"]);
  const heard = answers(run(pcm, { pitchChangeAttackWindowMs: 0 }));
  assert.deepEqual(heard.map((a) => a.note), ["C4"]);
});

test("every pitch-change attack still gets exactly one terminal pitch", () => {
  const events = run(legato(["C4", "E4", "G4", "D4", "F4", "A4"]));
  const attacks = events.filter((e) => e.type === "attack");
  const terminals = events.filter((e) => e.type === "pitch");
  assert.ok(attacks.some((a) => a.source === "pitch_change"));
  for (const attack of attacks) {
    const mine = terminals.filter((t) => t.attack_id === attack.attack_id);
    assert.equal(mine.length, 1, `attack ${attack.attack_id} (${attack.source})`);
    assert.equal(mine[0].attackSource, attack.source);
    assert.ok(events.indexOf(attack) < events.indexOf(mine[0]), "the attack precedes its terminal");
  }
});

test("a key that is simply held down produces one answer, not a second one", () => {
  // 揺れのある伸びる音。状態機械が手放して掴み直しても、同じ音にもう一度答えない。
  const length = Math.round(5.5 * SR);
  const pcm = tone.renderNotes([], { sampleRate: SR, totalMs: 5500 });
  const f = tone.noteToFrequency("E4");
  for (let i = Math.round(1.5 * SR); i < Math.round(5.0 * SR) && i < length; i += 1) {
    const t = (i - 1.5 * SR) / SR;
    const swell = 0.6 + 0.4 * Math.cos(2 * Math.PI * 1.3 * t);
    const attack = Math.min(1, t / 0.004);
    pcm[i] += 0.14 * attack * swell * (Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(2 * Math.PI * 2 * f * t) +
      0.25 * Math.sin(2 * Math.PI * 3 * f * t));
  }
  const events = run(pcm);
  const heard = answers(events);
  assert.ok(heard.length >= 1 && heard.every((a) => a.note === "E4"), JSON.stringify(heard));
  assert.equal(heard.filter((a) => a.source === "pitch_change").length, 0,
    "a held note must not be answered again through the pitch-change entry");
});

test("the tracker catching up with an accepted note does not raise a second attack", () => {
  // 起動直後は状態機械が校正中で、第2段より数百 ms 遅れて同じ音を確定する。
  const pcm = tone.renderNotes([
    { startMs: 500, durationMs: 1200, frequency: tone.noteToFrequency("C4"), amplitude: 0.24 }
  ], { sampleRate: SR });
  const events = run(pcm);
  const attacks = events.filter((e) => e.type === "attack");
  assert.equal(attacks.length, 1);
  assert.equal(attacks[0].source, "energy");
});

test("noise alone never opens the pitch-change entry", () => {
  // 入口は、第2段が音を受理した直後の演奏の最中にしか開かない。
  const pcm = tone.renderNoiseBurst({ sampleRate: SR, totalMs: 4000, startMs: 1500, durationMs: 1500, amplitude: 0.1 });
  const events = run(pcm);
  assert.equal(events.filter((e) => e.type === "attack" && e.source === "pitch_change").length, 0);
  assert.equal(answers(events).length, 0);
});

test("a note that was already sounding is not answered as the new note", () => {
  // D4 を伸ばしたまま D5 を重ねる（ペダル）。D5 の成分は D4 の偶数次倍音の位置に立つので、
  // 混ざった音は D4 にも聞こえる。新しく鳴ったのは D5 であって、D4 をもう一度答えてはならない。
  const d4 = tone.noteToFrequency("D4");
  const pcm = tone.renderNotes([
    { startMs: 1500, durationMs: 2600, frequency: d4, amplitude: 0.12, attackMs: 35, decayMs: 20000 },
    { startMs: 2400, durationMs: 1700, frequency: d4 * 2, amplitude: 0.12, attackMs: 35, decayMs: 20000 }
  ], { sampleRate: SR, totalMs: 4800 });
  const heard = answers(run(pcm));
  assert.equal(heard[0].note, "D4");
  assert.equal(heard.filter((a) => a.note === "D4").length, 1, JSON.stringify(heard));
  assert.ok(heard.slice(1).every((a) => a.note === "D5"), JSON.stringify(heard));
});

test("pitch-change attacks are the same for any chunk boundary", () => {
  const pcm = legato(["C4", "E4", "G4", "D4"]);
  const strip = (events) => events.map((e) => [e.type, e.attack_id, e.source || e.attackSource, e.sample_index,
    e.status || null, e.rawNote || null]);
  const whole = strip(run(pcm));
  assert.deepEqual(strip(run(pcm, {}, tone.fixedChunks(pcm, 128))), whole);
  assert.deepEqual(strip(run(pcm, {}, tone.irregularChunks(pcm))), whole);
});
