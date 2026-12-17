"use strict";

// Optional offline check; never fetches audio and never runs in the application.
// Reads exactly six licensed archive entries from a SHA-256-pinned file.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { detect, answers, ONSET } = require("./bench_capture_rates");
const source = require("../data/pitch-eval/sources.json").capture_rate_holdout;
const keys = { C4: 60, "D#4": 63, "F#4": 66, A4: 69, C5: 72, "D#5": 75 };
function compare(engine, rate, sourceWavs) {
  const found = [];
  for (const [note, midi] of Object.entries(keys)) {
    const content = sourceWavs[note];
    const samples = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", "pipe:0",
      "-t", "0.65", "-ac", "1", "-ar", String(rate), "-f", "f32le", "pipe:1"], { input: content });
    const n = Math.floor(samples.length / 4);
    const start = Math.round(ONSET / 1000 * rate);
    const pcm = new Float32Array(start + n);
    for (let i = 0; i < n; i++) pcm[start + i] = samples.readFloatLE(4 * i);
    const r = detect(engine, rate, pcm);
    const primary = r.pitches[0];  // No best-of selection or pitch given to engine.
    found.push({ expected: midi, actual: primary?.effectiveInTargetRange ? primary.rawMidi : null,
      terminal: primary?.status || "no_attack", extra: Math.max(0, answers(r).length - 1),
      fromFileStartMs: primary ? Math.round((primary.timestamp_ms - ONSET) * 10) / 10 : null });
  }
  return { rate, takes: found };
}
function main() {
  if (!process.argv[2]) throw new Error("Usage: node scripts/bench_upright_holdout.js PATH_TO_VERIFIED_ARCHIVE.7z");
  const archive = path.resolve(process.argv[2]);
  if (createHash("sha256").update(fs.readFileSync(archive)).digest("hex") !== source.sha256)
    throw new Error("Archive SHA-256 does not match data/pitch-eval/sources.json; refusing to decode.");
  const sourceWavs = {};
  for (const note of Object.keys(keys)) {
    sourceWavs[note] = execFileSync(process.env.SEVEN_ZIP || "7z", ["x", "-so", archive,
      "UprightPianoKW-small-SFZ-20190703/samples/" + note + "vH.wav"], { maxBuffer: 4 * 1024 * 1024 });
    if (sourceWavs[note].toString("ascii", 0, 4) !== "RIFF") throw new Error("Unexpected sample: " + note);
  }
  const engine = require(process.env.ONKAN_BENCH_ENGINE ? path.resolve(process.env.ONKAN_BENCH_ENGINE) : "../pitch-engine").OnkanPitchEngine;
  for (const rate of [8000, 16000, 22050, 32000, 44100, 48000]) console.log(JSON.stringify(compare(engine, rate, sourceWavs)));
}
if (require.main === module) main();
