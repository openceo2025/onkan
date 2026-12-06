"use strict";

/**
 * 生活雑音のうち、検出器が「音名が付いた答え」を出してしまった箇所を切り出す。
 *
 * 何も弾いていないのだから、正解は常に「検出しない」である。ラベルの曖昧さが無く、
 * 判定の境界そのものを突いているので、易しい打鍵の寄せ集めより退行感度が高い。
 * 生録音は repo へ入れず、誤受理の前後だけを同梱する。
 */

const fs = require("node:fs");
const path = require("node:path");

const replay = require("./replay_lab_recordings.js");
const { decodeWav } = require("./run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");

const OUT_DIR = path.join(__dirname, "..", "tests", "fixtures", "pitch");
const SR = 48000;
const PRE_MS = 300;
const POST_MS = 420;
const PER_DEVICE = 12;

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

function main(argv) {
  const sources = [
    ["R5G", argv[0] || "data/lab-recordings/session-2026-09-21/R5G/onkan-lab-20260921T110951Z-6389-48000hz.wav"],
    ["chromebook", argv[1] || "data/lab-recordings/session-2026-09-21/chromebook/onkan-lab-20260921T110949Z-991f-48000hz.wav"]
  ];
  const pre = Math.round((PRE_MS / 1000) * SR);
  const post = Math.round((POST_MS / 1000) * SR);
  const clip = pre + post;
  const manifest = { sample_rate: SR, pre_ms: PRE_MS, post_ms: POST_MS, clip_samples: clip, devices: [] };

  for (const [label, file] of sources) {
    const decoded = decodeWav(fs.readFileSync(path.resolve(file)));
    // 受理条件を外した素の状態で拾えるものを対象にする。ここを現在の設定で絞ると、
    // 「いま落とせているもの」しか残らず、緩めた瞬間に気付けないフィクスチャになる。
    const hits = replay.replayStream(decoded.samples, SR, { pitchStabilitySpanMs: 0 }).detections
      .filter((d) => d.lab_event && d.lab_event.raw_note && !d.lab_event.reject_reason)
      .filter((d) => {
        const midi = core.noteToMidi(d.lab_event.raw_note);
        return midi >= core.TARGET_MIN_MIDI && midi <= core.TARGET_MAX_MIDI;
      })
      .filter((d) => {
        const at = Math.round((d.attack_time_ms / 1000) * SR);
        return at - pre >= 0 && at + post <= decoded.samples.length;
      });

    // 時間で散らして採る。同じ物音の連続だけを集めない。
    const step = Math.max(1, Math.floor(hits.length / PER_DEVICE));
    const picked = [];
    for (let i = 0; i < hits.length && picked.length < PER_DEVICE; i += step) picked.push(hits[i]);

    const merged = new Float32Array(clip * picked.length);
    const items = [];
    picked.forEach((d, index) => {
      const at = Math.round((d.attack_time_ms / 1000) * SR);
      merged.set(decoded.samples.subarray(at - pre, at + post), index * clip);
      items.push({ index, attack_offset_samples: pre, heard_as: d.lab_event.raw_note });
    });
    const out = `noise-false-accepts-${label}.wav`;
    fs.writeFileSync(path.join(OUT_DIR, out), encodePcm16(merged, SR));
    manifest.devices.push({ label, file: out, items });
    process.stdout.write(`  ${label.padEnd(12)} 誤受理 ${hits.length} 件から ${picked.length} 件を採用  ${out}  ${(fs.statSync(path.join(OUT_DIR, out)).size / 1024).toFixed(0)} KB\n`);
  }

  const js = [
    "\"use strict\";",
    "",
    "/**",
    " * 生活雑音のうち、受理条件を外した状態では音名付きの答えが出てしまう箇所。",
    " * 何も弾いていないので正解は常に「検出しない」である。",
    " * 生成は scripts/build_noise_fixture.js。",
    " */",
    "",
    `module.exports = ${JSON.stringify(manifest, null, 2)};`,
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "noise-false-accepts.js"), js, "utf8");
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
