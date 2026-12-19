"use strict";

/**
 * 「音の変わり目からの attack」の実音フィクスチャを作る。
 *
 * 中身は scripts/lab_melody.js と同じ作り方の旋律（実録音の確かめられた初打を、
 * 指でつないだ弾き方＝レガートで並べ直したもの）を、録音 2 本ぶんだけ短く切り出したもの。
 * 音量がほとんど上がらない変わり目・半音隣・状態機械の確定が遅い音を含む。
 *
 * 素材の選び方は lab_melody.js のまま（検出器を参照しない）。並びは固定の seed で決まる。
 * 生録音は repo へ入れず、足し合わせた旋律だけを 16bit で同梱する。
 *
 *   node scripts/build_legato_fixture.js
 */

const fs = require("node:fs");
const path = require("node:path");

const melody = require("./lab_melody.js");
const { decodeWav } = require("./run_pitch_corpus.js");

const REPO_ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, "tests", "fixtures", "pitch");
const MANIFEST = path.join(REPO_ROOT, "reports", "lab-corpus", "manifest.json");

// 端末と音色の違う 2 本。電子ピアノは基音がゆっくり膨らみ、鳴り始めの位置を取り違えやすい。
const SESSIONS = ["20260922T141326Z-be87", "20260922T141944Z-20a0"];
const MODE = "legato";
const IOI_MS = 300;
const NOTES = 14;
const SEED = 1234 + IOI_MS;

function encodePcm16(samples, sampleRate) {
  const bytes = samples.length * 2;
  const b = Buffer.alloc(44 + bytes);
  b.write("RIFF", 0, "ascii"); b.writeUInt32LE(36 + bytes, 4); b.write("WAVE", 8, "ascii");
  b.write("fmt ", 12, "ascii"); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * 2, 28);
  b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii"); b.writeUInt32LE(bytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    let v = samples[i];
    if (!isFinite(v)) v = 0;
    if (v > 1) v = 1;
    if (v < -1) v = -1;
    b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return b;
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const sets = melody.collectSets(manifest).filter((set) => SESSIONS.some((id) => set.key.endsWith(id)));
  if (sets.length !== SESSIONS.length) throw new Error(`素材の録音が ${sets.length} 本しか見つからない`);
  const items = [];
  const parts = [];
  let sampleRate = null;
  let offset = 0;
  for (const set of sets) {
    const decoded = decodeWav(fs.readFileSync(path.join(REPO_ROOT, set.wav)));
    if (sampleRate !== null && decoded.sampleRate !== sampleRate) throw new Error("sample rate が揃っていない");
    sampleRate = decoded.sampleRate;
    const built = melody.buildMelody(decoded.samples, sampleRate, set, MODE, IOI_MS, NOTES, SEED);
    items.push({
      device: set.device, timbre: set.timbre, offset_samples: offset, length_samples: built.samples.length,
      notes: built.notes.map((note) => ({ onset_ms: Math.round(note.onset_ms * 10) / 10, midi: note.midi }))
    });
    parts.push(built.samples);
    offset += built.samples.length;
  }
  const merged = new Float32Array(offset);
  let at = 0;
  for (const part of parts) { merged.set(part, at); at += part.length; }

  const file = "legato-melody.wav";
  fs.writeFileSync(path.join(OUT_DIR, file), encodePcm16(merged, sampleRate));
  const fixture = { sample_rate: sampleRate, mode: MODE, ioi_ms: IOI_MS, file, items };
  const js = [
    "\"use strict\";",
    "",
    "/**",
    " * 実録音の打鍵をレガートで並べ直した旋律（半合成）。",
    " * 生成は scripts/build_legato_fixture.js。notes は旋律ごとの発音時刻と音。",
    " */",
    "",
    `module.exports = ${JSON.stringify(fixture, null, 2)};`,
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "legato-melody.js"), js, "utf8");
  process.stdout.write(`  ${file}  ${items.map((i) => `${i.device}/${i.timbre} ${i.notes.length} 音`).join("、")}  `
    + `${(fs.statSync(path.join(OUT_DIR, file)).size / 1024).toFixed(0)} KB\n`);
  return 0;
}

if (require.main === module) process.exitCode = main();
