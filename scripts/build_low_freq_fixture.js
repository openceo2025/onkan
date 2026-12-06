"use strict";

/**
 * 静かな部屋の無音を 2 台同時に録った素材から、attack を二つに分けて切り出す。
 *
 *  - corroborated: もう 1 台にも同じ時刻で出た。部屋で実際に鳴った音である。
 *    低域棄却で落としてはいけない。
 *  - device_only : 片方にしか出ない。端末側の低域うなりであり、落としてよい。
 *
 * 正解はどちらも「その端末の attack がどちらの群に属するか」だけで決まり、
 * 検出器の設定を一切参照しない。設定で分けると、いま落とせているものしか
 * 残らないフィクスチャになり、緩めた瞬間に気付けない。
 *
 * 生録音は repo へ入れず、attack の前後だけを同梱する。
 */

const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("./run_pitch_corpus.js");

const T = OnkanPitchEngine.__test;
const OUT_DIR = path.join(__dirname, "..", "tests", "fixtures", "pitch");
const SR = 48000;
// 基準値の追従は 220ms なので、前を 400ms 取れば切り出しても同じ判定に落ち着く。
const PRE_MS = 400;
const POST_MS = 500;
const PER_CLASS = 10;
const MATCH_TOLERANCE_MS = 60;
// 端末の録音開始はそろっていない。ずれは一致数が最大になる位置から求める。
const SEARCH_MS = 12000;
const SEARCH_STEP_MS = 5;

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

/**
 * attack だけを取り出す。低域棄却は無効にする。
 * ここで現在の設定を効かせると、棄却済みのものが素材から消えてしまう。
 */
function attackTimes(samples, sampleRate) {
  const opts = OnkanPitchEngine.getDefaults();
  opts.attackLowFreqRejectDb = Number.POSITIVE_INFINITY;
  const filter = T.createFilterChain(opts, sampleRate);
  const detector = T.createAttackDetector(opts, sampleRate);
  const out = [];
  for (let i = 0; i < samples.length; i += 1) {
    const attack = detector.pushSample(filter.processSample(samples[i]), samples[i]);
    if (attack) out.push(attack.timeMs);
  }
  return out;
}

/** 一致数が最大になるずれ。偶然の水準も返して、山が本物かどうかを見えるようにする。 */
function bestOffset(a, b) {
  const matches = (offset) => a.reduce(
    (n, t) => n + (b.some((u) => Math.abs(u - (t + offset)) <= MATCH_TOLERANCE_MS) ? 1 : 0), 0
  );
  let best = { offsetMs: 0, matched: -1 };
  for (let offset = -SEARCH_MS; offset <= SEARCH_MS; offset += SEARCH_STEP_MS) {
    const n = matches(offset);
    if (n > best.matched) best = { offsetMs: offset, matched: n };
  }
  let sum = 0;
  let count = 0;
  for (let offset = -SEARCH_MS; offset <= SEARCH_MS; offset += SEARCH_STEP_MS) {
    if (Math.abs(offset - best.offsetMs) < 2000) continue;
    sum += matches(offset); count += 1;
  }
  return { ...best, chance: count ? sum / count : 0 };
}

function spread(list, limit) {
  if (list.length <= limit) return list.slice();
  const step = list.length / limit;
  const picked = [];
  for (let i = 0; picked.length < limit && Math.floor(i) < list.length; i += step) picked.push(list[Math.floor(i)]);
  return picked;
}

function main(argv) {
  const subject = argv[0] ||
    "data/lab-recordings/session-2026-09-22/chromebook無音/onkan-lab-20260922T101647Z-920f-48000hz.wav";
  const witness = argv[1] ||
    "data/lab-recordings/session-2026-09-22/R5G無音/onkan-lab-20260922T101644Z-da6f-48000hz.wav";

  const subjectPcm = decodeWav(fs.readFileSync(path.resolve(subject)));
  const witnessPcm = decodeWav(fs.readFileSync(path.resolve(witness)));
  const subjectAttacks = attackTimes(subjectPcm.samples, SR);
  const witnessAttacks = attackTimes(witnessPcm.samples, SR);
  const offset = bestOffset(witnessAttacks, subjectAttacks);
  process.stdout.write(
    `  ずれ ${offset.offsetMs}ms  一致 ${offset.matched}/${witnessAttacks.length}` +
    `  偶然の水準 ${offset.chance.toFixed(1)}\n`
  );

  const pre = Math.round((PRE_MS / 1000) * SR);
  const post = Math.round((POST_MS / 1000) * SR);
  const clip = pre + post;
  const shifted = witnessAttacks.map((t) => t + offset.offsetMs);
  const inside = (t) => {
    const at = Math.round((t / 1000) * SR);
    return at - pre >= 0 && at + post <= subjectPcm.samples.length;
  };
  const corroborated = subjectAttacks.filter(
    (t) => inside(t) && shifted.some((u) => Math.abs(u - t) <= MATCH_TOLERANCE_MS));
  const deviceOnly = subjectAttacks.filter(
    (t) => inside(t) && !shifted.some((u) => Math.abs(u - t) <= MATCH_TOLERANCE_MS));

  const items = [];
  const picked = [
    ...spread(corroborated, PER_CLASS).map((t) => ({ t, kind: "corroborated" })),
    ...spread(deviceOnly, PER_CLASS).map((t) => ({ t, kind: "device_only" }))
  ];
  const merged = new Float32Array(clip * picked.length);
  picked.forEach((item, index) => {
    const at = Math.round((item.t / 1000) * SR);
    merged.set(subjectPcm.samples.subarray(at - pre, at + post), index * clip);
    items.push({ index, kind: item.kind, attack_offset_samples: pre });
  });

  const file = "low-freq-attacks-chromebook.wav";
  fs.writeFileSync(path.join(OUT_DIR, file), encodePcm16(merged, SR));
  const manifest = {
    sample_rate: SR,
    pre_ms: PRE_MS,
    post_ms: POST_MS,
    clip_samples: clip,
    offset_ms: offset.offsetMs,
    matched: offset.matched,
    witness_attacks: witnessAttacks.length,
    chance_level: Number(offset.chance.toFixed(2)),
    file,
    items
  };
  const js = [
    "\"use strict\";",
    "",
    "/**",
    " * 静かな部屋の無音を 2 台同時に録った素材。",
    " * corroborated はもう 1 台にも同じ時刻で出た＝部屋で実際に鳴った音、",
    " * device_only は片方にしか出ない＝端末側の低域うなりである。",
    " * 生成は scripts/build_low_freq_fixture.js。",
    " */",
    "",
    `module.exports = ${JSON.stringify(manifest, null, 2)};`,
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "low-freq-attacks.js"), js, "utf8");
  process.stdout.write(
    `  裏付けあり ${corroborated.length} 件 / 端末のみ ${deviceOnly.length} 件 から ` +
    `${items.filter((i) => i.kind === "corroborated").length}+${items.filter((i) => i.kind === "device_only").length} 件を採用` +
    `  ${file}  ${(fs.statSync(path.join(OUT_DIR, file)).size / 1024).toFixed(0)} KB\n`
  );
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { attackTimes, bestOffset };
