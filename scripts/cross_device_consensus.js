"use strict";
// 同時収録の 3 台を突き合わせ、多数決で「実際に鳴った音」を決める調査。
const fs = require("fs");
const replay = require("./replay_lab_recordings.js");
const core = require("../pitch-lab/core.js");
const { decodeWav } = require("./run_pitch_corpus.js");

const dir = process.argv[2] || "data/lab-recordings/test_4device/";
const DEVICES = [
  ["p20lite", "233556Z"],
  ["R5G", "233559Z"],
  ["chromebook", "233601Z"]
];

const streams = DEVICES.map(([label, id]) => {
  const wav = fs.readdirSync(dir).find((f) => f.includes(id) && f.endsWith(".wav"));
  const js = fs.readdirSync(dir).find((f) => f.includes(id) && f.endsWith(".jsonl"));
  const d = decodeWav(fs.readFileSync(dir + wav));
  const det = replay.replayStream(d.samples, 48000, {}).detections
    .filter((x) => x.lab_event && x.lab_event.raw_note)
    .map((x) => ({ t: x.attack_time_ms, note: x.lab_event.raw_note }));
  return { label, id, det, parsed: core.fromJsonl(fs.readFileSync(dir + js, "utf8")) };
});

// 基準 (p20lite) に対する遅れを、検出時刻そのものから推定する。
// 一致数が最大になる遅れを選ぶ。包絡の相互相関より打鍵に忠実。
function bestLag(ref, other) {
  let best = 0, bestHit = -1;
  for (const a of ref.det) {
    for (const b of other.det) {
      const lag = b.t - a.t;
      let hit = 0;
      for (const x of ref.det) {
        if (other.det.some((y) => Math.abs(y.t - (x.t + lag)) <= 200)) hit += 1;
      }
      if (hit > bestHit) { bestHit = hit; best = lag; }
    }
  }
  return { lag: best, hits: bestHit };
}

const ref = streams[0];
for (const s of streams) {
  if (s === ref) { s.lag = 0; s.hits = ref.det.length; continue; }
  const r = bestLag(ref, s);
  s.lag = r.lag; s.hits = r.hits;
}

console.log("=== 検出時刻から求めた遅れ ===");
for (const s of streams) {
  console.log(`  ${s.label.padEnd(12)} 遅れ ${(s.lag / 1000).toFixed(3)} 秒   基準と一致した打鍵 ${s.hits}/${ref.det.length}`);
}

// 基準の各打鍵に他端末の検出を対応付け、多数決を取る。
const takes = ref.parsed.takes;
const rows = [];
for (const a of ref.det) {
  const notes = streams.map((s) => {
    if (s === ref) return a.note;
    const m = s.det.filter((y) => Math.abs(y.t - (a.t + s.lag)) <= 200)
      .sort((x, y) => Math.abs(x.t - (a.t + s.lag)) - Math.abs(y.t - (a.t + s.lag)))[0];
    return m ? m.note : null;
  });
  const tally = {};
  for (const n of notes) if (n) tally[n] = (tally[n] || 0) + 1;
  const top = Object.entries(tally).sort((x, y) => y[1] - x[1])[0];
  rows.push({ t: a.t, notes, consensus: top ? top[0] : null, votes: top ? top[1] : 0 });
}

const full = rows.filter((r) => r.votes === 3).length;
const two = rows.filter((r) => r.votes === 2).length;
const none = rows.filter((r) => r.votes <= 1).length;
console.log("");
console.log("=== 3 台の一致 ===");
console.log(`  全会一致 ${full} / 2 台一致 ${two} / 割れた ${none}   （基準の打鍵 ${rows.length} 件）`);

console.log("");
console.log("=== 一致しなかった打鍵 ===");
console.log("  時刻(s)  p20lite  R5G   chromebook  多数決");
for (const r of rows.filter((x) => x.votes < 3)) {
  console.log("  " + (r.t / 1000).toFixed(1).padStart(7)
    + "  " + String(r.notes[0]).padEnd(8) + String(r.notes[1]).padEnd(6) + String(r.notes[2]).padEnd(11)
    + (r.consensus || "-") + " (" + r.votes + "票)");
}

// 期待音との突き合わせ。ユーザーは p20lite の進捗に合わせて弾いている。
console.log("");
console.log("=== 多数決 vs 出題（打鍵ミスの特定）===");
let mis = 0, agree = 0;
for (let i = 0; i < Math.min(rows.length, takes.length); i += 1) {
  const t = takes[i];
  if (!t || !rows[i].consensus) continue;
  if (rows[i].votes < 2) continue;
  if (rows[i].consensus === t.expected_note) { agree += 1; continue; }
  mis += 1;
  const diff = core.noteToMidi(rows[i].consensus) - core.noteToMidi(t.expected_note);
  console.log(`  出題 ${t.expected_note.padEnd(4)} → 3台の総意 ${rows[i].consensus.padEnd(4)} (${diff > 0 ? "+" : ""}${diff}半音)  ${rows[i].votes}票`);
}
console.log(`  出題どおり ${agree} 件 / 総意が出題と違う ${mis} 件`);

// 対応付けの ずれ を総当たりで直してから、もう一度突き合わせる。
console.log("");
console.log("=== 対応付けのずれを補正して再突合 ===");
let bestOff = 0, bestMatch = -1;
for (let off = -3; off <= 3; off += 1) {
  let m = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const t = takes[i + off];
    if (!t || !rows[i].consensus || rows[i].votes < 2) continue;
    if (rows[i].consensus === t.expected_note) m += 1;
  }
  if (m > bestMatch) { bestMatch = m; bestOff = off; }
}
console.log(`  最良のずれ ${bestOff}   出題と一致した打鍵 ${bestMatch} / ${rows.length}`);
console.log("");
console.log("  出題と違う打鍵（＝打鍵ミス、または検出誤り）:");
let n = 0;
for (let i = 0; i < rows.length; i += 1) {
  const t = takes[i + bestOff];
  if (!t || !rows[i].consensus || rows[i].votes < 2) continue;
  if (rows[i].consensus === t.expected_note) continue;
  const diff = core.noteToMidi(rows[i].consensus) - core.noteToMidi(t.expected_note);
  console.log(`    ${(rows[i].t / 1000).toFixed(1).padStart(6)}s  出題 ${t.expected_note.padEnd(4)} → 総意 ${rows[i].consensus.padEnd(4)} (${diff > 0 ? "+" : ""}${diff}半音, ${rows[i].votes}票)`);
  n += 1;
}
console.log(`  計 ${n} 件 = ${(100 * n / rows.length).toFixed(1)}%`);
