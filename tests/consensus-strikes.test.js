"use strict";

/*
 * 「合意による受理」を実録音で固定する。
 *
 * 弱い打鍵や減衰の速い音色では、推定周波数は格子の真上に居続けるのに、候補の差が
 * 窓ごとに閾値を行き来して、連続を要求する規則では締切へ落ちていた。1 位の候補が
 * 同じ高さに居続けたことを根拠に受理する経路を足したので、
 *   - その経路が実録音の打鍵を拾い続けること（切ると拾えなくなること）
 *   - 拾い方が誤答を生まないこと
 *   - 経路に付けた 2 つの守りが、外すと実際に破れる箇所を守っていること
 * を確かめる。材料は scripts/build_consensus_fixture.js が作る。
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("../scripts/run_pitch_corpus.js");
const fixture = require("./fixtures/pitch/consensus-strikes.js");

const audio = decodeWav(fs.readFileSync(path.join(__dirname, "fixtures", "pitch", fixture.file)));

/**
 * 抜粋 1 つを流し、抜粋の基準位置の近くで立った attack の terminal を返す。
 *
 * 抜粋は「すでに動いているセッションの途中」なので校正は省き、雑音床は静かな部屋で
 * 落ち着いた値から始める。既定の初期値のままだと、前置きに音が鳴り続けている抜粋では
 * 床が下がる機会が無く、実際のセッションでは通っていたゲートを通らなくなる。
 */
function terminals(item, options) {
  const from = item.index * fixture.clip_samples;
  const clip = audio.samples.subarray(from, from + fixture.clip_samples);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: audio.sampleRate,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    noiseFloorInitial: 0.0006,
    onEvent: (event) => { if (event.type === "pitch") events.push(event); }
  });
  for (let offset = 0; offset < clip.length; offset += 4096) {
    processor.pushSamples(clip.subarray(offset, Math.min(offset + 4096, clip.length)), offset);
  }
  processor.flush();
  // 打鍵の attack は、音が鳴り始めた位置の 200ms 手前（鍵盤の打撃音の頭）まで遡りうる。
  return events.filter((e) => e.attack_timestamp_ms >= fixture.pre_ms - 250 &&
    e.attack_timestamp_ms <= fixture.pre_ms + 150);
}

function answer(item, options) {
  const hit = terminals(item, options).find((e) => e.status === "resolved" && e.rawInTargetRange && !e.clipping);
  return hit ? hit.rawNote : null;
}

function scoreStrikes(options) {
  const tally = { exact: 0, wrong: [], none: 0 };
  for (const item of fixture.items) {
    if (item.kind !== "strike") continue;
    const note = answer(item, options);
    if (note === null) tally.none += 1;
    else if (note === item.note) tally.exact += 1;
    else tally.wrong.push(`${item.device}/${item.timbre}/${item.note} -> ${note}`);
  }
  return tally;
}

test("the fixture holds every strike that timed out without consensus, not only the ones it fixes", () => {
  // 拾えるようになった打鍵だけを集めた材料は、合意が効かなくなっても気付けない。
  const strikes = fixture.items.filter((item) => item.kind === "strike");
  assert.ok(strikes.length >= 20, `strikes ${strikes.length}`);
  assert.ok(fixture.items.some((item) => item.kind === "phantom"));
  assert.ok(fixture.items.some((item) => item.kind === "tail"));
});

test("real strikes that sit on one pitch are answered even when the margin flickers", () => {
  const withConsensus = scoreStrikes();
  const without = scoreStrikes({ pitchConsensusWindows: 0 });
  assert.deepEqual(withConsensus.wrong, [], "consensus must never turn a timeout into a wrong answer");
  assert.deepEqual(without.wrong, []);
  // 実測: 合意あり 9/22、合意なし 1/22。残りは鍵盤の打撃音に埋もれた打鍵で、合意では拾えない。
  assert.ok(withConsensus.exact >= 8, `with consensus ${withConsensus.exact}`);
  assert.ok(without.exact <= 2, `without consensus ${without.exact}`);
});

test("a sub-multiple phantom that tops five windows in a row is not accepted by consensus", () => {
  // 生活雑音の中の E4。f/3 の A2 が 1 位に居続け、2 位はずっと E4（A2 の 3 倍）である。
  for (const item of fixture.items.filter((x) => x.kind === "phantom")) {
    const notes = terminals(item).filter((e) => e.status === "resolved").map((e) => e.rawNote);
    assert.ok(!notes.includes(item.phantom), `${item.phantom} must not be confirmed: ${notes.join(",")}`);
    // 守りを外すと幻で確定する。ここが変わったら、この材料はもう境界を突いていない。
    const unguarded = terminals(item, { pitchConsensusHarmonicCents: 0 })
      .filter((e) => e.status === "resolved").map((e) => e.rawNote);
    assert.ok(unguarded.includes(item.phantom), `the fixture must still bite: ${unguarded.join(",")}`);
  }
});

test("a note that was already sounding is not answered again by consensus", () => {
  // 離鍵の音で attack が立ち、鳴り続けている前の音が 5 窓続けて 1 位になる。
  // 練習画面は次の音符へ進んでいるので、ここで答えると次の音符への誤答になる。
  for (const item of fixture.items.filter((x) => x.kind === "tail")) {
    assert.equal(answer(item), null, `${item.sounding} was only still sounding`);
    assert.equal(answer(item, { pitchNewEnergyMinRiseDb: 0 }), item.sounding, "the fixture must still bite");
  }
});
