"use strict";

/*
 * 続けて弾いた旋律（レガート）を実音で固定する。
 *
 * 材料は実録音の確かめられた初打をレガートで並べ直したもの（scripts/build_legato_fixture.js）。
 * 前の音が鳴っているうちに次の音が来るので、音量はほとんど上がらず、音量の attack は
 * 4 音に 1 音ほどしか立たない。残りは「音の変わり目からの attack」が拾う。
 * その入口が
 *   - 実際の音色・端末で音を拾い続けること（閉じると拾えなくなること）
 *   - 誤答も、どの音符にも属さない答えも出さないこと
 *   - attack を「新しい音が鳴り始めた位置」に置くこと
 *   - 答えの時刻を、実際に答えを出せた時刻で報告すること
 * を確かめる。期待音は検出器へ渡さない。
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("../scripts/run_pitch_corpus.js");
const melody = require("../scripts/lab_melody.js");
const fixture = require("./fixtures/pitch/legato-melody.js");

const audio = decodeWav(fs.readFileSync(path.join(__dirname, "fixtures", "pitch", fixture.file)));

function pcmOf(item) {
  return audio.samples.subarray(item.offset_samples, item.offset_samples + item.length_samples);
}

function score(options) {
  const tally = melody.emptyTally();
  const placed = [];
  for (const item of fixture.items) {
    const attacks = melody.detect(pcmOf(item), audio.sampleRate, options);
    melody.scoreMelody({ notes: item.notes }, attacks, tally);
    for (const attack of attacks) {
      if (attack.source !== "pitch_change" || !attack.answer) continue;
      const note = item.notes.reduce((best, n) =>
        (Math.abs(n.onset_ms - attack.t) < Math.abs(best.onset_ms - attack.t) ? n : best));
      placed.push(Math.round(attack.t - note.onset_ms));
    }
  }
  return { tally, placed };
}

test("the fixture is a legato melody on two different devices and timbres", () => {
  assert.equal(fixture.mode, "legato");
  assert.equal(fixture.items.length, 2);
  assert.notEqual(fixture.items[0].device, fixture.items[1].device);
  assert.ok(fixture.items.every((item) => item.notes.length >= 12));
});

test("connected notes are answered, and none of them wrongly", () => {
  const { tally } = score();
  // 実測: 28 音のうち 27 音。残る 1 音は低い音域の半音隣（E4 → D#4）で、85ms の窓では
  // 前の音の裾と分離できず、鳴り始めを確かめられない。
  assert.ok(tally.exact >= 26, `exact ${tally.exact} / ${tally.notes}`);
  assert.equal(tally.octave + tally.other, 0, "no wrong answers");
  assert.equal(tally.stray, 0, "no answer that belongs to no note");
});

test("with the pitch-change entry closed, most of the same notes are never heard", () => {
  // 直した穴そのもの。音量の attack だけでは 28 音のうち 8 音しか拾えない（実測）。
  const { tally } = score({ pitchChangeAttackWindowMs: 0 });
  assert.ok(tally.exact <= 12, `exact ${tally.exact} / ${tally.notes}`);
  assert.equal(tally.octave + tally.other, 0);
});

test("a pitch-change attack is placed where the new note starts", () => {
  // 状態機械の確定は発音から 100〜300ms 遅れ、遅れ方は音の組み合わせで変わる。
  // 確定時刻から固定の時間だけ遡る作りだと、遅れた確定では発音位置を 100ms 以上
  // 後ろへ取り違え、直前の窓に新しい音が入り込んで「前から鳴っていた」ことになる。
  const { placed } = score();
  assert.ok(placed.length >= 15, `pitch-change answers ${placed.length}`);
  // 実測は -36〜+52ms。
  for (const offset of placed) assert.ok(Math.abs(offset) <= 80, `attack placed ${offset}ms from the onset`);
});

test("a terminal pitch reports the time it could actually be given", () => {
  // 遡って置いた attack では、判定に使う最初の何窓かは attack を立てた時点で既に過去にある。
  // その窓の終わりを答えの時刻として報告すると、発音から答えまでの遅れを短く見せる。
  const item = fixture.items[0];
  const pcm = pcmOf(item);
  let position = 0;
  const lags = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate: audio.sampleRate,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => {
      if (event.type === "pitch" && event.status === "resolved") lags.push(position - event.sample_index);
    }
  });
  const chunk = 128;
  for (let offset = 0; offset < pcm.length; offset += chunk) {
    position = Math.min(offset + chunk, pcm.length);
    processor.pushSamples(pcm.subarray(offset, position), offset);
  }
  processor.flush();
  assert.ok(lags.length >= 10);
  // 答えの時刻は、それを知らせた時点の入力位置から 1 chunk + 1 hop より遅れない。
  for (const lag of lags) assert.ok(lag >= 0 && lag <= 1024, `reported ${lag} samples before it was emitted`);
});
