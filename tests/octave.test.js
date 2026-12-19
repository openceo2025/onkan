"use strict";

// T-606: オクターブ誤検出の回帰固定。
//
// tests/fixtures/pitch/octave-cases.js の 6 音色 x 17 半音 x 2 sampleRate を
// createProcessor へ流し、KPI をここで固定する。
//
// ここで守るのは docs/PITCH_DETECTION_COMPLETION_PLAN.md 第9章の 3 本である。
//   octave error rate  : 必須自動コーパスで 0 件
//   accepted accuracy  : 自動 99.9% 以上
//   coverage           : 99% 以上
//
// 係数は train (偶数 MIDI) だけで選び、holdout (奇数 MIDI) は採否の判定に使った。
// この分割は register と交絡しないように交互で切ってある。
// 合成コーパスなので、これに通ったことを実機の合格として扱わない。実機は T-609。

const test = require("node:test");
const assert = require("node:assert");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { NOTE_NAMES } = require("./helpers/tone.js");
const { listCases, renderCase, TIMBRES } = require("./fixtures/pitch/octave-cases.js");

const SAMPLE_RATES = [44100, 48000];

function noteToMidi(note) {
  const match = note.match(/^([A-G]#?)(-?\d+)$/);
  return (Number(match[2]) + 1) * 12 + NOTE_NAMES.indexOf(match[1]);
}

/** 1 ケースを二段階 processor へ流し、terminal pitch の結果だけを返す。 */
function runCase(testCase, sampleRate) {
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate: sampleRate,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    onEvent: (event) => events.push(event)
  });
  processor.pushSamples(renderCase(testCase.timbre, testCase.note, sampleRate), 0);
  processor.flush();

  const terminals = events.filter((event) => event.type === "pitch");
  assert.equal(terminals.length, 1, `${testCase.id}@${sampleRate} should produce exactly one terminal`);
  const terminal = terminals[0];
  if (terminal.status !== "resolved") return { accepted: false, outcome: terminal.status };

  const expectedMidi = noteToMidi(testCase.note);
  if (terminal.rawMidi === expectedMidi) return { accepted: true, outcome: "exact" };
  const isOctave = Math.abs(terminal.rawMidi - expectedMidi) % 12 === 0;
  return { accepted: true, outcome: isOctave ? "octave_error" : "other_error", got: terminal.rawNote };
}

// コーパス全体を 1 度だけ回す。1 ケースあたり実 FFT が数十回走るので、
// test ごとに回し直すと所要時間が桁で変わる。集計は結果の絞り込みだけで行う。
const RESULTS = [];
for (const sampleRate of SAMPLE_RATES) {
  for (const testCase of listCases()) {
    RESULTS.push(Object.assign({ case: testCase, sampleRate: sampleRate }, runCase(testCase, sampleRate)));
  }
}

function evaluate(filter) {
  const summary = { total: 0, exact: 0, accepted: 0, octave_error: 0, other_error: 0, failures: [] };
  for (const result of RESULTS) {
    if (!filter(result.case)) continue;
    summary.total += 1;
    if (result.accepted) summary.accepted += 1;
    if (result.outcome === "exact") summary.exact += 1;
    else {
      if (result.outcome === "octave_error") summary.octave_error += 1;
      if (result.outcome === "other_error") summary.other_error += 1;
      summary.failures.push(`${result.case.id}@${result.sampleRate} -> ${result.got || result.outcome}`);
    }
  }
  return summary;
}

const ALL = evaluate(() => true);

test("no timbre in the octave corpus is ever detected in the wrong octave", () => {
  assert.deepEqual(
    ALL.failures.filter((line) => !line.endsWith("timeout")),
    [],
    "octave and other pitch errors must be zero"
  );
  assert.equal(ALL.octave_error, 0);
  assert.equal(ALL.other_error, 0);
});

test("the octave corpus meets the accepted accuracy and coverage KPI", () => {
  const acceptedAccuracy = ALL.exact / ALL.accepted;
  const coverage = ALL.accepted / ALL.total;
  assert.ok(
    acceptedAccuracy >= 0.999,
    `accepted accuracy ${(100 * acceptedAccuracy).toFixed(2)}% must be >= 99.9%`
  );
  assert.ok(
    coverage >= 0.99,
    `coverage ${(100 * coverage).toFixed(2)}% must be >= 99%: ${ALL.failures.join(", ")}`
  );
});

test("the timbres that regressed to the octave above are the ones now fixed", () => {
  // T-606 前は organ_4ft_dominant / epiano_weak_f0 / epiano_weak_f0_mic_rolloff の
  // 51/102 が 1 オクターブ上か timeout だった。対照群だけが通っていた状態へ戻らないよう、
  // 「落ちていた音色」自体を名指しで固定する。
  const regressed = ["organ_4ft_dominant", "epiano_weak_f0", "epiano_weak_f0_mic_rolloff"];
  for (const timbreId of regressed) {
    const summary = evaluate((testCase) => testCase.timbreId === timbreId);
    assert.equal(summary.octave_error, 0, `${timbreId} must have no octave error`);
    assert.ok(
      summary.exact / summary.total >= 0.97,
      `${timbreId} exact recall ${(100 * summary.exact / summary.total).toFixed(1)}% must be >= 97%`
    );
  }
});

test("the control timbres that already worked did not regress", () => {
  for (const timbre of TIMBRES.filter((entry) => entry.control)) {
    const summary = evaluate((testCase) => testCase.timbreId === timbre.id);
    assert.equal(summary.exact, summary.total, `${timbre.id}: ${summary.failures.join(", ")}`);
  }
});

test("coefficients were not fitted to the train half only", () => {
  // train だけ通って holdout が落ちるなら、それは係数の過適合である。
  const train = evaluate((testCase) => noteToMidi(testCase.note) % 2 === 0);
  const holdout = evaluate((testCase) => noteToMidi(testCase.note) % 2 === 1);
  assert.equal(holdout.octave_error, 0);
  assert.equal(holdout.other_error, 0);
  assert.ok(
    holdout.exact / holdout.total >= 0.98,
    `holdout exact recall ${(100 * holdout.exact / holdout.total).toFixed(1)}% must be >= 98%`
  );
  assert.ok(
    Math.abs(train.exact / train.total - holdout.exact / holdout.total) <= 0.03,
    "train and holdout exact recall must stay within 3 points of each other"
  );
});
