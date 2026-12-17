"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { OnkanPitchEngine: engine } = require("../pitch-engine");
const { ONSET, timbres, take, detect, answers, negatives, repeatTake, scoreRepeats } = require("../scripts/bench_capture_rates");

test("low-rate microphone frames can actually resolve pitches before the existing deadline", () => {
  for (const rate of [8000, 16000, 22050, 24000, 32000]) {
    for (const [midi, timbre] of [[60, timbres[0]], [69, timbres[1]], [76, timbres[2]]]) {
      const out = detect(engine, rate, take(rate, midi, timbre));
      assert.deepEqual(answers(out).map(e => e.rawMidi), [midi], rate + " Hz");
      assert.equal(out.pitches.length, out.attacks.length);
      assert.ok(out.pitches[0].timestamp_ms - ONSET < 155, "must not spend the whole deadline waiting for samples");
      assert.equal(out.pitches[0].sample_index / rate * 1000, out.pitches[0].timestamp_ms);
    }
  }
});

test("low-rate octaves and short noise do not fold into classroom answers; repeats remain separate", () => {
  for (const rate of [8000, 16000, 24000]) {
    const quietOrNoise = negatives(rate);
    for (const midi of [48, 59, 77, 84]) quietOrNoise.push(take(rate, midi));
    for (const pcm of quietOrNoise) assert.deepEqual(answers(detect(engine, rate, pcm)), []);
    const pcm = repeatTake(rate);
    const regular = detect(engine, rate, pcm);
    assert.deepEqual(regular, detect(engine, rate, pcm, 731), "event sample indices must not depend on transport blocks");
    assert.deepEqual(scoreRepeats(regular), { exact: 8, extra: 0, total: 8 });
  }
});

test("capture rail clipping cannot be hidden by the high-pass/low-pass filters", () => {
  // ADC saturates on one side. High-pass filtering removes the offset but
  // cannot undo the distortion. The matching clean/off-centre control must pass.
  for (const rate of [16000, 44100, 48000]) {
    for (const polarity of [-1, 1]) {
      const original = take(rate, 69);
      const control = original.map(v => polarity * .7 + v * 1.2);
      const railed = original.map(v => Math.max(-1, Math.min(1, polarity * .82 + v * 2.3)));
      assert.ok(railed.some(v => Math.abs(v) === 1), "fixture must actually hit a rail");
      assert.deepEqual(answers(detect(engine, rate, control)).map(e => e.rawMidi), [69]);
      const r = detect(engine, rate, railed);
      assert.equal(answers(r).length, 0);
      assert.ok(r.pitches.some(e => e.rejectReason === "clipped"), "explain why it was not scored");
    }
  }
});

test("a clean loud strike with headroom isn't clipped by a floating-point filter's overshoot", () => {
  for (const rate of [16000, 44100, 48000]) {
    const s = take(rate, 60);
    const peak = s.reduce((max, x) => Math.max(max, Math.abs(x)), 0);
    const clean = s.map(x => .97 * x / peak);
    assert.ok(clean.every(x => Math.abs(x) < .971));
    assert.deepEqual(answers(detect(engine, rate, clean)).map(e => e.rawMidi), [60]);
  }
});
