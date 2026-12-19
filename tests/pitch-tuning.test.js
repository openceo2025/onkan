"use strict";

/*
 * 半音の格子による受理と、楽器の基準ピッチの自動推定。
 *
 * 実録音 2522 打鍵の実測では、正しく聞き取ったピアノの答えは格子から ±20cent に 98.6% が
 * 収まり、±25cent を超えるのは 0.7% だけだった。生活雑音への答えは 69% が ±25cent の外にあった。
 * 打鍵された弦（や電子ピアノの音源）は格子の上で鳴り、声や物音は格子と無関係に鳴る。
 *
 * ただし格子の位置は楽器の基準ピッチで決まる。調律していないピアノが全体で 30cent ずれて
 * いると、固定の格子では一つも答えられない。そこで演奏から基準ピッチを推定して格子を寄せる。
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const { OnkanPitchEngine } = require("../pitch-engine.js");

const SR = 48000;

function midiHz(midi, cents) {
  return 440 * Math.pow(2, (midi - 69 + (cents || 0) / 100) / 12);
}

/** 打鍵を並べた PCM。減衰する倍音列で、打鍵のたびに位相をずらす。 */
function renderStrikes(strikes, options) {
  const opts = options || {};
  const gapMs = opts.gapMs || 700;
  const leadMs = 900;
  const total = Math.round(((leadMs + strikes.length * gapMs + 600) / 1000) * SR);
  const pcm = new Float32Array(total);
  let seed = 12345;
  const noise = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 * 2 - 1; };
  for (let i = 0; i < total; i += 1) pcm[i] = noise() * 0.0003;
  strikes.forEach((strike, index) => {
    const start = Math.round(((leadMs + index * gapMs) / 1000) * SR);
    const f = midiHz(strike.midi, strike.cents);
    const amps = [1, 0.5, 0.33, 0.2, 0.12];
    for (let k = 0; k < Math.round(0.6 * SR) && start + k < total; k += 1) {
      const t = k / SR;
      const env = Math.exp(-t / 0.35) * (1 - Math.exp(-t / 0.004));
      let v = 0;
      for (let h = 0; h < amps.length; h += 1) v += amps[h] * Math.sin(2 * Math.PI * f * (h + 1) * t + index * 0.7 + h);
      pcm[start + k] += 0.12 * env * v;
    }
  });
  return pcm;
}

function run(pcm, options) {
  const pitches = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: SR,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { if (event.type === "pitch") pitches.push(event); }
  });
  processor.pushSamples(pcm, 0);
  processor.flush();
  return pitches;
}

function answers(pitches) {
  return pitches.filter((p) => p.status === "resolved" && p.rawInTargetRange && !p.clipping);
}

test("an in-tune strike is answered and a strike far off the semitone grid is not", () => {
  const inTune = answers(run(renderStrikes([{ midi: 69, cents: 5 }])));
  assert.equal(inTune.length, 1, "A4 +5cent should be answered");
  assert.equal(inTune[0].rawMidi, 69);

  // 1 打鍵だけでは基準ピッチはほとんど動かない（事前分布が A4=440Hz）。
  const offGrid = answers(run(renderStrikes([{ midi: 69, cents: 38 }])));
  assert.equal(offGrid.length, 0, "A4 +38cent is not a note of an A440 instrument and must not become an answer");
});

test("the grid can be switched off, which restores the old rounding-only behaviour", () => {
  const offGrid = answers(run(renderStrikes([{ midi: 69, cents: 38 }]), { pitchTuningToleranceCents: 0 }));
  assert.equal(offGrid.length, 1);
  assert.equal(offGrid[0].rawMidi, 69);
});

test("a piano tuned 30 cent flat is learned within a few strikes and then answered", () => {
  // 調律の狂ったアコースティックピアノの模擬。全ての音が同じだけ低い。
  const notes = [60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 60, 64, 67, 72];
  const strikes = notes.map((midi) => ({ midi, cents: -30 }));
  const pitches = run(renderStrikes(strikes));
  const got = answers(pitches);
  const tail = pitches.slice(-6);
  assert.ok(
    tail.every((p) => p.status === "resolved" && p.rawInTargetRange),
    `after learning, every strike should be answered: ${tail.map((p) => p.status).join(",")}`
  );
  for (const p of got) {
    assert.ok(notes.includes(p.rawMidi), `a learned grid must not move note names: got ${p.rawMidi}`);
  }
  const reference = pitches[pitches.length - 1].tuningReferenceCents;
  assert.ok(Math.abs(reference - -30) <= 10, `reference should converge near -30 cent, got ${reference.toFixed(1)}`);
});

test("without auto tuning a flat piano stays unanswered, which is why the estimator exists", () => {
  const strikes = [60, 62, 64, 65, 67, 69].map((midi) => ({ midi, cents: -30 }));
  const got = answers(run(renderStrikes(strikes), { pitchTuningAuto: false }));
  assert.equal(got.length, 0, "a fixed A440 grid with 25 cent tolerance rejects a -30 cent piano");
});

test("no answer is ever taken from the first analysis window", () => {
  // 1 窓目は attack から 85ms、立ち上がりの過渡しか入っていない。
  // 実録音ではここで部屋の低域や f/3 を掴んで確定していた。
  const pitches = answers(run(renderStrikes([60, 64, 67, 72, 76].map((midi) => ({ midi, cents: 0 })))));
  assert.equal(pitches.length, 5);
  for (const p of pitches) assert.ok(p.windows >= 2, `answered after ${p.windows} window(s)`);
});
