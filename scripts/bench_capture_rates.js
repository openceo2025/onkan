"use strict";

// Deterministic signals, not microphone recordings. A take is scored only after
// the real worker processor has emitted its events. It never sees the expected MIDI.
const path = require("node:path");
const { renderNotes, renderNoiseBurst } = require("../tests/helpers/tone");
const ONSET = 875;
const timbres = [
  { id: "piano", gain: 0.14, amps: [1, .52, .27, .16, .09], cents: 0, attack: 5 },
  { id: "weak-fundamental", gain: .075, amps: [.17, 1, .39, .22, .12], cents: -8, attack: 7 },
  { id: "soft", gain: .012, amps: [.88, .62, .30, .16, .07], cents: 9, attack: 13 },
  { id: "loud-clean", gain: .4, amps: [1,.52,.27,.16,.09], cents: 0, attack: 5, normalizePeak: .97 }
];
const hz = (midi, cents = 0) => 440 * 2 ** ((midi - 69 + cents / 100) / 12);
function take(rate, midi, t = timbres[0]) {
  const pcm = renderNotes([{ startMs: ONSET, durationMs: 360, frequency: hz(midi, t.cents),
    harmonics: t.amps, amplitude: t.gain, decayMs: 380, attackMs: t.attack }],
    { sampleRate: rate, totalMs: ONSET + 475, noiseAmplitude: .0006, seed: 10799 + midi });
  if (!t.normalizePeak) return pcm;
  const peak = pcm.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  return pcm.map(x => x * t.normalizePeak / peak);
}
function detect(engine, rate, pcm, chunk = 128) {
  const out = { attacks: [], pitches: [] };
  const proc = engine.createProcessor({ sampleRate: rate, twoStage: true, emitObservations: false,
    onEvent(e) { if (e.type === "attack") out.attacks.push(e); if (e.type === "pitch") out.pitches.push(e); } });
  for (let i = 0; i < pcm.length; i += chunk) proc.pushSamples(pcm.subarray(i, i + chunk), i);
  proc.flush();
  return out;
}
function answers(result) {
  return result.pitches.filter(e => e.status === "resolved" && e.effectiveInTargetRange);
}
function negatives(rate) {
  const seconds = 2.8, n = Math.round(rate * seconds);
  const hum = Float32Array.from({ length: n }, (_, i) =>
    .004 * Math.sin(2 * Math.PI * 60 * i / rate) + .002 * Math.sin(2 * Math.PI * 120 * i / rate));
  const clicks = new Float32Array(n);
  for (const t of [1.04, 1.43, 2.12]) clicks[Math.round(t * rate)] = .84;
  return [new Float32Array(n), hum, clicks,
    renderNoiseBurst({ sampleRate: rate, totalMs: seconds * 1000, startMs: 1000, durationMs: 130, seed: 9401 })];
}
const repeats = [1e3, 1250, 1500, 1750, 2200, 2325, 2450, 2575];
function repeatTake(rate) {
  return renderNotes(repeats.map(startMs => ({ startMs, durationMs: 88, decayMs: 145,
    frequency: hz(67), amplitude: .16 })), { sampleRate: rate, totalMs: 3e3, seed: 6143 });
}
function scoreRepeats(r) {
  const hits = new Map();
  for (const e of answers(r)) {
    const i = repeats.findIndex(t => Math.abs(e.attack_timestamp_ms - t) <= 55);
    if (i >= 0 && e.rawMidi === 67) hits.set(i, (hits.get(i) || 0) + 1);
  }
  return { exact: hits.size, extra: answers(r).length - hits.size, total: repeats.length };
}
const nearestRank = (sorted, q) => sorted.length ? Number(sorted[Math.ceil(sorted.length * q) - 1].toFixed(1)) : null;
function run(engine, rate) {
  const groups = {}, latencies = [], exactLatencies = [];
  let duplicate = 0, octave = 0, wrong = 0, missing = 0, stray = 0, negative = 0, outOfRange = 0;
  for (const t of timbres) {
    groups[t.id] = 0;
    for (let midi = 60; midi <= 76; midi++) {
      const r = detect(engine, rate, take(rate, midi, t));
      // First in-time attack, even if it times out. A lucky later answer cannot mask it.
      const attacked = r.attacks.find(e => Math.abs(e.timestamp_ms - ONSET) <= 55);
      const primary = attacked && r.pitches.find(e => e.attack_id === attacked.attack_id);
      const eligible = primary?.status === "resolved" && primary.effectiveInTargetRange;
      const inTime = answers(r).filter(e => Math.abs(e.attack_timestamp_ms - ONSET) <= 55);
      duplicate += Math.max(0, inTime.length - 1);
      stray += answers(r).length - inTime.length;
      if (primary) latencies.push(primary.timestamp_ms - ONSET); // Includes timeout; no invented latency for a missing attack.
      if (eligible && primary.rawMidi === midi) { groups[t.id]++; exactLatencies.push(primary.timestamp_ms - ONSET); }
      else if (!eligible) missing++;
      else if ((primary.rawMidi - midi) % 12 === 0) octave++;
      else wrong++;
    }
  }
  for (const pcm of negatives(rate)) negative += answers(detect(engine, rate, pcm)).length;
  for (const m of [48, 59, 77, 84]) outOfRange += answers(detect(engine, rate, take(rate, m))).length;
  const latency = ls => { ls.sort((a, b) => a - b); return { n: ls.length, p50: nearestRank(ls,.5), p95: nearestRank(ls,.95) }; };
  return { rate, groups, n: timbres.length * 17, missing, octave, wrong, duplicate, stray,
    outOfRangeFalseAnswers: outOfRange, noiseFalseAnswers: negative, repeats: scoreRepeats(detect(engine, rate, repeatTake(rate))),
    onsetToTerminalMs: latency(latencies), onsetToExactMs: latency(exactLatencies) };
}
if (require.main === module) {
  const engine = require(process.env.ONKAN_BENCH_ENGINE ? path.resolve(process.env.ONKAN_BENCH_ENGINE) : "../pitch-engine").OnkanPitchEngine;
  for (const rate of process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [8000, 16000, 22050, 24000, 32000, 44100, 48000]) {
    if (!Number.isInteger(rate) || rate < 8000 || rate > 192000) throw new Error("bad sample rate");
    console.log(JSON.stringify(run(engine, rate)));
  }
}
module.exports = { ONSET, timbres, take, detect, answers, negatives, repeats, repeatTake, scoreRepeats };
