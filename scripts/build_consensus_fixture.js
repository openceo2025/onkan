"use strict";

/**
 * 「合意による受理」の回帰フィクスチャを作る。
 *
 * 入れるもの:
 *   strikes  期待音が鳴ったと音声から確かめられた初打のうち、合意を切った状態
 *            （pitchConsensusWindows: 0）では締切までに答えが出ないもの全部。
 *            合意を入れても拾えない打鍵も外さない。「いま拾えているもの」だけを残すと、
 *            合意が効かなくなっても気付けない材料になる。
 *   phantoms 生活雑音の中の E4 の打鍵で、整数分の 1 の幻（A2）が 5 窓続けて 1 位になる箇所。
 *            ここで合意させると、本物の打鍵を音域外の音として確定させてしまう。
 *   tails    離鍵の音などで attack が立ち、まだ鳴っている前の音が 1 位に居続ける箇所。
 *            ここで合意させると、押さえていただけの音にもう一度答えが出る。
 *
 * 打鍵の位置は manifest の測定（検出器を使わない）から取る。phantoms と tails は
 * 出来事の時刻を指で指定してある（どの録音の何 ms か）。
 * 生録音は repo へ入れず、前後だけを同梱する。
 *
 *   node scripts/lab_corpus.js eval --options reports/lab-corpus/opts/before_2026-11.json --label noconsensus
 *   node scripts/build_consensus_fixture.js reports/lab-corpus/<上の結果>/results.json
 */

const fs = require("node:fs");
const path = require("node:path");

const { decodeWav } = require("./run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");

const REPO_ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, "tests", "fixtures", "pitch");
const MANIFEST = path.join(REPO_ROOT, "reports", "lab-corpus", "manifest.json");
const SR = 48000;
// 前置きは雑音床が落ち着くだけの長さを取る。校正なしで流すので、床は初期値から
// 抜粋自身の静かな区間へ 260ms の時定数で下がる。
const PRE_MS = 900;
const POST_MS = 450;

// 抜粋だけを流しても同じことが起きる箇所だけを載せる。全量の中では起きても、
// 抜粋では雑音床や基準ピッチの状態が違って再現しない箇所は、守りにならないので入れない。
const PHANTOMS = [
  { wav: "data/lab-recordings/session-2026-09-21/p20lite/onkan-lab-20260921T112859Z-99d9-48000hz.wav", at_ms: 299024, played: "E4", phantom: "A2" }
];

const TAILS = [
  { wav: "data/lab-recordings/session-2026-09-21/p20lite/onkan-lab-20260921T110422Z-9c62-48000hz.wav", at_ms: 17019, sounding: "C4" }
];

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
  if (!argv[0]) {
    process.stderr.write("usage: node scripts/build_consensus_fixture.js <合意を切った eval の results.json>\n");
    return 2;
  }
  const results = JSON.parse(fs.readFileSync(path.resolve(argv[0]), "utf8"));
  if (results.options.pitchConsensusWindows !== 0) {
    throw new Error("合意を切った状態（pitchConsensusWindows: 0）の結果を渡すこと");
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const wavOf = new Map();
  for (const group of manifest.groups) {
    for (const member of group.members) wavOf.set(`${group.id}|${member.device}`, member.wav);
  }

  const pre = Math.round((PRE_MS / 1000) * SR);
  const post = Math.round((POST_MS / 1000) * SR);
  const clip = pre + post;
  const picks = [];
  for (const trial of results.strike_trials) {
    if (!trial.labeled || trial.result !== "timeout") continue;
    picks.push({
      kind: "strike", wav: wavOf.get(`${trial.group}|${trial.device}`), at_ms: trial.tone_ms,
      note: core.midiToNote(trial.expected_midi), device: trial.device, timbre: trial.timbre
    });
  }
  for (const item of PHANTOMS) picks.push({ kind: "phantom", ...item });
  for (const item of TAILS) picks.push({ kind: "tail", ...item });

  const cache = new Map();
  const load = (rel) => {
    if (!cache.has(rel)) cache.set(rel, decodeWav(fs.readFileSync(path.join(REPO_ROOT, rel))));
    return cache.get(rel);
  };
  const usable = picks.filter((pick) => {
    const decoded = load(pick.wav);
    if (decoded.sampleRate !== SR) return false;
    const at = Math.round((pick.at_ms / 1000) * SR);
    return at - pre >= 0 && at + post <= decoded.samples.length;
  });

  const merged = new Float32Array(clip * usable.length);
  const items = usable.map((pick, index) => {
    const decoded = load(pick.wav);
    const at = Math.round((pick.at_ms / 1000) * SR);
    merged.set(decoded.samples.subarray(at - pre, at + post), index * clip);
    const item = { index, kind: pick.kind, anchor_offset_samples: pre };
    if (pick.kind === "strike") Object.assign(item, { note: pick.note, device: pick.device, timbre: pick.timbre });
    if (pick.kind === "phantom") Object.assign(item, { played: pick.played, phantom: pick.phantom });
    if (pick.kind === "tail") Object.assign(item, { sounding: pick.sounding });
    return item;
  });

  const file = "consensus-strikes.wav";
  fs.writeFileSync(path.join(OUT_DIR, file), encodePcm16(merged, SR));
  const fixture = { sample_rate: SR, pre_ms: PRE_MS, post_ms: POST_MS, clip_samples: clip, file, items };
  const js = [
    "\"use strict\";",
    "",
    "/**",
    " * 「合意による受理」の回帰フィクスチャ。",
    " *   strike  : 合意を切ると締切までに答えが出ない、実録音の確かめられた初打。",
    " *   phantom : 整数分の 1 の幻が 1 位に居続ける打鍵。幻で確定してはならない。",
    " *   tail    : 鳴り続けている前の音が 1 位に居続ける箇所。答えを出してはならない。",
    " * 生成は scripts/build_consensus_fixture.js。",
    " */",
    "",
    `module.exports = ${JSON.stringify(fixture, null, 2)};`,
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "consensus-strikes.js"), js, "utf8");
  const counts = {};
  for (const item of items) counts[item.kind] = (counts[item.kind] || 0) + 1;
  process.stdout.write(`  ${file}  ${JSON.stringify(counts)}  ${(fs.statSync(path.join(OUT_DIR, file)).size / 1024).toFixed(0)} KB\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
