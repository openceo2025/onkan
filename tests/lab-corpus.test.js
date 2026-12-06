"use strict";

/*
 * scripts/lab_corpus.js の純粋な部品。録音そのものは repo に無いので、ここでは
 * 「端末どうしの時刻合わせ」と「窓の採点」が正しいことだけを固定する。
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const corpus = require("../scripts/lab_corpus.js");

test("the mapping between two devices recovers a large offset and a clock drift", () => {
  // 録音開始は端末ごとに手で押すので数秒〜数分ずれ、標本化クロックも 100ppm 程度ずれる。
  const master = [];
  for (let i = 0; i < 120; i += 1) master.push(3000 + i * 1850 + (i % 7) * 13);
  const offset = 734567;
  const slope = 1.0001;
  const device = master.map((t) => slope * t + offset);
  // 片方の端末だけが拾った物音も混ぜる。
  for (let i = 0; i < 40; i += 1) device.push(offset + 5000 + i * 5311);
  const fit = corpus.fitMapping(master, device);
  assert.ok(fit.matched >= 115, `matched ${fit.matched}`);
  assert.ok(Math.abs(fit.slope - slope) < 2e-5, `slope ${fit.slope}`);
  const predicted = fit.slope * master[100] + fit.intercept;
  assert.ok(Math.abs(predicted - device[100]) < 5, `residual ${predicted - device[100]}`);
  assert.ok(fit.matched > fit.chance * 3, "the peak must stand out from chance");
});

test("a window is scored by its first answer, like the live lab", () => {
  const window = { start_ms: 1000, end_ms: 3000, expected_midi: 64 };
  const identity = { slope: 1, intercept: 0 };
  const attacks = [
    { t: 1100, s: "timeout", m: null, c: false },
    { t: 1600, s: "resolved", m: 64, c: false, lat: 128 },
    { t: 2200, s: "resolved", m: 65, c: false, lat: 128 }
  ];
  const outcome = corpus.scoreWindow(window, attacks, identity, 0);
  assert.equal(outcome.result, "exact");
  assert.equal(outcome.first_exact, false, "the first strike timed out");
  assert.equal(outcome.attack_timeouts, 1);
});

test("an instrument transposed by the player is scored against the sounding pitch", () => {
  // 電子ピアノの移調やオルガンの 16' ストップでは、正しく聞き取るほど生の音が受理音域を外れる。
  const window = { start_ms: 1000, end_ms: 3000, expected_midi: 62 };
  const identity = { slope: 1, intercept: 0 };
  const attacks = [{ t: 1200, s: "resolved", m: 50, c: false, lat: 128 }];
  assert.equal(corpus.scoreWindow(window, attacks, identity, -12).result, "exact");
  assert.equal(corpus.scoreWindow(window, attacks, identity, 0).result, "rejected");
});

test("no answer is split into timeout, rejected and missed", () => {
  const window = { start_ms: 1000, end_ms: 3000, expected_midi: 60 };
  const identity = { slope: 1, intercept: 0 };
  assert.equal(corpus.scoreWindow(window, [], identity, 0).result, "missed");
  assert.equal(corpus.scoreWindow(window, [{ t: 1500, s: "timeout", m: null, c: false }], identity, 0).result, "timeout");
  assert.equal(corpus.scoreWindow(window, [{ t: 1500, s: "rejected", m: null, c: true }], identity, 0).result, "rejected");
});

// ---------------------------------------------------------------------------
// 打鍵基準の採点。検出器を使わずに「期待音が鳴り始めた時刻」を測る部品。
// ---------------------------------------------------------------------------

const { OnkanPitchEngine } = require("../pitch-engine.js");

const SR = 48000;
const hz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);

/** 決定的な雑音。テストごとに同じ列になる。 */
function noiseSource(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2147483648 - 1;
  };
}

/** 静かな部屋の床の上に、指定した発音を足した PCM を作る。 */
function scene(durationMs, events) {
  const out = new Float32Array(Math.round((durationMs / 1000) * SR));
  const floor = noiseSource(7);
  for (let i = 0; i < out.length; i += 1) out[i] = 0.0002 * floor();
  for (const ev of events) {
    const from = Math.round((ev.at / 1000) * SR);
    const len = Math.round(((ev.ms || 900) / 1000) * SR);
    const rand = noiseSource(ev.seed || 11);
    for (let i = 0; i < len && from + i < out.length; i += 1) {
      const t = i / SR;
      if (ev.kind === "tone") {
        // 打鍵らしく 3ms で立ち上がり、ゆっくり減衰する。
        const env = Math.min(1, i / (0.003 * SR)) * Math.exp(-t / (ev.decay || 0.9));
        let v = 0;
        const amps = ev.harmonics || [1, 0.5, 0.3, 0.2];
        for (let h = 0; h < amps.length; h += 1) v += amps[h] * Math.sin(2 * Math.PI * hz(ev.midi) * (h + 1) * t);
        out[from + i] += ev.amp * env * v * (ev.tremolo ? ev.tremolo(t) : 1);
      } else {
        // 鍵盤の打撃音。音程を持たず、数十 ms で消える。
        out[from + i] += ev.amp * Math.exp(-t / 0.03) * rand();
      }
    }
  }
  return out;
}

function measure(pcm, startMs, endMs, midi) {
  const T = OnkanPitchEngine.__test;
  const chain = T.createFilterChain(T.defaults, SR);
  const filtered = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i += 1) filtered[i] = chain.processSample(pcm[i]);
  return corpus.findToneOnset(filtered, SR, startMs, endMs, midi, {
    coarse: T.createSpectrumAnalyzer(4096, SR),
    fine: T.createSpectrumAnalyzer(8192, SR)
  });
}

test("the strike is where the expected note starts, not where the first noise is", () => {
  // 実録音で起きていたこと: 窓の最初の attack は離鍵の音や物音で、打鍵はその後に来る。
  // 600ms に物音、1500ms に C#5 の打鍵。打鍵は 1500ms として測られなければならない。
  const pcm = scene(3000, [
    { kind: "thump", at: 600, amp: 0.05, ms: 200 },
    { kind: "tone", at: 1500, midi: 73, amp: 0.02 }
  ]);
  const strike = measure(pcm, 400, 2800, 73);
  assert.ok(strike && strike.verified, JSON.stringify(strike));
  assert.ok(Math.abs(strike.tone_ms - 1500) <= 40, `tone_ms ${strike.tone_ms}`);

  // 物音の attack は timeout、打鍵の attack は正解。初打は正解と数える。
  const attacks = [
    { t: 603, s: "timeout", m: null, c: false },
    { t: 1502, s: "resolved", m: 73, c: false, lat: 128 }
  ];
  const outcome = corpus.scoreStrike(strike, attacks, 0, 73);
  assert.equal(outcome.result, "exact");
  assert.equal(outcome.attacks, 1, "the noise 900ms earlier does not belong to the strike");
  // 同じ材料を「窓の最初の attack」で数えると初打の失敗になる。これが直した誤りである。
  const legacy = corpus.scoreWindow({ start_ms: 520, end_ms: 2800, expected_midi: 73 }, attacks,
    { slope: 1, intercept: 0 }, 0);
  assert.equal(legacy.first_exact, false);
  assert.equal(legacy.result, "exact");
});

test("a key thump that masks the start of the note still belongs to that strike", () => {
  // 端末を楽器に載せた収録では、打撃音が音より 20dB 以上大きく、音の周期性が見えるのは
  // 打撃音が減衰した後になる。attack は打撃音の頭で立つので、そこまで遡って結び付ける。
  const pcm = scene(3000, [
    { kind: "thump", at: 1500, amp: 0.4, ms: 250 },
    { kind: "tone", at: 1500, midi: 72, amp: 0.012 }
  ]);
  const strike = measure(pcm, 1200, 2800, 72);
  assert.ok(strike && strike.verified, JSON.stringify(strike));
  assert.ok(strike.tone_ms >= 1500 && strike.tone_ms <= 1500 + corpus.STRIKE_MATCH_BEFORE_MS,
    `tone_ms ${strike.tone_ms}`);
  const attacks = [{ t: 1503, s: "resolved", m: 72, c: false, lat: 256 }];
  assert.equal(corpus.scoreStrike(strike, attacks, 0, 72).result, "exact");
  assert.equal(corpus.scoreStrike(strike, [{ t: 1503, s: "timeout", m: null, c: false }], 0, 72).result, "timeout");
  assert.equal(corpus.scoreStrike(strike, [], 0, 72).result, "missed");
});

test("a neighbouring key is not accepted as the expected note", () => {
  // 基音だけが強い音色で半音下を弾いた場合。粗い櫛だと基音が櫛の端に入って通ってしまう。
  const pcm = scene(3000, [{ kind: "tone", at: 1500, midi: 60, amp: 0.03, harmonics: [1, 0.05] }]);
  const strike = measure(pcm, 1200, 2800, 61);
  assert.ok(!strike || !strike.verified, JSON.stringify(strike));
  if (strike) assert.equal(strike.reason, "other_note");
  // 同じ音を期待すれば通る。
  const same = measure(pcm, 1200, 2800, 60);
  assert.ok(same && same.verified, JSON.stringify(same));
});

test("the other octave is told apart from the expected note", () => {
  const upper = scene(3000, [{ kind: "tone", at: 1500, midi: 72, amp: 0.03 }]);
  const asLower = measure(upper, 1200, 2800, 60);
  assert.ok(asLower && !asLower.verified, JSON.stringify(asLower));
  assert.equal(asLower.reason, "octave_above_sounded");

  const lower = scene(3000, [{ kind: "tone", at: 1500, midi: 60, amp: 0.03 }]);
  const asUpper = measure(lower, 1200, 2800, 72);
  assert.ok(!asUpper || !asUpper.verified, JSON.stringify(asUpper));
  if (asUpper) assert.equal(asUpper.reason, "octave_below_sounded");
});

test("a swell of a note that was already sounding is not a strike", () => {
  // トレモロのかかった音色（揺れ幅 14dB）。前から鳴っている音が谷から戻っただけで、打鍵ではない。
  const pcm = scene(3500, [{
    kind: "tone", at: 300, midi: 76, amp: 0.03, ms: 3000, decay: 30,
    tremolo: (t) => 0.6 + 0.4 * Math.cos(2 * Math.PI * 1.2 * t)
  }]);
  // 窓は音が鳴っている途中から始まる。
  const strike = measure(pcm, 900, 3200, 76);
  assert.ok(!strike || !strike.verified, JSON.stringify(strike));
});

test("a wrong answer near the strike is scored as wrong, whatever came before", () => {
  const strike = { tone_ms: 5000, verified: true };
  const octave = [{ t: 4990, s: "resolved", m: 76, c: false, lat: 107 }];
  assert.equal(corpus.scoreStrike(strike, octave, 0, 64).result, "octave");
  const other = [{ t: 5010, s: "resolved", m: 65, c: false, lat: 107 }];
  assert.equal(corpus.scoreStrike(strike, other, 0, 64).result, "other");
  // 音域外の確定は答えではない。打鍵に attack はあったので rejected。
  const outOfRange = [{ t: 5010, s: "resolved", m: 45, c: false, lat: 107 }];
  assert.equal(corpus.scoreStrike(strike, outOfRange, 0, 64).result, "rejected");
});
