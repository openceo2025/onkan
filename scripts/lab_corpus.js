"use strict";

/**
 * lab 録音の全量を、出題カウンタのずれに左右されない形で一括評価する。
 *
 * 何が問題だったか:
 *   lab は端末ごとに自分の試行カウンタを進め、答えが出たときだけ次の問へ進む。
 *   複数端末で 1 つの演奏を録ると、弾き手が見ているのは master 端末だけなので、
 *   他の端末は timeout するたびに出題が演奏から 1 問ずつ遅れる。octave alternation
 *   では 1 問のずれがオクターブ誤りに見え、端末差として誤読していた。
 *
 * ここでの正解の作り方:
 *   - 同時収録の組では、弾き手が見ていた master（p20lite）の take 区間だけを
 *     「この時間に弾かれたのはこの問」の正本にする。master は自分の出題どおりに
 *     弾かれているので、take と問の対応がずれない。
 *   - 他の端末は master と同じ演奏を録った別のマイクとして扱い、attack 時刻の
 *     一致が最大になるずれ（と時計の伸び縮み）で master の時刻軸へ写す。
 *   - この対応付けは baseline の attack だけから一度作って固定する（manifest）。
 *     候補の設定で対応付けを作り直すと、評価が候補に引きずられる。
 *
 * 評価:
 *   各窓で最初の「答えになる pitch」を採点する（lab の live 採点と同じ）。
 *   答えが無ければ、attack があったか（timeout / rejected）無かったか（missed）で分ける。
 *   雑音だけの録音では受理音域の答えを分あたりで数える（false accepted）。
 *
 *   node scripts/lab_corpus.js build              # manifest を作る（baseline で 1 回）
 *   node scripts/lab_corpus.js eval [--options f.json] [--label name] [--compare results.json]
 */

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const REPO_ROOT = path.join(__dirname, "..");
const DATA_DIR = path.join(REPO_ROOT, "data", "lab-recordings");
const OUT_DIR = path.join(REPO_ROOT, "reports", "lab-corpus");
const MANIFEST = path.join(OUT_DIR, "manifest.json");

// 同時収録とみなす開始時刻の差。端末ごとに手で開始するので数秒ずれる。
const GROUP_START_TOLERANCE_MS = 60 * 1000;
// 端末間の attack を同じ打鍵とみなす幅。
const MATCH_TOLERANCE_MS = 80;
const OFFSET_SEARCH_MS = 20000;
const OFFSET_STEP_MS = 5;
// 弾き手が見ていた端末。同時収録の組にこれが居れば必ずこれを master にする。
const MASTER_DEVICE = "p20lite";

// 意図発音の無い録音。雑音への答え（false accepted）を数える。
// フォルダ名ではなく明示の一覧で持つ。取り違えると演奏を雑音として数えてしまう。
const NEGATIVE_RECORDINGS = [
  { file: "session-2026-09-21/R5G/onkan-lab-20260921T110951Z-6389-48000hz.wav", device: "R5G", environment: "household_noise" },
  { file: "session-2026-09-21/chromebook/onkan-lab-20260921T110949Z-991f-48000hz.wav", device: "chromebook", environment: "household_noise" },
  { file: "session-2026-09-22/R5G無音/onkan-lab-20260922T101644Z-da6f-48000hz.wav", device: "R5G", environment: "quiet_room" },
  { file: "session-2026-09-22/chromebook無音/onkan-lab-20260922T101647Z-920f-48000hz.wav", device: "chromebook", environment: "quiet_room" }
];

// 評価から外す収録。端末そのものの不調が分かっているもので、検出器の良し悪しを測る材料にならない。
// 2026-08-16 の R5G は後に解消した 47Hz 系のうなりとタッチ切れがあり、利用者の判断で対象外にした。
const EXCLUDED_RECORDINGS = [
  { folder: "session-2026-08-16", device: "R5G", reason: "端末不調（47Hz 系のうなり・タッチ切れ）" }
];

// ---------------------------------------------------------------------------
// worker: 1 本の WAV を engine に流し、attack ごとの結果だけを返す
// ---------------------------------------------------------------------------

function replayFile(file, options) {
  const { OnkanPitchEngine } = require("../pitch-engine.js");
  const { decodeWav } = require("./run_pitch_corpus.js");
  const decoded = decodeWav(fs.readFileSync(file));
  const events = [];
  // 狂った調律の楽器を模擬する。標本化周波数を偽って渡すと、全ての音が同じ cent だけずれる。
  // 時刻も同じ比で伸びるので、返す時刻は元の物差しへ戻す。
  const engineOptions = { ...(options || {}) };
  const detune = Number(engineOptions.__detuneCents) || 0;
  delete engineOptions.__detuneCents;
  const claimedRate = decoded.sampleRate * Math.pow(2, detune / 1200);
  const timeScale = claimedRate / decoded.sampleRate;
  const processor = OnkanPitchEngine.createProcessor({
    ...engineOptions,
    sampleRate: claimedRate,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { if (event.type === "attack" || event.type === "pitch") events.push(event); }
  });
  const chunk = 4096;
  for (let offset = 0; offset < decoded.samples.length; offset += chunk) {
    processor.pushSamples(decoded.samples.subarray(offset, Math.min(offset + chunk, decoded.samples.length)), offset);
  }
  processor.flush();

  const pitchByAttack = new Map();
  for (const e of events) if (e.type === "pitch") pitchByAttack.set(e.attack_id, e);
  const out = [];
  for (const e of events) {
    if (e.type !== "attack") continue;
    const p = pitchByAttack.get(e.attack_id) || null;
    out.push({
      t: Number((e.timestamp_ms * timeScale).toFixed(2)),
      s: p ? p.status : "none",
      rj: p ? p.rejectReason || null : null,
      m: p && typeof p.rawMidi === "number" ? p.rawMidi : null,
      r: p ? !!p.rawInTargetRange : false,
      c: p ? !!p.clipping : false,
      lat: p ? Number(p.latencyMs.toFixed(1)) : null,
      f: p && p.frequency ? Number(p.frequency.toFixed(2)) : null,
      w: p ? p.windows : null
    });
  }
  return { attacks: out, durationMs: (decoded.samples.length / decoded.sampleRate) * 1000, sampleRate: decoded.sampleRate };
}

if (!isMainThread) {
  parentPort.on("message", (job) => {
    try {
      parentPort.postMessage({ id: job.id, result: replayFile(job.file, job.options) });
    } catch (err) {
      parentPort.postMessage({ id: job.id, error: String(err && err.stack || err) });
    }
  });
  return;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const replay = require("./replay_lab_recordings.js");
const core = require("../pitch-lab/core.js");

function engineId() {
  const bytes = fs.readFileSync(path.join(REPO_ROOT, "pitch-engine.js"));
  return crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
}

/** WAV を並列に流す。重いのは engine だけなので、ファイル単位で worker へ配る。 */
function runPool(files, options, workers) {
  // 1 本で数十 MB の PCM を 2 重に持つので、コア数いっぱいまで並べるとメモリが先に尽きる。
  const count = Math.max(1, Math.min(workers || Math.min(12, Math.max(1, os.cpus().length - 2)), files.length));
  // 長い録音から先に配る。最後に長いものが残ると並列の効きが落ちる。
  const queue = files
    .map((file) => ({ file, size: fs.statSync(file).size }))
    .sort((a, b) => b.size - a.size)
    .map((item, id) => ({ id, file: item.file }));
  const results = new Map();
  const total = queue.length;
  let next = 0;
  let done = 0;
  return new Promise((resolve, reject) => {
    const pool = [];
    const dispatch = (worker) => {
      if (next >= queue.length) { worker.terminate(); return; }
      const job = queue[next++];
      worker.postMessage({ id: job.id, file: job.file, options });
    };
    for (let i = 0; i < count; i += 1) {
      const worker = new Worker(__filename);
      worker.on("message", (msg) => {
        if (msg.error) {
          // メモリの取り合いで落ちることがある。同じ入力は同じ結果になるので、やり直してよい。
          const job = queue[msg.id];
          job.tries = (job.tries || 0) + 1;
          if (job.tries <= 2) { queue.push({ ...job, id: msg.id }); dispatch(worker); return; }
          for (const w of pool) w.terminate();
          reject(new Error(`${job.file}: ${msg.error}`));
          return;
        }
        results.set(queue[msg.id].file, msg.result);
        done += 1;
        process.stderr.write(`\r  replay ${done}/${total}`);
        if (done === total) {
          process.stderr.write("\n");
          // 最後の結果を返した worker はまだ生きている。止めないと process が終わらない。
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

// ---- 端末間の時刻合わせ ----

function matchCount(a, b, offset) {
  let n = 0;
  let j = 0;
  for (const t of a) {
    const target = t + offset;
    while (j < b.length && b[j] < target - MATCH_TOLERANCE_MS) j += 1;
    if (j < b.length && Math.abs(b[j] - target) <= MATCH_TOLERANCE_MS) n += 1;
  }
  return n;
}

/**
 * master の時刻 → 端末の時刻 の写像を求める。
 * まず一致数が最大になる定数ずれを探し、次に一致した組で一次式（時計の伸び縮み）を当てる。
 * 端末の標本化クロックは 100ppm 程度ずれうるので、7 分の録音では定数だけだと端で 40ms ずれる。
 */
function fitMapping(masterTimes, deviceTimes) {
  const a = [...masterTimes].sort((x, y) => x - y);
  const b = [...deviceTimes].sort((x, y) => x - y);
  // 粗い推定は「全組の時刻差」の度数分布の山で取る。探索範囲を決め打ちしないので、
  // 録音開始がストリーム開始から何分遅れていても見つかる。そのあと山の近くを細かく詰める。
  const BIN = 20;
  const hist = new Map();
  for (const x of a) {
    for (const y of b) {
      const k = Math.round((y - x) / BIN);
      hist.set(k, (hist.get(k) || 0) + 1);
    }
  }
  let peak = 0;
  let peakCount = -1;
  for (const [k, n] of hist) {
    const around = n + (hist.get(k - 1) || 0) + (hist.get(k + 1) || 0);
    if (around > peakCount) { peakCount = around; peak = k; }
  }
  let best = { offset: peak * BIN, matched: -1 };
  for (let off = peak * BIN - 100; off <= peak * BIN + 100; off += OFFSET_STEP_MS) {
    const n = matchCount(a, b, off);
    if (n > best.matched) best = { offset: off, matched: n };
  }
  let chanceSum = 0;
  let chanceCount = 0;
  for (let off = best.offset - OFFSET_SEARCH_MS; off <= best.offset + OFFSET_SEARCH_MS; off += 250) {
    if (Math.abs(off - best.offset) < 3000) continue;
    chanceSum += matchCount(a, b, off);
    chanceCount += 1;
  }
  const pairs = [];
  let j = 0;
  for (const t of a) {
    const target = t + best.offset;
    while (j < b.length && b[j] < target - MATCH_TOLERANCE_MS) j += 1;
    if (j < b.length && Math.abs(b[j] - target) <= MATCH_TOLERANCE_MS) pairs.push([t, b[j]]);
  }
  let slope = 1;
  let intercept = best.offset;
  if (pairs.length >= 10) {
    const n = pairs.length;
    const mx = pairs.reduce((s, p) => s + p[0], 0) / n;
    const my = pairs.reduce((s, p) => s + p[1], 0) / n;
    let sxy = 0;
    let sxx = 0;
    for (const [x, y] of pairs) { sxy += (x - mx) * (y - my); sxx += (x - mx) * (x - mx); }
    if (sxx > 0) {
      slope = sxy / sxx;
      intercept = my - slope * mx;
    }
  }
  const residuals = pairs.map(([x, y]) => Math.abs(y - (slope * x + intercept))).sort((x, y) => x - y);
  return {
    residual_p50_ms: residuals.length ? Number(residuals[Math.floor(residuals.length * 0.5)].toFixed(1)) : null,
    slope: Number(slope.toFixed(8)),
    intercept: Number(intercept.toFixed(2)),
    matched: best.matched,
    master_attacks: a.length,
    chance: Number((chanceCount ? chanceSum / chanceCount : 0).toFixed(2)),
    residual_p95_ms: residuals.length ? Number(residuals[Math.floor(residuals.length * 0.95)].toFixed(1)) : null
  };
}

// ---- 組の作成 ----

function listRecordings() {
  const files = replay.listFilesRecursive(DATA_DIR)
    .filter((file) => !path.relative(DATA_DIR, file).startsWith("_"));
  const { recordings } = replay.pairRecordings(files);
  return recordings.map((entry) => {
    const session = entry.parsed.session;
    const context = session.context || {};
    return {
      session_id: entry.session_id,
      wav: path.relative(REPO_ROOT, entry.wav_file),
      folder: path.relative(DATA_DIR, path.dirname(entry.wav_file)).split(path.sep)[0],
      device: context.device_label || "unknown",
      timbre: context.timbre || "unknown",
      dynamics: context.dynamics || "unknown",
      distance_m: context.distance_m === undefined ? null : context.distance_m,
      environment: context.environment || "unknown",
      mode: session.mode || (session.sequence && session.sequence.mode) || "unknown",
      started_ms: Date.parse(session.started_at),
      start_sample_index: (session.recording && session.recording.start_sample_index) || 0,
      takes: entry.parsed.takes || []
    };
  });
}

function groupPerformances(recordings) {
  const playable = recordings.filter((rec) => rec.takes.length >= 5 &&
    !EXCLUDED_RECORDINGS.some((x) => x.folder === rec.folder && x.device === rec.device));
  const sorted = [...playable].sort((a, b) => a.started_ms - b.started_ms);
  const groups = [];
  for (const rec of sorted) {
    const group = groups.find((g) => g.folder === rec.folder && g.mode === rec.mode &&
      Math.abs(g.started_ms - rec.started_ms) <= GROUP_START_TOLERANCE_MS &&
      !g.members.some((m) => m.device === rec.device));
    if (group) group.members.push(rec);
    else groups.push({ folder: rec.folder, mode: rec.mode, started_ms: rec.started_ms, members: [rec] });
  }
  for (const group of groups) {
    group.master = group.members.find((m) => m.device === MASTER_DEVICE) || group.members[0];
  }
  return groups;
}

/** master の take から「この時間に弾かれたのはこの問」の窓を作る（master の WAV 時刻）。 */
function masterWindows(master, anchor) {
  const takes = master.takes;
  const windows = replay.takeWindows(takes, {});
  const toWav = (ms) => anchor.slope * ms + anchor.intercept;
  const out = [];
  takes.forEach((take, index) => {
    if (take.is_primary === false) return;
    out.push({
      trial_index: take.trial_index,
      take_id: take.take_id,
      expected_midi: core.noteToMidi(take.expected_note),
      invalid: !!(take.invalid_reason || take.result === "invalid"),
      start_ms: Number(toWav(windows[index].start).toFixed(1)),
      end_ms: Number(toWav(windows[index].end).toFixed(1))
    });
  });
  return out;
}

/**
 * master の take 時刻（ストリーム原点）を master の WAV 時刻へ写す。
 *
 * 本来は `recording.start_sample_index` を引けばよい。ところが実測では、録音を
 * 途中で開始し直した・上限で打ち切られたセッションでこの原点が合っておらず、
 * 窓が WAV の外（1000 秒先など）に置かれて全 take が missed になっていた。
 * take の attack_time_ms は live の attack そのものなので、replay の attack と
 * 一致が最大になるずれを探せば、原点の記録に頼らずに合わせられる。
 */
function anchorMaster(master, masterRun) {
  const recorded = -((master.start_sample_index / masterRun.sampleRate) * 1000);
  const takeTimes = master.takes.map((t) => t.attack_time_ms).filter((t) => typeof t === "number");
  const fitted = fitMapping(takeTimes, masterRun.attacks.map((a) => a.t));
  // 録音が途中で打ち切られていると、take の一部しか WAV に入っていない。
  // 一致の割合は「写した先が WAV の中に入る take」だけを分母にして見る。
  const inside = takeTimes.filter((t) => {
    const w = fitted.slope * t + fitted.intercept;
    return w >= 0 && w <= masterRun.durationMs;
  }).length;
  const trustworthy = fitted.matched >= Math.max(10, fitted.chance * 3) && fitted.matched >= inside * 0.6;
  return {
    slope: trustworthy ? fitted.slope : 1,
    intercept: trustworthy ? fitted.intercept : recorded,
    recorded_intercept: Number(recorded.toFixed(1)),
    fitted,
    takes_inside_recording: inside,
    source: trustworthy ? "fitted" : "recorded"
  };
}

// ---- 弾き間違いの測定 ----
//
// 期待音と、その近く（±1・±2 半音、±1 オクターブ）の音のどれが打鍵で立ち上がったかを
// 倍音の 2〜4 次で比べる。基音で比べると、4096 点 FFT（11.7Hz 刻み）では半音違いが
// 同じビンに落ちて「両方立ち上がった」としか言えない（実測: 誤答 105 件中 68 件が判定不能）。
// 16384 点（2.9Hz 刻み）の 2〜4 次なら半音違いは 3 ビン以上離れる。
// 検出器を一切使わないので、候補の設定を変えてもこの判定は動かない。
const MISHIT_FFT = 16384;
const MISHIT_GUARD_SAMPLES = 2400;
const MISHIT_EXPECTED_MAX_RISE_DB = 6;
const MISHIT_ADVANTAGE_DB = 10;
const MISHIT_ALTERNATIVES = [-2, -1, 1, 2, -12, 12];

function measureMishits(master, anchor, windows, transposition) {
  const { OnkanPitchEngine } = require("../pitch-engine.js");
  const { decodeWav } = require("./run_pitch_corpus.js");
  const T = OnkanPitchEngine.__test;
  const decoded = decodeWav(fs.readFileSync(path.join(REPO_ROOT, master.wav)));
  const chain = T.createFilterChain(T.defaults, decoded.sampleRate);
  const filtered = new Float32Array(decoded.samples.length);
  for (let i = 0; i < filtered.length; i += 1) filtered[i] = chain.processSample(decoded.samples[i]);
  const analyzer = T.createSpectrumAnalyzer(MISHIT_FFT, decoded.sampleRate);
  const hz = (midi) => 440 * Math.pow(2, (midi - 69) / 12);
  const level = (profile, f) => {
    const c = Math.round(f / profile.binHz);
    let best = -200;
    for (let o = -1; o <= 1; o += 1) if (profile.dataDb[c + o] > best) best = profile.dataDb[c + o];
    return best;
  };
  const rise = (pre, post, midi) => {
    let sum = 0;
    for (const k of [2, 3, 4]) sum += Math.max(-20, Math.min(30, level(post, hz(midi) * k) - level(pre, hz(midi) * k)));
    return sum / 3;
  };
  const out = new Map();
  const takeById = new Map(master.takes.map((t) => [t.take_id, t]));
  for (const w of windows) {
    const take = takeById.get(w.take_id);
    if (!take || typeof take.attack_time_ms !== "number" || w.invalid) continue;
    const at = Math.round(((anchor.slope * take.attack_time_ms + anchor.intercept) / 1000) * decoded.sampleRate);
    if (at - MISHIT_FFT - MISHIT_GUARD_SAMPLES < 0 || at + MISHIT_GUARD_SAMPLES + MISHIT_FFT > filtered.length) continue;
    const pre = T.makeSpectrumProfile(
      analyzer.compute(filtered.subarray(at - MISHIT_FFT - MISHIT_GUARD_SAMPLES, at - MISHIT_GUARD_SAMPLES)), analyzer.binHz, "db");
    const post = T.makeSpectrumProfile(
      analyzer.compute(filtered.subarray(at + MISHIT_GUARD_SAMPLES, at + MISHIT_GUARD_SAMPLES + MISHIT_FFT)), analyzer.binHz, "db");
    const expected = w.expected_midi + transposition;
    const expectedRise = rise(pre, post, expected);
    if (expectedRise >= MISHIT_EXPECTED_MAX_RISE_DB) continue;
    let best = null;
    for (const d of MISHIT_ALTERNATIVES) {
      const r = rise(pre, post, expected + d);
      if (!best || r > best.rise) best = { midi: expected + d, rise: r };
    }
    if (best && best.rise - expectedRise >= MISHIT_ADVANTAGE_DB) {
      out.set(w.take_id, { played_midi: best.midi, expected_rise_db: Number(expectedRise.toFixed(1)), played_rise_db: Number(best.rise.toFixed(1)) });
    }
  }
  return out;
}

// ---- 打鍵の測定（検出器を使わない） ----
//
// 「窓の最初の attack」を初打とみなす採点は成り立たない。窓は live の最初の attack から
// 始まるが、その attack は打鍵とは限らないからである。実測（2026-11、1985 窓）では、
// 最初の attack が timeout して後の attack で当たった 145 件のうち、最初の attack が
// 期待音の打鍵だったのは 9 件だけで、残りは離鍵の音・鍵盤の打撃音・物音だった
// （期待音の倍音に乗るエネルギーの割合が中央値 5%。正しく当たった打鍵は 99%）。
// 物音に答えないのは検出器の正しい動作なので、それを初打の失敗に数えると、
// 物音の多い収録ほど検出器が悪く見える。
//
// そこで「期待音が実際に鳴り始めた時刻」を音声だけから測り、その打鍵への応答で採点する。
//   1. 期待音の倍音の櫛に入るパワーが全体の半分を超え、直前より 12dB 以上立ち上がり、
//      そのまま続いた最初の時刻を tone_ms とする（4096 点、10ms 刻み）。
//   2. その直後を 8192 点（5.9Hz 刻み）で測り直し、鳴ったのが期待音そのものであることを
//      確かめる。半音隣は倍音がずれて櫛から外れ、1 オクターブ上は期待音の奇数次倍音が
//      無く、1 オクターブ下は期待音の半分の周波数の奇数倍が立つ。どれかに当たる窓は
//      「期待音が鳴ったと確かめられない」として打鍵基準の採点から外す。
// 鍵盤の打撃音が音より 10〜25dB 大きい収録（端末を楽器に載せた収録）では、音の周期性が
// 見え始めるのは打撃音が減衰した 80〜170ms 後になる。attack は打撃音の頭で立つので、
// 打鍵に属する attack は tone_ms の手前 STRIKE_MATCH_BEFORE_MS まで遡って探す。
//
// どの定数も検出器の設定を参照しない。manifest に固定し、候補の評価では動かさない。
const STRIKE_FFT = 4096;
const STRIKE_HOP = 512;
const STRIKE_VERIFY_FFT = 8192;
const STRIKE_VERIFY_DELAY_MS = 30;
const STRIKE_COMB_HALF_BINS = 2;
// 確かめるときの櫛は細くする。±2 ビン（±11.7Hz）だと、半音下の基音（C4 と C#4 は 15.6Hz 差）が
// 櫛の端のビンに丸ごと入る。基音だけが強い音色（電子ピアノ）では、それだけで櫛の取り分が
// 半分を超え、弾き間違いを「期待音が鳴った」と通してしまう（実測: 09-23 の 21 問目、3 台とも）。
const STRIKE_VERIFY_HALF_BINS = 1;
// 期待音の櫛は、半音隣の櫛よりこの倍率以上のパワーを集めていること。
const STRIKE_NEIGHBOR_ADVANTAGE = 2;
// 鳴り始めの前後 85ms どうしを比べた立ち上がり。トレモロの揺れ戻しを打鍵と読まないため。
const STRIKE_MIN_ONSET_RISE_DB = 12;
const STRIKE_ONSET_GUARD_MS = 10;
const STRIKE_BAND_MIN_HZ = 150;
const STRIKE_BAND_MAX_HZ = 3000;
const STRIKE_MIN_COMB_SHARE = 0.5;
const STRIKE_MIN_RISE_DB = 12;
const STRIKE_SUSTAIN_FRAMES = 3;
const STRIKE_MIN_ODD_SHARE = 0.05;
const STRIKE_MAX_HALF_SHARE = 0.2;
const STRIKE_LOOKBACK_MS = 350;
const STRIKE_MATCH_BEFORE_MS = 200;
const STRIKE_MATCH_AFTER_MS = 120;

function midiHz(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** f0 の整数倍（step=2 なら奇数倍だけ）の近くに入るパワー。db は 20log10 のスペクトル。 */
function combPower(db, binHz, f0, step, halfBins) {
  const half = halfBins === undefined ? STRIKE_COMB_HALF_BINS : halfBins;
  const lo = Math.floor(STRIKE_BAND_MIN_HZ / binHz);
  const hi = Math.min(db.length - 1, Math.ceil(STRIKE_BAND_MAX_HZ / binHz));
  let sum = 0;
  for (let k = 1; k * f0 <= STRIKE_BAND_MAX_HZ; k += step) {
    const center = Math.round((k * f0) / binHz);
    for (let o = -half; o <= half; o += 1) {
      const i = center + o;
      if (i >= lo && i <= hi) sum += Math.pow(10, db[i] / 10);
    }
  }
  return sum;
}

function bandPower(db, binHz) {
  const lo = Math.floor(STRIKE_BAND_MIN_HZ / binHz);
  const hi = Math.min(db.length - 1, Math.ceil(STRIKE_BAND_MAX_HZ / binHz));
  let sum = 0;
  for (let i = lo; i <= hi; i += 1) sum += Math.pow(10, db[i] / 10);
  return sum;
}

/**
 * [startMs, endMs) の中で、midi の音が鳴り始めた最初の時刻を測る。
 * filtered は engine と同じ帯域フィルタを通した PCM。analyzers は { coarse, fine }。
 * 見つからなければ null。見つかっても verified=false なら、鳴ったのが期待音だとは言えない。
 */
function findToneOnset(filtered, sampleRate, startMs, endMs, midi, analyzers) {
  const f0 = midiHz(midi);
  const coarse = analyzers.coarse;
  const from = Math.max(STRIKE_FFT, Math.round(((startMs - STRIKE_LOOKBACK_MS) / 1000) * sampleRate));
  const to = Math.min(filtered.length, Math.round((endMs / 1000) * sampleRate));
  const frames = [];
  const minHistory = Math.ceil(STRIKE_FFT / STRIKE_HOP);
  const maxHistory = Math.round(((STRIKE_LOOKBACK_MS / 1000) * sampleRate) / STRIKE_HOP);
  for (let end = from; end <= to; end += STRIKE_HOP) {
    const db = coarse.compute(filtered.subarray(end - STRIKE_FFT, end));
    const comb = combPower(db, coarse.binHz, f0, 1);
    const total = bandPower(db, coarse.binHz);
    frames.push({ end, comb_db: 10 * Math.log10(comb + 1e-18), share: total > 0 ? comb / total : 0 });
  }
  for (let i = minHistory; i < frames.length; i += 1) {
    const frame = frames[i];
    if ((frame.end / sampleRate) * 1000 < startMs || frame.share < STRIKE_MIN_COMB_SHARE) continue;
    let floor = Infinity;
    for (let k = Math.max(0, i - maxHistory); k <= i - minHistory; k += 1) floor = Math.min(floor, frames[k].comb_db);
    if (frame.comb_db - floor < STRIKE_MIN_RISE_DB) continue;
    let sustained = true;
    for (let k = 1; k <= STRIKE_SUSTAIN_FRAMES && i + k < frames.length; k += 1) {
      if (frames[i + k].share < STRIKE_MIN_COMB_SHARE) sustained = false;
    }
    if (!sustained) continue;
    // 窓の中のどこで立ち上がったかを、短区間レベルの跳ねが最大の位置で詰める。
    const block = 128;
    const levels = [];
    for (let p = frame.end - STRIKE_FFT - STRIKE_HOP; p + block <= frame.end; p += block) {
      if (p < 0) continue;
      let s = 0;
      for (let j = p; j < p + block; j += 1) s += filtered[j] * filtered[j];
      levels.push({ p, db: 10 * Math.log10(s / block + 1e-14) });
    }
    let best = null;
    for (let q = 4; q < levels.length; q += 1) {
      const jump = levels[q].db - Math.min(levels[q - 4].db, levels[q - 3].db);
      if (!best || jump > best.jump) best = { jump, p: levels[q].p };
    }
    const toneSample = best ? best.p : frame.end - STRIKE_FFT / 4;
    const found = {
      tone_ms: Number(((toneSample / sampleRate) * 1000).toFixed(1)),
      rise_db: Number((frame.comb_db - floor).toFixed(1)),
      ...verifyTone(filtered, sampleRate, toneSample, f0, analyzers.fine)
    };
    // 同じ音が既に鳴っていた場合は打鍵と数えない。上の rise_db は遡った区間の最小値との差なので、
    // トレモロのかかった音色では谷からの揺れ戻しでも超えてしまう。
    // 「直前の区間でも期待音が鳴っていて、そこからの立ち上がりが小さい」ときだけ外す。
    // 立ち上がりの大きさだけで外してはならない。鍵盤の打撃音が先に立つ収録では、直前の区間は
    // 打撃音で埋まっており、櫛に入るパワーは音が出てからとほとんど変わらない（実測で -8〜+10dB）。
    // 打撃音は櫛の取り分が小さいので、取り分を併せて見れば区別できる。
    const guard = Math.round((STRIKE_ONSET_GUARD_MS / 1000) * sampleRate);
    const fine = analyzers.fine;
    if (toneSample - guard - STRIKE_VERIFY_FFT >= 0 && toneSample + guard + STRIKE_VERIFY_FFT <= filtered.length) {
      const beforeDb = fine.compute(
        filtered.subarray(toneSample - guard - STRIKE_VERIFY_FFT, toneSample - guard));
      const before = combPower(beforeDb, fine.binHz, f0, 1, STRIKE_VERIFY_HALF_BINS);
      const beforeTotal = bandPower(beforeDb, fine.binHz);
      const after = combPower(fine.compute(
        filtered.subarray(toneSample + guard, toneSample + guard + STRIKE_VERIFY_FFT)), fine.binHz, f0, 1,
      STRIKE_VERIFY_HALF_BINS);
      found.onset_rise_db = Number((10 * Math.log10((after + 1e-18) / (before + 1e-18))).toFixed(1));
      found.share_before = Number((beforeTotal > 0 ? before / beforeTotal : 0).toFixed(3));
      if (found.verified && found.share_before >= STRIKE_MIN_COMB_SHARE &&
          found.onset_rise_db < STRIKE_MIN_ONSET_RISE_DB) {
        found.verified = false;
        found.reason = "no_clear_onset";
      }
    }
    return found;
  }
  return null;
}

/** 鳴ったのが期待音そのものか。半音隣・1 オクターブ上・1 オクターブ下を区別する。 */
function verifyTone(filtered, sampleRate, toneSample, f0, fine) {
  const start = toneSample + Math.round((STRIKE_VERIFY_DELAY_MS / 1000) * sampleRate);
  if (start + STRIKE_VERIFY_FFT > filtered.length) return { verified: false, reason: "recording_ended" };
  const db = fine.compute(filtered.subarray(start, start + STRIKE_VERIFY_FFT));
  const half = STRIKE_VERIFY_HALF_BINS;
  const all = combPower(db, fine.binHz, f0, 1, half);
  const total = bandPower(db, fine.binHz);
  const odd = combPower(db, fine.binHz, f0, 2, half);
  const halfOdd = combPower(db, fine.binHz, f0 / 2, 2, half);
  const semitone = Math.pow(2, 1 / 12);
  const neighbor = Math.max(
    combPower(db, fine.binHz, f0 * semitone, 1, half),
    combPower(db, fine.binHz, f0 / semitone, 1, half)
  );
  const combShare = total > 0 ? all / total : 0;
  const oddShare = all > 0 ? odd / all : 0;
  const halfShare = halfOdd + all > 0 ? halfOdd / (halfOdd + all) : 0;
  let reason = null;
  if (combShare < STRIKE_MIN_COMB_SHARE || all < neighbor * STRIKE_NEIGHBOR_ADVANTAGE) reason = "other_note";
  else if (halfShare > STRIKE_MAX_HALF_SHARE) reason = "octave_below_sounded";
  else if (oddShare < STRIKE_MIN_ODD_SHARE) reason = "octave_above_sounded";
  return {
    verified: reason === null,
    reason,
    comb_share: Number(combShare.toFixed(3)),
    odd_share: Number(oddShare.toFixed(3)),
    half_share: Number(halfShare.toFixed(3)),
    neighbor_advantage_db: Number((10 * Math.log10((all + 1e-18) / (neighbor + 1e-18))).toFixed(1))
  };
}

/** manifest の全ての組・全ての端末に、窓ごとの打鍵の測定を付ける。 */
function attachStrikes(manifest) {
  const { OnkanPitchEngine } = require("../pitch-engine.js");
  const { decodeWav } = require("./run_pitch_corpus.js");
  const T = OnkanPitchEngine.__test;
  let done = 0;
  const total = manifest.groups.reduce((n, g) => n + g.members.filter((m) => m.usable).length, 0);
  for (const group of manifest.groups) {
    for (const member of group.members) {
      if (!member.usable) continue;
      const decoded = decodeWav(fs.readFileSync(path.join(REPO_ROOT, member.wav)));
      const chain = T.createFilterChain(T.defaults, decoded.sampleRate);
      const filtered = new Float32Array(decoded.samples.length);
      for (let i = 0; i < filtered.length; i += 1) filtered[i] = chain.processSample(decoded.samples[i]);
      const analyzers = {
        coarse: T.createSpectrumAnalyzer(STRIKE_FFT, decoded.sampleRate),
        fine: T.createSpectrumAnalyzer(STRIKE_VERIFY_FFT, decoded.sampleRate)
      };
      const strikes = {};
      for (const window of group.windows) {
        if (window.invalid) continue;
        const s0 = member.mapping.slope * (window.start_ms - WINDOW_GUARD_MS) + member.mapping.intercept;
        const s1 = member.mapping.slope * (window.end_ms - WINDOW_GUARD_MS) + member.mapping.intercept;
        if (s0 < 0 || s1 > member.duration_ms) continue;
        const found = findToneOnset(filtered, decoded.sampleRate, s0, s1,
          window.expected_midi + group.transposition_semitones, analyzers);
        strikes[window.take_id] = found || { verified: false, reason: "not_found" };
      }
      member.strikes = strikes;
      done += 1;
      process.stderr.write(`\r  strikes ${done}/${total}`);
    }
  }
  process.stderr.write("\n");
  manifest.strikes_measured_at = new Date().toISOString();
}

/** 既にある manifest に打鍵の測定だけを足す。検出器を使わないので engine の版に依らない。 */
async function strikesCommand() {
  if (!fs.existsSync(MANIFEST)) throw new Error("manifest がない。先に `node scripts/lab_corpus.js build` を実行する");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  attachStrikes(manifest);
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));
  const reasons = {};
  for (const group of manifest.groups) {
    for (const member of group.members) {
      for (const strike of Object.values(member.strikes || {})) {
        const key = strike.verified ? "verified" : strike.reason;
        reasons[key] = (reasons[key] || 0) + 1;
      }
    }
  }
  process.stdout.write(`strikes: ${JSON.stringify(reasons)}\nmanifest: ${path.relative(REPO_ROOT, MANIFEST)}\n`);
  return 0;
}

async function build(argv) {
  const workers = Number(argValue(argv, "--workers")) || undefined;
  const buildOptionsFile = argValue(argv, "--options");
  const buildOptions = buildOptionsFile ? JSON.parse(fs.readFileSync(buildOptionsFile, "utf8")) : {};
  const recordings = listRecordings();
  const groups = groupPerformances(recordings);
  const negatives = NEGATIVE_RECORDINGS.filter((n) => fs.existsSync(path.join(DATA_DIR, n.file)));
  const files = [
    ...groups.flatMap((g) => g.members.map((m) => path.join(REPO_ROOT, m.wav))),
    ...negatives.map((n) => path.join(DATA_DIR, n.file))
  ];
  process.stderr.write(`baseline replay: ${files.length} files\n`);
  const results = await runPool(files, buildOptions, workers);

  const manifest = { built_at: new Date().toISOString(), engine: engineId(), build_options: buildOptions,
    excluded: EXCLUDED_RECORDINGS, groups: [], negatives: [] };
  for (const group of groups) {
    const master = group.master;
    const masterRun = results.get(path.join(REPO_ROOT, master.wav));
    const anchor = anchorMaster(master, masterRun);
    const windows = masterWindows(master, anchor);
    const masterTimes = masterRun.attacks.map((a) => a.t);
    const members = group.members.map((member) => {
      const run = results.get(path.join(REPO_ROOT, member.wav));
      const mapping = member === master
        ? { slope: 1, intercept: 0, matched: masterTimes.length, master_attacks: masterTimes.length, chance: 0, residual_p95_ms: 0 }
        : fitMapping(masterTimes, run.attacks.map((a) => a.t));
      return {
        session_id: member.session_id,
        wav: member.wav,
        device: member.device,
        timbre: member.timbre,
        dynamics: member.dynamics,
        distance_m: member.distance_m,
        environment: member.environment,
        is_master: member === master,
        mapping,
        // 対応付けが偶然の水準と区別できないなら、その端末はこの組で採点しない。
        // 残差は中央値で見る。生活雑音の録音では物音どうしの偶然の組が裾を広げるので、
        // p95 で切ると正しく合っている端末まで捨ててしまう。
        usable: member === master || (mapping.matched >= Math.max(10, mapping.chance * 3) &&
          mapping.residual_p50_ms !== null && mapping.residual_p50_ms <= 20),
        duration_ms: Math.round(run.durationMs)
      };
    });
    // ---- 正解ラベルの品質 ----
    // ここだけは baseline の答えを使う。決めた結果は manifest に固定し、候補の評価では動かさない。
    const masterFirst = windows.map((w) => {
      const first = masterRun.attacks.find((a) => a.t >= w.start_ms - WINDOW_GUARD_MS &&
        a.t < w.end_ms - WINDOW_GUARD_MS && a.s === "resolved" && !a.c && typeof a.m === "number");
      return first && !w.invalid ? first.m : null;
    });
    // 1. 移調: 大半の答えが同じ半音数だけずれていたら、楽器側で移調されていた。
    //    オクターブだけとは限らない（実測: ベース音色の収録で -3 半音が 49 中 32）。
    const offsets = new Map();
    let answered = 0;
    windows.forEach((w, i) => {
      if (masterFirst[i] === null) return;
      answered += 1;
      const d = masterFirst[i] - w.expected_midi;
      if (d !== 0) offsets.set(d, (offsets.get(d) || 0) + 1);
    });
    let transposition = 0;
    for (const [d, n] of offsets) if (answered >= 5 && n / answered >= 0.6) transposition = d;
    // 移調が決まったら、以降は「移調を戻して受理音域に入る答え」だけで見る。
    // 部屋の低域を掴んだ音域外の確定は検出器の誤りであって、ラベルの誤りの証拠ではない。
    masterFirst.forEach((m, i) => {
      if (m !== null && !isAnswer({ s: "resolved", c: false, m }, transposition)) masterFirst[i] = null;
    });
    // 2. 位相: 弾き手が出題から何問かずれた区間。前後の問へずらすと当たる連を探す。
    const phaseRows = windows.map((w, i) => ({
      take_id: w.take_id,
      trial_index: w.trial_index,
      is_primary: true,
      expected_note: core.midiToNote(w.expected_midi + transposition),
      replay_detected_note: masterFirst[i] === null ? null : core.midiToNote(masterFirst[i])
    }));
    const phase = replay.detectSequencePhase(phaseRows);
    for (const w of windows) if (phase.has(w.take_id)) w.phase_shifted = phase.get(w.take_id);
    // 3. 弾き間違い。検出器を使わず、打鍵で立ち上がった倍音だけから決める。
    const mishits = measureMishits(master, anchor, windows, transposition);
    for (const w of windows) if (mishits.has(w.take_id)) w.human_mishit = mishits.get(w.take_id);
    // 4. 出題どおりに弾かれていない収録。移調と位相を除いても当たりが少ないなら、
    //    出題列を正解として使えない。精度の集計から外す。
    let kept = 0;
    let keptExact = 0;
    windows.forEach((w, i) => {
      if (masterFirst[i] === null || w.phase_shifted || w.human_mishit) return;
      kept += 1;
      if (masterFirst[i] === w.expected_midi + transposition) keptExact += 1;
    });
    const labelAgreement = kept ? keptExact / kept : 0;
    // 答えが少ない収録（検出器がほとんど答えられなかった収録）こそ評価に要る。
    // 時刻の対応は原点合わせで確かめてあるので、答えが少ないことを理由に外さない。
    const labeled = kept < 10 ? true : labelAgreement >= 0.6;
    manifest.groups.push({
      id: `${group.folder}/${master.session_id}`,
      folder: group.folder,
      mode: group.mode,
      master: master.session_id,
      transposition_semitones: transposition,
      label_agreement: Number(labelAgreement.toFixed(3)),
      labeled,
      phase_shifted_windows: phase.size,
      human_mishit_windows: mishits.size,
      anchor,
      windows,
      members
    });
  }
  for (const neg of negatives) {
    const run = results.get(path.join(DATA_DIR, neg.file));
    manifest.negatives.push({ ...neg, wav: path.relative(REPO_ROOT, path.join(DATA_DIR, neg.file)), duration_ms: Math.round(run.durationMs) });
  }
  attachStrikes(manifest);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1));

  for (const g of manifest.groups) {
    const a = g.anchor;
    const moved = Math.abs(a.intercept - a.recorded_intercept) > 50 ? `  原点補正 ${(a.intercept - a.recorded_intercept).toFixed(0)}ms` : "";
    process.stdout.write(`${g.id}  ${g.mode}  windows ${g.windows.length}  anchor ${a.source} ${a.fitted.matched}/${a.fitted.master_attacks}${moved}${g.transposition_semitones ? `  移調 ${g.transposition_semitones}` : ""}  ラベル一致 ${(100 * g.label_agreement).toFixed(0)}%${g.phase_shifted_windows ? ` 位相ずれ ${g.phase_shifted_windows}` : ""}${g.human_mishit_windows ? ` 弾き間違い ${g.human_mishit_windows}` : ""}${g.labeled ? "" : "  ← ラベル無し"}
`);
    for (const m of g.members) {
      process.stdout.write(`    ${m.device.padEnd(11)} ${m.timbre.padEnd(18)} ${m.is_master ? "master" : `一致 ${m.mapping.matched}/${m.mapping.master_attacks} 偶然 ${m.mapping.chance} 残差p95 ${m.mapping.residual_p95_ms}ms`}${m.usable ? "" : "  ← 採点しない"}\n`);
    }
  }
  process.stdout.write(`manifest: ${path.relative(REPO_ROOT, MANIFEST)}\n`);
  return 0;
}

// ---- 採点 ----

/**
 * 答えになる pitch か。受理音域は楽器側の移調を戻した音で見る。
 * 移調された収録では、正しく聞き取った音ほど生の音域を外れるので、
 * engine の rawInTargetRange をそのまま使うと正解が「音域外」に化ける。
 */
function isAnswer(a, transposition) {
  if (a.s !== "resolved" || a.c || typeof a.m !== "number") return false;
  const written = a.m - (transposition || 0);
  return written >= core.TARGET_MIN_MIDI && written <= core.TARGET_MAX_MIDI;
}

function classify(expectedMidi, a) {
  const d = a.m - expectedMidi;
  if (d === 0) return "exact";
  if (d % 12 === 0) return "octave";
  return "other";
}

function emptyTally() {
  return { trials: 0, exact: 0, octave: 0, other: 0, timeout: 0, rejected: 0, missed: 0,
    first_exact: 0, attacks: 0, attack_timeouts: 0, latencies: [] };
}

function addWindow(tally, outcome) {
  tally.trials += 1;
  tally[outcome.result] += 1;
  if (outcome.first_exact) tally.first_exact += 1;
  tally.attacks += outcome.attacks;
  tally.attack_timeouts += outcome.attack_timeouts;
  if (outcome.latency !== null) tally.latencies.push(outcome.latency);
}

// 窓の境界を全端末で一律に前へずらす量。master の take 時刻は live の attack なので
// replay の attack とは数 ms しか違わないが、他端末は写像の誤差（中央値で数 ms、
// 裾で数十 ms）が乗る。打鍵の間隔は 1.5 秒以上あるので、ここを広げても隣の問は入らない。
const WINDOW_GUARD_MS = 120;

function scoreWindow(window, attacks, mapping, transposition) {
  const start = mapping.slope * (window.start_ms - WINDOW_GUARD_MS) + mapping.intercept;
  const end = mapping.slope * (window.end_ms - WINDOW_GUARD_MS) + mapping.intercept;
  const inside = attacks.filter((a) => a.t >= start && a.t < end);
  const expected = window.expected_midi + transposition;
  const answer = inside.find((a) => isAnswer(a, transposition));
  const firstAttack = inside[0] || null;
  let result;
  if (answer) result = classify(expected, answer);
  else if (!inside.length) result = "missed";
  else if (inside.some((a) => a.s === "timeout")) result = "timeout";
  else result = "rejected";
  return {
    result,
    detected_midi: answer ? answer.m : null,
    first_exact: !!(firstAttack && isAnswer(firstAttack, transposition) && classify(expected, firstAttack) === "exact"),
    attacks: inside.length,
    attack_timeouts: inside.filter((a) => a.s === "timeout").length,
    // 答えが出なかった理由。解析用に attack ごとの結末を短く残す。
    why: answer ? null : inside.map((a) => a.s === "resolved"
      ? `resolved:${isAnswer(a, transposition) ? "in" : "out"}:${a.m}${a.c ? ":clip" : ""}`
      : `${a.s}:${a.rj || "-"}`),
    latency: answer ? answer.lat : null
  };
}

/**
 * 打鍵基準の採点。期待音が鳴り始めた時刻の近くに立った attack の結末で数える。
 * 打鍵より前の物音に立った attack は、答えを出していないかぎりここには入らない。
 */
function scoreStrike(strike, attacks, transposition, expectedMidi) {
  const near = attacks.filter((a) => a.t >= strike.tone_ms - STRIKE_MATCH_BEFORE_MS &&
    a.t <= strike.tone_ms + STRIKE_MATCH_AFTER_MS);
  const answer = near.find((a) => isAnswer(a, transposition));
  let result;
  if (answer) result = classify(expectedMidi, answer);
  else if (!near.length) result = "missed";
  else if (near.some((a) => a.s === "timeout")) result = "timeout";
  else result = "rejected";
  return {
    result,
    detected_midi: answer ? answer.m : null,
    latency: answer ? answer.lat : null,
    // 音が鳴り始めてから答えが出るまで。打撃音の頭で attack が立つ収録では負にもなる。
    tone_to_answer_ms: answer ? Number((answer.t + answer.lat - strike.tone_ms).toFixed(1)) : null,
    attacks: near.length,
    why: answer ? null : near.map((a) => a.s === "resolved"
      ? `resolved:${isAnswer(a, transposition) ? "in" : "out"}:${a.m}${a.c ? ":clip" : ""}`
      : `${a.s}:${a.rj || "-"}`)
  };
}

function emptyStrikeTally() {
  return { strikes: 0, exact: 0, octave: 0, other: 0, timeout: 0, rejected: 0, missed: 0, latencies: [] };
}

function finishStrikeTally(t) {
  const lat = [...t.latencies].sort((a, b) => a - b);
  const pct = (n) => (t.strikes ? Number((100 * n / t.strikes).toFixed(2)) : null);
  return {
    strikes: t.strikes,
    exact_pct: pct(t.exact),
    // 答えたうちの正答。誤答（生徒の間違いとして記録される）の少なさを見る。
    accepted_accuracy_pct: t.exact + t.octave + t.other
      ? Number((100 * t.exact / (t.exact + t.octave + t.other)).toFixed(2)) : null,
    exact: t.exact, octave: t.octave, other: t.other,
    timeout: t.timeout, rejected: t.rejected, missed: t.missed,
    latency_p50_ms: lat.length ? lat[Math.floor(lat.length * 0.5)] : null,
    latency_p95_ms: lat.length ? lat[Math.floor(lat.length * 0.95)] : null,
    over_180ms: lat.filter((v) => v > 180).length
  };
}

function finishTally(t) {
  const pct = (n) => (t.trials ? Number((100 * n / t.trials).toFixed(2)) : null);
  const lat = [...t.latencies].sort((a, b) => a - b);
  return {
    trials: t.trials,
    exact_pct: pct(t.exact),
    first_strike_exact_pct: pct(t.first_exact),
    exact: t.exact, octave: t.octave, other: t.other,
    timeout: t.timeout, rejected: t.rejected, missed: t.missed,
    attack_timeout_rate_pct: t.attacks ? Number((100 * t.attack_timeouts / t.attacks).toFixed(1)) : null,
    latency_p50_ms: lat.length ? lat[Math.floor(lat.length * 0.5)] : null,
    latency_p95_ms: lat.length ? lat[Math.floor(lat.length * 0.95)] : null
  };
}

async function evaluate(argv) {
  if (!fs.existsSync(MANIFEST)) throw new Error("manifest がない。先に `node scripts/lab_corpus.js build` を実行する");
  const manifest = JSON.parse(fs.readFileSync(MANIFEST, "utf8"));
  const optionsFile = argValue(argv, "--options");
  const options = optionsFile ? JSON.parse(fs.readFileSync(optionsFile, "utf8")) : {};
  const label = argValue(argv, "--label") || (optionsFile ? path.basename(optionsFile, ".json") : "current");
  const workers = Number(argValue(argv, "--workers")) || undefined;

  const members = manifest.groups.flatMap((g) => g.members.filter((m) => m.usable));
  const files = [...new Set([...members.map((m) => m.wav), ...manifest.negatives.map((n) => n.wav)])]
    .map((rel) => path.join(REPO_ROOT, rel));
  const t0 = Date.now();
  const results = await runPool(files, options, workers);

  const axes = {
    all: () => "all",
    device: (m) => m.device,
    timbre: (m) => m.timbre,
    environment: (m) => m.environment,
    device_timbre: (m) => `${m.device} / ${m.timbre}`,
    expected_note: (m, w) => core.midiToNote(w.expected_midi)
  };
  const tallies = {};
  for (const axis of Object.keys(axes)) tallies[axis] = {};
  const trials = [];

  // ---- 打鍵基準 ----
  // 期待音が鳴ったと音声から確かめられた打鍵だけを数える。検出器の答えに基づく除外
  // （位相ずれ・弾き間違い・ラベル無し）はここでは使わない。確かめ方が検出器に依らないので、
  // 出題列を正解に使えない収録（生活雑音の 4 本）でも、確かめられた打鍵は採点できる。
  // 母集団が違うので、ラベルの付いた組と付いていない組は別の表にする。
  const strikeTallies = { labeled: {}, unlabeled: {} };
  for (const axis of Object.keys(axes)) { strikeTallies.labeled[axis] = {}; strikeTallies.unlabeled[axis] = {}; }
  const strikeExclusions = { labeled: {}, unlabeled: {} };
  const strikeTrials = [];
  const hasStrikes = manifest.groups.some((g) => g.members.some((m) => m.strikes));
  for (const group of manifest.groups) {
    const side = group.labeled ? "labeled" : "unlabeled";
    for (const member of group.members) {
      if (!member.usable || !member.strikes) continue;
      const run = results.get(path.join(REPO_ROOT, member.wav));
      for (const window of group.windows) {
        const strike = member.strikes[window.take_id];
        if (!strike) continue;
        if (!strike.verified) {
          strikeExclusions[side][strike.reason] = (strikeExclusions[side][strike.reason] || 0) + 1;
          continue;
        }
        const expected = window.expected_midi + group.transposition_semitones;
        const outcome = scoreStrike(strike, run.attacks, group.transposition_semitones, expected);
        for (const [axis, key] of Object.entries(axes)) {
          const k = key(member, window);
          const table = strikeTallies[side][axis];
          if (!table[k]) table[k] = emptyStrikeTally();
          table[k].strikes += 1;
          table[k][outcome.result] += 1;
          if (outcome.latency !== null) table[k].latencies.push(outcome.latency);
        }
        strikeTrials.push({
          group: group.id, labeled: group.labeled, session_id: member.session_id, device: member.device,
          timbre: member.timbre, environment: member.environment, trial_index: window.trial_index,
          expected_midi: expected, tone_ms: strike.tone_ms, ...outcome
        });
      }
    }
  }

  for (const group of manifest.groups) {
    if (!group.labeled) continue;
    for (const member of group.members) {
      if (!member.usable) continue;
      const run = results.get(path.join(REPO_ROOT, member.wav));
      for (const window of group.windows) {
        if (window.invalid || window.phase_shifted || window.human_mishit) continue;
        // 録音の外にある窓は、その端末が聞いていない問なので数えない。
        const s0 = member.mapping.slope * (window.start_ms - WINDOW_GUARD_MS) + member.mapping.intercept;
        const s1 = member.mapping.slope * (window.end_ms - WINDOW_GUARD_MS) + member.mapping.intercept;
        if (s0 < 0 || s1 > member.duration_ms) continue;
        const outcome = scoreWindow(window, run.attacks, member.mapping, group.transposition_semitones);
        for (const [axis, key] of Object.entries(axes)) {
          const k = key(member, window);
          if (!tallies[axis][k]) tallies[axis][k] = emptyTally();
          addWindow(tallies[axis][k], outcome);
        }
        trials.push({
          group: group.id, session_id: member.session_id, device: member.device, timbre: member.timbre,
          environment: member.environment, trial_index: window.trial_index,
          expected_midi: window.expected_midi + group.transposition_semitones, ...outcome
        });
      }
    }
  }

  const negatives = manifest.negatives.map((neg) => {
    const run = results.get(path.join(REPO_ROOT, neg.wav));
    const answers = run.attacks.filter((a) => isAnswer(a, 0)).length;
    const minutes = run.durationMs / 60000;
    return { ...neg, minutes: Number(minutes.toFixed(2)), attacks: run.attacks.length, answers,
      false_accepted_per_min: Number((answers / minutes).toFixed(3)),
      false_attack_per_min: Number((run.attacks.length / minutes).toFixed(2)) };
  });

  const summary = {};
  for (const [axis, table] of Object.entries(tallies)) {
    summary[axis] = {};
    for (const [k, t] of Object.entries(table)) summary[axis][k] = finishTally(t);
  }
  const strikeSummary = { labeled: {}, unlabeled: {} };
  for (const side of ["labeled", "unlabeled"]) {
    for (const [axis, table] of Object.entries(strikeTallies[side])) {
      strikeSummary[side][axis] = {};
      for (const [k, t] of Object.entries(table)) strikeSummary[side][axis][k] = finishStrikeTally(t);
    }
  }
  const out = {
    label, engine: engineId(), options, generated_at: new Date().toISOString(),
    elapsed_s: Math.round((Date.now() - t0) / 1000), summary,
    strike_summary: hasStrikes ? strikeSummary : null, strike_exclusions: strikeExclusions,
    negatives, trials, strike_trials: strikeTrials
  };
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  const dir = path.join(OUT_DIR, `${stamp}-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify(out));
  if (argv.includes("--dump")) {
    // 解析用。録音ごとの attack と terminal を丸ごと残す。
    const dump = {};
    for (const [file, run] of results) dump[path.relative(REPO_ROOT, file).split(path.sep).join("/")] = run.attacks;
    fs.writeFileSync(path.join(dir, "attacks.json"), JSON.stringify(dump));
  }
  const compareFile = argValue(argv, "--compare");
  const baseline = compareFile ? JSON.parse(fs.readFileSync(compareFile, "utf8")) : null;
  const md = renderMarkdown(out, baseline);
  fs.writeFileSync(path.join(dir, "report.md"), md);
  process.stdout.write(md);
  process.stdout.write(`\nresults: ${path.relative(REPO_ROOT, path.join(dir, "results.json"))}\n`);
  return 0;
}

function renderMarkdown(run, baseline) {
  const lines = [];
  lines.push(`# lab corpus: ${run.label}`, "",
    `engine \`${run.engine}\`  options \`${JSON.stringify(run.options)}\`  ${run.elapsed_s}s`, "");
  const head = "| 群 | 試行 | exact | 初打 exact | octave | other | timeout | rejected | missed | attack timeout率 | p50 | p95 |";
  const sep = "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
  const cell = (s, b, key, digits) => {
    const v = s[key];
    if (v === null || v === undefined) return "-";
    if (!b || b[key] === null || b[key] === undefined) return String(v);
    const d = v - b[key];
    if (Math.abs(d) < 1e-9) return String(v);
    return `${v} (${d > 0 ? "+" : ""}${Number(d.toFixed(digits))})`;
  };
  for (const axis of ["all", "device", "timbre", "environment", "device_timbre"]) {
    lines.push(`## ${axis}`, "", head, sep);
    const entries = Object.entries(run.summary[axis]).sort((a, b) => (a[1].exact_pct || 0) - (b[1].exact_pct || 0));
    for (const [k, s] of entries) {
      const b = baseline && baseline.summary[axis] ? baseline.summary[axis][k] : null;
      lines.push(`| ${k} | ${s.trials} | ${cell(s, b, "exact_pct", 2)} | ${cell(s, b, "first_strike_exact_pct", 2)} | `
        + `${cell(s, b, "octave", 0)} | ${cell(s, b, "other", 0)} | ${cell(s, b, "timeout", 0)} | ${cell(s, b, "rejected", 0)} | `
        + `${cell(s, b, "missed", 0)} | ${cell(s, b, "attack_timeout_rate_pct", 1)} | ${cell(s, b, "latency_p50_ms", 1)} | ${cell(s, b, "latency_p95_ms", 1)} |`);
    }
    lines.push("");
  }
  if (run.strike_summary) {
    const strikeHead = "| 群 | 打鍵 | exact | 答えたうちの正答 | octave | other | timeout | rejected | missed | p50 | p95 | 180ms 超 |";
    const strikeSep = "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |";
    const sides = [
      ["labeled", "打鍵基準（期待音が鳴ったと確かめられた初打への応答）"],
      ["unlabeled", "打鍵基準・出題列を正解に使えない収録（生活雑音の中の演奏。参考）"]
    ];
    for (const [side, title] of sides) {
      const tables = run.strike_summary[side];
      if (!tables.all || !tables.all.all) continue;
      const excluded = Object.entries((run.strike_exclusions || {})[side] || {})
        .map(([reason, n]) => `${reason} ${n}`).join("、");
      lines.push(`## ${title}`, "", `確かめられず採点から外した窓: ${excluded || "なし"}`, "");
      for (const axis of ["all", "device", "timbre", "environment", "device_timbre"]) {
        lines.push(`### ${axis}`, "", strikeHead, strikeSep);
        const entries = Object.entries(tables[axis]).sort((a, b) => (a[1].exact_pct || 0) - (b[1].exact_pct || 0));
        for (const [k, s] of entries) {
          const b = baseline && baseline.strike_summary && baseline.strike_summary[side][axis]
            ? baseline.strike_summary[side][axis][k] : null;
          lines.push(`| ${k} | ${s.strikes} | ${cell(s, b, "exact_pct", 2)} | ${cell(s, b, "accepted_accuracy_pct", 2)} | `
            + `${cell(s, b, "octave", 0)} | ${cell(s, b, "other", 0)} | ${cell(s, b, "timeout", 0)} | ${cell(s, b, "rejected", 0)} | `
            + `${cell(s, b, "missed", 0)} | ${cell(s, b, "latency_p50_ms", 1)} | ${cell(s, b, "latency_p95_ms", 1)} | ${cell(s, b, "over_180ms", 0)} |`);
        }
        lines.push("");
      }
    }
  }
  lines.push("## 雑音だけの録音", "", "| 録音 | 端末 | 環境 | 分 | false accepted/分 | false attack/分 |", "| --- | --- | --- | ---: | ---: | ---: |");
  for (const n of run.negatives) {
    const b = baseline ? baseline.negatives.find((x) => x.wav === n.wav) : null;
    const fa = b && b.false_accepted_per_min !== n.false_accepted_per_min
      ? `${n.false_accepted_per_min} (${b.false_accepted_per_min})` : String(n.false_accepted_per_min);
    const fat = b && b.false_attack_per_min !== n.false_attack_per_min
      ? `${n.false_attack_per_min} (${b.false_attack_per_min})` : String(n.false_attack_per_min);
    lines.push(`| ${path.basename(n.wav)} | ${n.device} | ${n.environment} | ${n.minutes} | ${fa} | ${fat} |`);
  }
  lines.push("");
  return lines.join("\n");
}

function argValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

async function main(argv) {
  const command = argv[0];
  if (command === "build") return build(argv.slice(1));
  if (command === "strikes") return strikesCommand();
  if (command === "eval") return evaluate(argv.slice(1));
  process.stderr.write("usage: node scripts/lab_corpus.js build | strikes | eval [--options f.json] [--label name] [--compare results.json]\n");
  return 2;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  fitMapping, scoreWindow, isAnswer, classify, groupPerformances,
  findToneOnset, verifyTone, scoreStrike, STRIKE_MATCH_BEFORE_MS, STRIKE_MATCH_AFTER_MS
};
