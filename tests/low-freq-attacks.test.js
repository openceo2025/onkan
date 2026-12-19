"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("../scripts/run_pitch_corpus.js");
const fixture = require("./fixtures/pitch/low-freq-attacks.js");

const decoded = decodeWav(fs.readFileSync(path.join(__dirname, "fixtures", "pitch", fixture.file)));

/** 1 箇所ぶんを流して attack を数える。clip は前後を切ってあるので個別に流す。 */
function attacksIn(item, options) {
  const from = item.index * fixture.clip_samples;
  const clip = decoded.samples.subarray(from, from + fixture.clip_samples);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: decoded.sampleRate,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    onEvent: (event) => { if (event.type === "attack") events.push(event); }
  });
  const chunk = 4096;
  for (let offset = 0; offset < clip.length; offset += chunk) {
    processor.pushSamples(clip.subarray(offset, Math.min(offset + chunk, clip.length)), offset);
  }
  processor.flush();
  return events;
}

function clipsWithAttack(kind, options) {
  return fixture.items
    .filter((item) => item.kind === kind)
    .filter((item) => attacksIn(item, options).length > 0)
    .length;
}

function countOf(kind) {
  return fixture.items.filter((item) => item.kind === kind).length;
}

test("the two devices really did hear the same room", () => {
  // ずれを総当たりで探して一致が最大になる位置を採っている。
  // 山が偶然の水準と変わらないなら、この素材の corroborated / device_only は
  // 二つの群ではなく、ただの乱数である。
  assert.ok(
    fixture.matched >= fixture.chance_level * 3,
    `corroboration must beat chance: matched=${fixture.matched} chance=${fixture.chance_level}`
  );
  assert.ok(fixture.matched / fixture.witness_attacks >= 0.8,
    `most witness attacks should be corroborated, got ${fixture.matched}/${fixture.witness_attacks}`);
});

test("a low-frequency rumble the second device never heard is not an attack", () => {
  // 静かな部屋の無音でも attack は出る。ただしその大半は 2 台に同時に出る＝
  // 部屋で実際に鳴った音であり、検出器の誤りではない。片方にしか出ない分だけが
  // 端末側の低域うなりで、生の帯域では 20-120Hz にエネルギーの半分を置いていた。
  const deviceOnly = clipsWithAttack("device_only");
  assert.ok(
    deviceOnly <= 7,
    `device-only rumble should mostly be rejected: ${deviceOnly} of ${countOf("device_only")} clips still fired`
  );
});

test("a sound both devices heard is still an attack", () => {
  // 落としてよいのは端末固有の分だけである。部屋で鳴った音まで落とすなら、
  // それは弱い打鍵も落とす設定であり、取引として成立していない。
  const corroborated = clipsWithAttack("corroborated");
  assert.equal(
    corroborated, countOf("corroborated"),
    `corroborated room sounds must survive: ${corroborated} of ${countOf("corroborated")}`
  );
});

test("the low-frequency fixture still bites when the rejection is removed", () => {
  // 材料が易しくなっていないことの確認。棄却を外せば全ての clip で attack が出る。
  // ここが減ったら素材が古びているので取り直す。
  const unguarded = clipsWithAttack("device_only", { attackLowFreqRejectDb: Number.POSITIVE_INFINITY });
  assert.equal(
    unguarded, countOf("device_only"),
    `the fixture must remain sensitive: unguarded=${unguarded} of ${countOf("device_only")}`
  );
});
