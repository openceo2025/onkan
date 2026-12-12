"use strict";

/**
 * 実録音の打鍵を並べ直した旋律ベンチ（半合成）。
 *
 * なぜ要るか:
 *   lab の実録音は、1 音弾いて答えを待ち、1.5 秒以上あけて次を弾いたものしか無い。
 *   曲を続けて弾くときに起きること（前の音が鳴り終わらないうちに次が来る）は、
 *   その録音をいくら流しても測れない。実測では、単独なら 98% 読める打鍵が、
 *   レガートで間隔 300ms に並べただけで 37% まで落ちていた。落ちた分のほとんどは
 *   誤答ではなく「打鍵があったと気付かない」（attack が立たない）である。
 *
 * 何をしているか:
 *   manifest に固定してある「期待音が鳴ったと音声から確かめられた初打」を素材にし、
 *   同じ録音の中の打鍵どうしを、間隔と重なり方を変えて足し合わせる。
 *     isolated  1.5 秒間隔。素材そのものが単独で読めるかの基準。
 *     detached  次の音の 30ms 前に前の音を切る（ノンレガート）。
 *     legato    次の音が出てから 100ms だけ前の音を残す（指でつなぐ）。
 *     pedal     前の音を自然に減衰させたまま重ねる（ペダル）。
 *   既定では同じ音を続けない。--repeat 0.3 のように割合を渡すと、その割合で直前と同じ音を
 *   続ける（同じ鍵は押さえたまま弾き直せないので、同じ音の前では legato でも前の音を切る）。
 *   同じ音の連続は音量の立ち上がりだけが頼りで、変わり目からの attack は効かない。
 *   成績は「同じ音の連続」の行に分けて出す。
 *
 * 素材の選び方は検出器を一切参照しない。
 *   - 鳴り始めの直前が静かな打鍵だけを使う（前の音の残りや打撃音が切り出しに入らない）。
 *   - 切り出しの途中でもう一度立ち上がる打鍵（弾き直し）は使わない。
 *   - 雑音の床は、その録音の中で一番静かな 1 秒を往復で敷く。
 *
 * 限界:
 *   足し合わせなので、2 音が同時に鳴ったときの弦や響板の相互作用、離鍵の機械音、
 *   端末の自動音量調整は入らない。雑音の床は重なった音の数だけ足される。
 *   実際に続けて弾いた録音の代わりにはならないが、同じ PCM で設定を比べる材料にはなる。
 *
 *   node scripts/lab_melody.js [--options f.json] [--baseline base.json] [--label name]
 *                              [--modes isolated,detached,legato,pedal] [--ioi 500,300,200] [--notes 40]
 *                              [--repeat 0.3] [--gap 30]
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Worker, isMainThread, parentPort } = require("node:worker_threads");

const REPO_ROOT = path.join(__dirname, "..");
const MANIFEST = path.join(REPO_ROOT, "reports", "lab-corpus", "manifest.json");
const OUT_DIR = path.join(REPO_ROOT, "reports", "lab-melody");

const PRE_MS = 60;
const CLIP_MS = 1300;
const LEAD_MS = 1600;
const ISOLATED_IOI_MS = 1500;
const DETACHED_GAP_MS = 30;
const LEGATO_OVERLAP_MS = 100;
const QUIET_PRE_RATIO = 2;
const RESTRIKE_RISE_DB = 6;
const MIN_CLIPS = 20;
const MIN_PITCHES = 4;
// 音符に属する attack を探す範囲。変わり目からの attack は発音から遅れて立つので、
// 次の音の手前まで（最大 250ms）を見る。
const MATCH_BEFORE_MS = 60;
const MATCH_AFTER_MS = 250;

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function rms(samples, from, to) {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** 録音の中で一番静かな区間。端は避ける。 */
function quietest(samples, length) {
  const hop = Math.round(length / 4);
  const energy = [];
  for (let i = 0; i + hop <= samples.length; i += hop) {
    let sum = 0;
    for (let j = i; j < i + hop; j += 1) sum += samples[j] * samples[j];
    energy.push(sum);
  }
  let best = null;
  for (let i = 8; i + 4 <= energy.length - 8; i += 1) {
    const total = energy[i] + energy[i + 1] + energy[i + 2] + energy[i + 3];
    if (!best || total < best.total) best = { total, start: i * hop };
  }
  best.rms = Math.sqrt(best.total / length);
  return best;
}

/** 切り出しの途中でもう一度立ち上がっていないか（弾き直しが入っていないか）。 */
function hasRestrike(samples, sampleRate, from, to) {
  const block = Math.round(0.02 * sampleRate);
  let floor = Infinity;
  for (let p = from + Math.round(0.15 * sampleRate); p + block <= to; p += block) {
    const db = 20 * Math.log10(rms(samples, p, p + block) + 1e-9);
    if (db - floor >= RESTRIKE_RISE_DB) return true;
    if (db < floor) floor = db;
  }
  return false;
}

/** manifest から素材（録音ごとの打鍵の切り出し位置）を集める。 */
function collectSets(manifest) {
  const { decodeWav } = require("./run_pitch_corpus.js");
  const sets = [];
  for (const group of manifest.groups) {
    if (!group.labeled) continue;
    for (const member of group.members) {
      if (!member.usable || !member.strikes) continue;
      const decoded = decodeWav(fs.readFileSync(path.join(REPO_ROOT, member.wav)));
      const sr = decoded.sampleRate;
      const quiet = quietest(decoded.samples, sr);
      const clips = [];
      for (const window of group.windows) {
        const strike = member.strikes[window.take_id];
        if (!strike || !strike.verified) continue;
        const midi = window.expected_midi + group.transposition_semitones;
        if (midi < 60 || midi > 76) continue;
        const at = Math.round((strike.tone_ms / 1000) * sr);
        const from = at - Math.round((PRE_MS / 1000) * sr);
        const to = from + Math.round((CLIP_MS / 1000) * sr);
        if (from - Math.round(0.2 * sr) < 0 || to > decoded.samples.length) continue;
        const before = rms(decoded.samples, at - Math.round(0.2 * sr), at - Math.round(0.04 * sr));
        if (before > QUIET_PRE_RATIO * quiet.rms) continue;
        if (hasRestrike(decoded.samples, sr, at, to)) continue;
        clips.push({ at, midi });
      }
      const pitches = new Set(clips.map((c) => c.midi));
      if (clips.length < MIN_CLIPS || pitches.size < MIN_PITCHES) continue;
      sets.push({
        key: `${member.device} / ${member.timbre} / ${group.folder} / ${member.session_id}`,
        wav: member.wav, device: member.device, timbre: member.timbre, environment: member.environment,
        quiet_start: quiet.start, clips
      });
    }
  }
  return sets;
}

function buildMelody(samples, sampleRate, set, mode, ioiMs, count, seed, repeat, gapMs) {
  const gap = gapMs > 0 ? gapMs : DETACHED_GAP_MS;
  const rand = rng(seed);
  const byMidi = new Map();
  for (const clip of set.clips) {
    if (!byMidi.has(clip.midi)) byMidi.set(clip.midi, []);
    byMidi.get(clip.midi).push(clip);
  }
  const pitches = [...byMidi.keys()].sort((a, b) => a - b);
  const ms = (value) => Math.round((value / 1000) * sampleRate);
  const lead = ms(LEAD_MS);
  const ioi = ms(ioiMs);
  const pre = ms(PRE_MS);
  const clipLen = ms(CLIP_MS);
  const total = lead + count * ioi + clipLen + sampleRate;
  const out = new Float32Array(total);
  const floorLen = sampleRate;
  for (let i = 0; i < total; i += 1) {
    const j = i % (2 * floorLen);
    out[i] = samples[set.quiet_start + (j < floorLen ? j : 2 * floorLen - 1 - j)];
  }
  const notes = [];
  // 先に音の並びを決める。同じ音が次に来る音は、次の音の前で切る必要がある。
  const plan = [];
  let previous = null;
  for (let k = 0; k < count; k += 1) {
    let midi;
    const again = repeat > 0 && previous !== null && rand() < repeat;
    if (again) midi = previous;
    else do { midi = pitches[Math.floor(rand() * pitches.length)]; } while (midi === previous);
    const list = byMidi.get(midi);
    plan.push({ midi, clip: list[Math.floor(rand() * list.length)], repeat: again });
    previous = midi;
  }
  for (let k = 0; k < count; k += 1) {
    const { midi, clip } = plan[k];
    const sameNext = k + 1 < count && plan[k + 1].midi === midi;
    const src = clip.at - pre;
    const dst = lead + k * ioi - pre;
    let len = clipLen;
    let fade = ms(20);
    if (mode === "detached" || mode === "isolated" || (sameNext && mode === "legato")) {
      len = Math.min(clipLen, ioi - ms(gap) + pre);
    } else if (mode === "legato") { len = Math.min(clipLen, ioi + pre + ms(LEGATO_OVERLAP_MS)); fade = ms(60); }
    const fadeIn = ms(5);
    for (let i = 0; i < len; i += 1) {
      let gain = 1;
      if (i < fadeIn) gain = i / fadeIn;
      if (i > len - fade) gain = (len - i) / fade;
      out[dst + i] += samples[src + i] * gain;
    }
    notes.push({ onset_ms: ((lead + k * ioi) / sampleRate) * 1000, midi, repeat: plan[k].repeat });
  }
  return { samples: out, notes };
}

function detect(pcm, sampleRate, options) {
  const { OnkanPitchEngine } = require("../pitch-engine.js");
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { if (event.type === "attack" || event.type === "pitch") events.push(event); }
  });
  for (let offset = 0; offset < pcm.length; offset += 4096) {
    processor.pushSamples(pcm.subarray(offset, Math.min(offset + 4096, pcm.length)), offset);
  }
  processor.flush();
  const terminal = new Map();
  for (const event of events) if (event.type === "pitch") terminal.set(event.attack_id, event);
  return events.filter((e) => e.type === "attack").map((attack) => {
    const pitch = terminal.get(attack.attack_id);
    return {
      t: attack.timestamp_ms,
      source: attack.source || "energy",
      status: pitch.status,
      midi: pitch.rawMidi,
      answer: pitch.status === "resolved" && pitch.rawInTargetRange && !pitch.clipping,
      answered_at: pitch.timestamp_ms
    };
  });
}

function emptyTally() {
  return {
    notes: 0, exact: 0, octave: 0, other: 0, timeout: 0, missed: 0, stray: 0, by_source: {}, delays: [],
    // 直前と同じ音だった音符だけの内訳。
    repeat: { notes: 0, exact: 0, octave: 0, other: 0, timeout: 0, missed: 0 }
  };
}

/** 音符ごとに、その音に属する attack の結末で採点する。 */
function scoreMelody(melody, attacks, tally) {
  const used = new Set();
  melody.notes.forEach((note, index) => {
    const next = melody.notes[index + 1];
    const until = Math.min(note.onset_ms + MATCH_AFTER_MS, (next ? next.onset_ms : Infinity) - MATCH_BEFORE_MS);
    const near = attacks.filter((a) => a.t >= note.onset_ms - MATCH_BEFORE_MS && a.t < until);
    near.forEach((a) => used.add(a));
    const answer = near.find((a) => a.answer);
    let result;
    if (answer) result = answer.midi === note.midi ? "exact" : ((answer.midi - note.midi) % 12 === 0 ? "octave" : "other");
    else result = near.length ? "timeout" : "missed";
    tally.notes += 1;
    tally[result] += 1;
    if (note.repeat) {
      tally.repeat.notes += 1;
      tally.repeat[result] += 1;
    }
    const source = answer ? answer.source : (near[0] ? near[0].source : "none");
    const key = `${source}:${result}`;
    tally.by_source[key] = (tally.by_source[key] || 0) + 1;
    if (result === "exact") tally.delays.push(answer.answered_at - note.onset_ms);
  });
  // どの音符にも属さない答え。押さえているだけの音への重ねての答えや、物音への答え。
  tally.stray += attacks.filter((a) => !used.has(a) && a.answer).length;
}

function runSet(job) {
  const { decodeWav } = require("./run_pitch_corpus.js");
  const decoded = decodeWav(fs.readFileSync(path.join(REPO_ROOT, job.set.wav)));
  const out = {};
  for (const condition of job.conditions) {
    const melody = buildMelody(decoded.samples, decoded.sampleRate, job.set, condition.mode, condition.ioi,
      job.count, 1234 + condition.ioi, job.repeat || 0, job.gap || 0);
    for (const [name, options] of Object.entries(job.optionSets)) {
      const tally = emptyTally();
      scoreMelody(melody, detect(melody.samples, decoded.sampleRate, options), tally);
      out[`${name}|${condition.label}`] = tally;
    }
  }
  return out;
}

if (!isMainThread) {
  parentPort.on("message", (job) => {
    try {
      parentPort.postMessage({ id: job.id, result: runSet(job) });
    } catch (err) {
      parentPort.postMessage({ id: job.id, error: String((err && err.stack) || err) });
    }
  });
  return;
}

function runPool(jobs) {
  const count = Math.max(1, Math.min(12, os.cpus().length - 2, jobs.length));
  const results = new Array(jobs.length);
  let next = 0;
  let done = 0;
  return new Promise((resolve, reject) => {
    const pool = [];
    const dispatch = (worker) => {
      if (next >= jobs.length) { worker.terminate(); return; }
      const id = next++;
      worker.postMessage({ ...jobs[id], id });
    };
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker(__filename);
      worker.on("message", (msg) => {
        if (msg.error) { for (const w of pool) w.terminate(); reject(new Error(msg.error)); return; }
        results[msg.id] = msg.result;
        done += 1;
        process.stderr.write(`\r  melody ${done}/${jobs.length}`);
        if (done === jobs.length) {
          process.stderr.write("\n");
          for (const w of pool) w.terminate();
          resolve(results);
          return;
        }
        dispatch(worker);
      });
      worker.on("error", reject);
      pool.push(worker);
      dispatch(worker);
    }
  });
}

function merge(into, tally) {
  for (const key of ["notes", "exact", "octave", "other", "timeout", "missed", "stray"]) into[key] += tally[key];
  for (const [key, n] of Object.entries(tally.by_source)) into.by_source[key] = (into.by_source[key] || 0) + n;
  for (const key of Object.keys(into.repeat)) into.repeat[key] += tally.repeat[key];
  into.delays.push(...tally.delays);
}

function finish(tally) {
  const delays = [...tally.delays].sort((a, b) => a - b);
  const q = (p) => (delays.length ? Math.round(delays[Math.floor((delays.length - 1) * p)]) : null);
  const answered = tally.exact + tally.octave + tally.other;
  return {
    notes: tally.notes,
    exact_pct: Number(((100 * tally.exact) / tally.notes).toFixed(1)),
    accepted_accuracy_pct: answered ? Number(((100 * tally.exact) / answered).toFixed(2)) : null,
    exact: tally.exact, octave: tally.octave, other: tally.other,
    timeout: tally.timeout, missed: tally.missed, stray: tally.stray,
    onset_to_answer_p50_ms: q(0.5), onset_to_answer_p95_ms: q(0.95),
    by_source: tally.by_source,
    repeat: tally.repeat.notes ? {
      ...tally.repeat, exact_pct: Number(((100 * tally.repeat.exact) / tally.repeat.notes).toFixed(1))
    } : null
  };
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

function conditionsFor(modes, iois) {
  const out = [];
  for (const mode of modes) {
    if (mode === "isolated") out.push({ mode, ioi: ISOLATED_IOI_MS, label: "isolated" });
    else for (const ioi of iois) out.push({ mode, ioi, label: `${mode}/${ioi}` });
  }
  return out;
}

async function main(argv) {
  if (!fs.existsSync(MANIFEST)) throw new Error("manifest がない。先に `node scripts/lab_corpus.js build` を実行する");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  if (!manifest.groups.some((g) => g.members.some((m) => m.strikes))) {
    throw new Error("manifest に打鍵の測定がない。`node scripts/lab_corpus.js strikes` を実行する");
  }
  const read = (file) => (file ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
  const optionsFile = argValue(argv, "--options");
  const baselineFile = argValue(argv, "--baseline");
  const label = argValue(argv, "--label") || (optionsFile ? path.basename(optionsFile, ".json") : "current");
  const optionSets = baselineFile ? { baseline: read(baselineFile), candidate: read(optionsFile) } : { candidate: read(optionsFile) };
  const modes = (argValue(argv, "--modes") || "isolated,detached,legato,pedal").split(",");
  const iois = (argValue(argv, "--ioi") || "500,300,200").split(",").map(Number);
  const count = Number(argValue(argv, "--notes")) || 40;
  const repeat = Number(argValue(argv, "--repeat")) || 0;
  // 音を切ってから次の音までの隙間 (ms)。既定は DETACHED_GAP_MS。
  const gap = Number(argValue(argv, "--gap")) || 0;
  const conditions = conditionsFor(modes, iois);

  process.stderr.write("素材を集めています…\n");
  const sets = collectSets(manifest);
  process.stderr.write(`  ${sets.length} 録音、打鍵 ${sets.reduce((n, s) => n + s.clips.length, 0)} 件\n`);
  const results = await runPool(sets.map((set) => ({ set, conditions, optionSets, count, repeat, gap })));

  const summary = {};
  const bySet = {};
  results.forEach((result, index) => {
    for (const [key, tally] of Object.entries(result)) {
      if (!summary[key]) summary[key] = emptyTally();
      merge(summary[key], tally);
      const [name, condition] = key.split("|");
      if (name !== "candidate") continue;
      const group = `${sets[index].device} / ${sets[index].timbre}`;
      const groupKey = `${group}|${condition}`;
      if (!bySet[groupKey]) bySet[groupKey] = emptyTally();
      merge(bySet[groupKey], tally);
    }
  });

  const lines = [`# lab melody: ${label}`, "",
    `実録音の打鍵を並べ直した旋律（半合成）。${sets.length} 録音 × ${count} 音${repeat > 0 ? `、同じ音を続ける割合 ${repeat}` : ""}${gap > 0 ? `、隙間 ${gap}ms` : ""}。options \`${JSON.stringify(optionSets.candidate)}\``, ""];
  const head = "| 条件 | 音符 | exact | 答えたうちの正答 | octave | other | timeout | missed | どの音にも属さない答え | 発音→答え p50 | p95 |";
  const sep = "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
  const out = { label, generated_at: new Date().toISOString(), option_sets: optionSets, sets: sets.map((s) => s.key), summary: {}, by_group: {} };
  for (const name of Object.keys(optionSets)) {
    lines.push(`## ${name === "baseline" ? "基準" : "候補"}`, "", head, sep);
    out.summary[name] = {};
    for (const condition of conditions) {
      const tally = summary[`${name}|${condition.label}`];
      if (!tally) continue;
      const s = finish(tally);
      out.summary[name][condition.label] = s;
      const base = name === "candidate" && summary[`baseline|${condition.label}`]
        ? finish(summary[`baseline|${condition.label}`]) : null;
      const cell = (key, digits) => {
        if (!base || base[key] === null || s[key] === null || Math.abs(s[key] - base[key]) < 1e-9) return String(s[key]);
        const d = s[key] - base[key];
        return `${s[key]} (${d > 0 ? "+" : ""}${Number(d.toFixed(digits))})`;
      };
      lines.push(`| ${condition.label} | ${s.notes} | ${cell("exact_pct", 1)} | ${cell("accepted_accuracy_pct", 2)} | `
        + `${cell("octave", 0)} | ${cell("other", 0)} | ${cell("timeout", 0)} | ${cell("missed", 0)} | ${cell("stray", 0)} | `
        + `${s.onset_to_answer_p50_ms} | ${s.onset_to_answer_p95_ms} |`);
    }
    lines.push("");
  }
  if (repeat > 0) {
    for (const name of Object.keys(optionSets)) {
      lines.push(`## ${name === "baseline" ? "基準" : "候補"}・同じ音の連続（直前と同じ音だった音符だけ）`, "",
        "| 条件 | 音符 | exact | octave | other | timeout | missed |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
      for (const condition of conditions) {
        const r = out.summary[name][condition.label] && out.summary[name][condition.label].repeat;
        if (!r) continue;
        lines.push(`| ${condition.label} | ${r.notes} | ${r.exact_pct} | ${r.octave} | ${r.other} | ${r.timeout} | ${r.missed} |`);
      }
      lines.push("");
    }
  }
  lines.push("## 候補・端末と音色ごとの exact（%）", "",
    `| 端末 / 音色 | ${conditions.map((c) => c.label).join(" | ")} |`,
    `| --- | ${conditions.map(() => "---:").join(" | ")} |`);
  const groups = [...new Set(Object.keys(bySet).map((k) => k.split("|")[0]))].sort();
  for (const group of groups) {
    const cells = conditions.map((c) => {
      const tally = bySet[`${group}|${c.label}`];
      if (!tally) return "-";
      out.by_group[`${group}|${c.label}`] = finish(tally);
      return ((100 * tally.exact) / tally.notes).toFixed(0);
    });
    lines.push(`| ${group} | ${cells.join(" | ")} |`);
  }
  lines.push("");

  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const dir = path.join(OUT_DIR, `${stamp}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(out, null, 1));
  const md = lines.join("\n");
  fs.writeFileSync(path.join(dir, "report.md"), md);
  process.stdout.write(md);
  process.stdout.write(`\nresults: ${path.relative(REPO_ROOT, path.join(dir, "results.json"))}\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exitCode = 1;
  });
}

module.exports = { collectSets, detect, buildMelody, scoreMelody, emptyTally, finish, quietest, hasRestrike, MATCH_BEFORE_MS, MATCH_AFTER_MS };
