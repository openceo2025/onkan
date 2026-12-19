"use strict";

/*
 * T-607: 無音・雑音・減衰・連打の入力判定。
 *
 * 完成計画 第9章の KPI をそのまま固定する。
 *  - false attack   : 0.1 回/分以下
 *  - false accepted : 0.05 回/分以下
 *  - no-output      : 有効な意図発音の 2% 以下
 *  - duplicate      : 0.1% 以下
 *  - 8分連打 recall : 95% 以上 / 16分連打 recall: 90% 以上
 *
 * シーンは tests/fixtures/pitch/noise-cases.js、採点は tests/helpers/noise-kpi.js。
 * 期待音は createProcessor へ渡さず、PCM を流し終えたあとに突き合わせるだけである。
 */

const test = require("node:test");
const assert = require("node:assert");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { runScene, sceneIds, measureStrikeContrastDb } = require("./helpers/noise-kpi.js");
const { renderScene } = require("./fixtures/pitch/noise-cases.js");

const RATES = [44100, 48000];
const DEFAULTS = OnkanPitchEngine.getDefaults();

// 全シーンを 1 度だけ流して共有する。テストごとに流し直すと 10 倍の時間がかかる。
const RUNS = new Map();
for (const id of sceneIds()) {
  RUNS.set(id, RATES.map((rate) => runScene(id, rate)));
}

function runsFor(id) {
  return RUNS.get(id);
}

function totals(ids, pick) {
  let sum = 0;
  for (const id of ids) for (const run of runsFor(id)) sum += pick(run);
  return sum;
}

const NEGATIVE = sceneIds("negative");
const POSITIVE = sceneIds("positive");
const GATED_NEGATIVE = NEGATIVE.filter((id) => runsFor(id)[0].gatesFalseAttack);

// ---------------------------------------------------------------------------
// 意図発音が無いシーン
// ---------------------------------------------------------------------------

test("steady noise and short impacts never produce a false attack", () => {
  const attacks = totals(GATED_NEGATIVE, (run) => run.falseAttacks);
  const minutes = totals(GATED_NEGATIVE, (run) => run.minutes);
  const perMinute = attacks / minutes;

  // 内訳を落とさない。どのシーンが破ったのか分からない失敗にしないため。
  const detail = GATED_NEGATIVE.map((id) =>
    `${id}=${runsFor(id).map((run) => run.attacks).join("/")}`).join(" ");

  assert.ok(minutes >= 2, `gated negative corpus should be at least 2 minutes, got ${minutes}`);
  assert.ok(
    perMinute <= 0.1,
    `false attack ${perMinute.toFixed(3)}/min exceeds 0.1/min (${detail})`
  );
});

test("no false accepted pitch reaches the answer path in silence or noise", () => {
  // 会話も含める。音節 onset は本物でも、C4-E5 の回答になってはいけない。
  const accepted = totals(NEGATIVE, (run) => run.falseAccepted);
  const minutes = totals(NEGATIVE, (run) => run.minutes);
  const detail = NEGATIVE.map((id) =>
    `${id}=${runsFor(id).map((run) => run.falseAccepted).join("/")}`).join(" ");

  assert.ok(
    accepted / minutes <= 0.05,
    `false accepted ${(accepted / minutes).toFixed(3)}/min exceeds 0.05/min (${detail})`
  );
});

test("a knock or a key click is not confirmed as an attack", () => {
  // 立ち上がりの大きさだけを見ていた頃はここが全て attack になっていた。
  // 数ミリ秒で崩れる衝撃音は attackConfirmMs 後の持続確認で落ちる。
  for (const run of runsFor("impulse_knocks")) {
    assert.strictEqual(
      run.attacks, 0,
      `impulse_knocks at ${run.sampleRate}Hz produced ${run.attacks} attacks`
    );
  }
});

test("a running fan does not re-fire the attack stage while it keeps running", () => {
  for (const id of ["fan_steady", "room_tone_hum", "silence"]) {
    for (const run of runsFor(id)) {
      assert.strictEqual(run.attacks, 0, `${id} at ${run.sampleRate}Hz produced ${run.attacks} attacks`);
    }
  }
});

test("nearby speech is measured but never answers a lesson note", () => {
  for (const run of runsFor("speech_nearby")) {
    // 完成計画 3.2 は会話の onset 抑制を約束していないので attack 数は合否に使わない。
    // 保証するのは、会話が C4-E5 の回答にならないことである。
    assert.strictEqual(run.falseAccepted, 0, `speech produced ${run.falseAccepted} answerable pitches`);
    assert.ok(run.attacks > 0, "the speech scene should actually exercise the attack stage");
  }
});

// ---------------------------------------------------------------------------
// 意図発音があるシーン
// ---------------------------------------------------------------------------

test("every intended strike is detected in noise, decay and repetition", () => {
  const intended = totals(POSITIVE, (run) => run.intended);
  const noOutput = totals(POSITIVE, (run) => run.noOutput);
  const detail = POSITIVE.map((id) =>
    `${id}=${runsFor(id).map((run) => `${run.noOutput}/${run.intended}`).join(" ")}`).join(" ");

  assert.ok(intended >= 80, `positive corpus should be substantial, got ${intended}`);
  assert.ok(
    noOutput / intended <= 0.02,
    `no-output ${(100 * noOutput / intended).toFixed(1)}% exceeds 2% (${detail})`
  );
});

test("one strike never produces two accepted pitches", () => {
  const intended = totals(POSITIVE, (run) => run.intended);
  const duplicates = totals(POSITIVE, (run) => run.duplicates);
  assert.ok(
    duplicates / intended <= 0.001,
    `duplicate rate ${(100 * duplicates / intended).toFixed(2)}% exceeds 0.1% (${duplicates}/${intended})`
  );
});

test("eighth-note repetition of the same note keeps 95% recall", () => {
  for (const run of runsFor("repeat_eighth")) {
    const recall = run.exact / run.intended;
    assert.ok(
      recall >= 0.95,
      `eighth-note recall ${(100 * recall).toFixed(1)}% at ${run.sampleRate}Hz (${run.exact}/${run.intended})`
    );
  }
});

test("sixteenth-note repetition of the same note keeps 90% recall", () => {
  for (const run of runsFor("repeat_sixteenth")) {
    const recall = run.exact / run.intended;
    assert.ok(
      recall >= 0.90,
      `sixteenth-note recall ${(100 * recall).toFixed(1)}% at ${run.sampleRate}Hz (${run.exact}/${run.intended})`
    );
  }
});

test("a weak restrike on a note that has not decayed is still its own attack", () => {
  for (const run of runsFor("decay_and_restrike")) {
    assert.strictEqual(
      run.missedAttacks, 0,
      `${run.missedAttacks} restrikes produced no attack at ${run.sampleRate}Hz`
    );
    assert.strictEqual(run.exact, run.intended, `only ${run.exact}/${run.intended} restrikes were named correctly`);
  }
});

test("the confirmation stage does not move the reported attack time", () => {
  // attackConfirmMs は emit を遅らせるだけで、報告する sample index は
  // 立ち上がり時点のままである。ここが崩れると T-605 の attack 誤差 KPI が壊れる。
  // 完成計画 第9章の基準は p50 8ms 以下 / p95 20ms 以下。
  const errors = [];
  for (const id of POSITIVE) {
    for (const run of runsFor(id)) {
      for (const note of run.notes) {
        if (note.attackErrorMs !== null) errors.push(Math.abs(note.attackErrorMs));
      }
    }
  }
  errors.sort((a, b) => a - b);
  const quantile = (ratio) => errors[Math.min(errors.length - 1, Math.floor(errors.length * ratio))];

  assert.ok(errors.length >= 80, `expected a substantial attack sample, got ${errors.length}`);
  assert.ok(quantile(0.5) <= 8, `attack error p50 ${quantile(0.5).toFixed(1)} ms exceeds 8 ms`);
  assert.ok(quantile(0.95) <= 20, `attack error p95 ${quantile(0.95).toFixed(1)} ms exceeds 20 ms`);
});

test("the overlapping fixtures really do overlap", () => {
  // 連打や打ち直しが取れないときに、閾値ではなく fixture を緩めて通す逃げ道を塞ぐ。
  // 難しさの正体は「前の音がまだ鳴っている上に次の打鍵が乗る」ことなので、それを直接測る。
  for (const id of ["repeat_sixteenth", "decay_and_restrike"]) {
    for (const rate of RATES) {
      const tails = measureStrikeContrastDb(id, rate)
        .slice(1)
        .map((row) => row.tailAboveAmbientDb)
        .sort((a, b) => a - b);
      const median = tails[Math.floor(tails.length / 2)];
      assert.ok(
        median >= 12,
        `${id} at ${rate}Hz: the previous note is only ${median.toFixed(1)} dB above ambient when the next strike lands, ` +
        "so the fixture no longer tests overlapping strikes"
      );
    }
  }
});

test("the un-pedalled eighth-note fixture still keeps the previous note audible", () => {
  // repeat_eighth は「ペダルを踏まない連打」として作ってあり、離鍵でダンパーが弦を止める。
  // よって残響は小さくてよいが、完全な無音で区切られた 16 個の孤立音にしてはいけない。
  for (const rate of RATES) {
    const rows = measureStrikeContrastDb("repeat_eighth", rate);
    assert.strictEqual(rows.length, 16, "repeat_eighth should contain 16 strikes");
    for (let i = 1; i < rows.length; i += 1) {
      assert.strictEqual(rows[i].startMs - rows[i - 1].startMs, 250, "strikes must stay at 250 ms");
      assert.ok(
        rows[i].tailAboveAmbientDb >= 3,
        `strike ${i} lands ${rows[i].tailAboveAmbientDb.toFixed(1)} dB above ambient at ${rate}Hz; ` +
        "the previous note has been silenced completely, which is not a repetition any more"
      );
    }
  }
});

// ---------------------------------------------------------------------------
// noise floor が演奏を学習しないこと
// ---------------------------------------------------------------------------

test("a held note and its release tail never become the environment noise floor", () => {
  for (const rate of RATES) {
    const scene = renderScene("decay_and_restrike", rate);
    const frames = [];
    const processor = OnkanPitchEngine.createProcessor({
      sampleRate: rate,
      twoStage: true,
      emitObservations: true,
      onEvent: (event) => {
        if (event.type === "pitch_observation") frames.push(event);
      }
    });
    processor.pushSamples(scene.pcm, 0);
    processor.flush();

    const firstStrikeMs = scene.intended[0].startMs;
    const before = frames.filter((frame) => frame.timestamp_ms < firstStrikeMs).pop();
    assert.ok(before, "expected observation frames before the first strike");

    // 保持中のフレームを環境音として学習していないこと。
    const learnedWhileHeld = frames.filter((frame) => frame.state === "held" && frame.noiseLearning);
    assert.strictEqual(
      learnedWhileHeld.length, 0,
      `${learnedWhileHeld.length} held frames were learned as environment noise at ${rate}Hz`
    );

    // 離鍵直後の減衰音も学習していないこと。演奏の残りで床が持ち上がっていない。
    const maxFloor = Math.max(...frames.map((frame) => frame.noiseFloor));
    assert.ok(
      maxFloor <= before.noiseFloor * 1.5,
      `noise floor rose from ${before.noiseFloor.toExponential(2)} to ${maxFloor.toExponential(2)} at ${rate}Hz, ` +
      "which means the performance itself was learned as environment noise"
    );
  }
});

// ---------------------------------------------------------------------------
// 環境の急変
// ---------------------------------------------------------------------------

test("calibration reports started and ready exactly once", () => {
  for (const run of runsFor("notes_over_fan")) {
    const statuses = run.calibrations.map((event) => event.status);
    assert.deepStrictEqual(statuses, ["started", "ready"], `unexpected calibration sequence at ${run.sampleRate}Hz`);
  }
});

test("a sudden environment change asks for recalibration instead of raising the gate", () => {
  for (const run of runsFor("environment_surge")) {
    const requests = run.calibrations.filter((event) => event.status === "needs_recalibration");
    assert.strictEqual(
      requests.length, 1,
      `expected exactly one recalibration request at ${run.sampleRate}Hz, got ${requests.length}`
    );
    assert.ok(
      requests[0].timestamp_ms > run.surgeAtMs &&
      requests[0].timestamp_ms <= run.surgeAtMs + 2500,
      `recalibration was requested at ${requests[0].timestamp_ms.toFixed(0)} ms for a surge at ${run.surgeAtMs} ms`
    );
  }
});

test("the noise gate is not jumped up to the new environment on its own", () => {
  for (const rate of RATES) {
    const scene = renderScene("environment_surge", rate);
    const frames = [];
    const processor = OnkanPitchEngine.createProcessor({
      sampleRate: rate,
      twoStage: true,
      emitObservations: true,
      onEvent: (event) => {
        if (event.type === "pitch_observation") frames.push(event);
      }
    });
    processor.pushSamples(scene.pcm, 0);
    processor.flush();

    const beforeSurge = frames.filter((frame) => frame.timestamp_ms < scene.surgeAtMs).pop();
    const last = frames[frames.length - 1];
    assert.ok(beforeSurge && last, "expected observation frames on both sides of the surge");
    assert.ok(
      last.noiseFloor < beforeSurge.noiseFloor * DEFAULTS.noiseSurgeRatio,
      `noise floor climbed from ${beforeSurge.noiseFloor.toExponential(2)} to ${last.noiseFloor.toExponential(2)} ` +
      `at ${rate}Hz; the surge must be reported, not silently absorbed`
    );
  }
});

test("notes played after the environment changed are still identified", () => {
  for (const run of runsFor("environment_surge")) {
    const after = run.notes.filter((note) => note.intended.startMs > run.surgeAtMs);
    assert.ok(after.length >= 2, "the surge scene should contain notes after the surge");
    for (const note of after) {
      assert.ok(note.exact, `${note.intended.note} after the surge was not identified at ${run.sampleRate}Hz`);
    }
  }
});
