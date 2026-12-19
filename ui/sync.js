// 手帳の同期（計画書 D5、WP-4b）。練習の結果の本文を作る、置き場の結果を送り直す、端末の写しを
// サーバーの手帳で置き換える、βの計測（答えの入力手段、マイクの聴き取り）を数える。
//
// DOM にも fetch にも localStorage にも触らない。送る・置く・読むは呼ぶ側（app.js）が関数で渡す。
// Node のテストから直接呼べる（tests/sync.test.js）。app.js がこれを正しい場所で使っていることは
// tests/app-guards.test.js が確かめる。
//
// 端末の写し（app.progress。ui/store.js が localStorage に置く）は、サーバーの手帳（notebooks.data）と
// 同じ形に、端末ごとの好み（settings）を足したもの。
//   { version, steps, songs, note_stats, stickers: { シール: 枚数 }, days, settings }
// 送れなかった結果を端末で数えるときは、サーバーの server/notebook.js の applyResult と同じ規則
// （applyResult。基準は ui/curriculum.js）で足す。二つが食い違わないことは tests/sync.test.js が
// 同じ結果の列を両方に流して確かめる。

import { STEPS, STAMPS_TO_CLEAR, STAMP_ACCURACY } from "./curriculum.js";
import { sendFailurePlan, shouldKeepUnsent } from "./session.js";

const NOTEBOOK_VERSION = 1;
const DAYS_KEPT = 400; // サーバーと同じ（server/notebook.js の LIMITS.days）
const NOTEBOOK_KEYS = ["steps", "songs", "note_stats", "stickers", "days"];

// サーバーが受ける上限（server/notebook.js の LIMITS）。越えると 400 で結果が失われるので、送る前に収める。
const LIMITS = Object.freeze({
  reactionMs: 600000,
  inputCount: 10000,
  micCount: 100000,
  screenPx: 20000,
  durationMs: 6 * 60 * 60 * 1000
});

export const INPUT_SOURCES = Object.freeze(["mic", "screen", "computer"]);
const MIC_COUNTS = Object.freeze(["attacks", "resolved", "unresolved", "clipped"]);

// ---------------------------------------------------------------------------
// 誰の結果を送るか
// ---------------------------------------------------------------------------

/**
 * この人の練習の結果を送るか（置き場へ入れるかも同じ）。生徒本人だけ。先生の試しの練習は、送らず、
 * 置き場にも入れず、端末の写しも書き換えない（サーバーも先生の D5 の結果を 403 で断る）。
 */
export function shouldSendResult(account) {
  return Boolean(account && account.role === "student" && typeof account.account_id === "string" && account.account_id);
}

// ---------------------------------------------------------------------------
// 手帳（サーバーと同じ形）
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export function emptyNotebook() {
  return { version: NOTEBOOK_VERSION, steps: {}, songs: {}, note_stats: {}, stickers: {}, days: {} };
}

/** サーバーの normalizeNotebook と同じ。欄が欠けていても壊れていても、空の欄で補う。 */
export function normalizeNotebook(data) {
  const base = emptyNotebook();
  if (!isPlainObject(data)) return base;
  for (const key of NOTEBOOK_KEYS) {
    if (isPlainObject(data[key])) base[key] = data[key];
  }
  return base;
}

function round3(x) {
  return Number(x.toFixed(3));
}

function pruneDays(days) {
  const keys = Object.keys(days).sort();
  for (const key of keys.slice(0, Math.max(0, keys.length - DAYS_KEPT))) delete days[key];
}

/**
 * 結果を手帳へ足し、`{ notebook, outcome }` を返す（渡した手帳は書き換えない）。server/notebook.js の
 * applyResult と同じ規則: スタンプは正解の数 / 問題の数が STAMP_ACCURACY 以上で 1 つ、STAMPS_TO_CLEAR に
 * 届いたときだけ step_cleared。曲は最高の正解率、宿題と苦手な音は段階にも曲にも数えない。
 * 練習した日は local_day（端末が練習の終わりに決めた日付）。
 */
export function applyResult(notebook, result) {
  // 写し（settings を持つ）を渡されても、手帳の欄だけを扱う（normalizeNotebook が欄を選ぶ）。
  const next = normalizeNotebook(clone(notebook ?? null));
  const ratio = result.total_questions ? result.correct_count / result.total_questions : 0;
  const outcome = { stamp_earned: false, step_cleared: false, next_step_id: null, song_best: false, sticker_new: false };

  const day = result.local_day;
  next.days[day] = (next.days[day] || 0) + 1;
  pruneDays(next.days);

  if (result.kind === "step") {
    const rec = next.steps[result.step_id] || { stamps: 0, best: 0, sessions: 0 };
    const wasCleared = rec.stamps >= STAMPS_TO_CLEAR;
    rec.sessions += 1;
    rec.best = Math.max(rec.best, round3(ratio));
    if (ratio >= STAMP_ACCURACY) {
      rec.stamps += 1;
      outcome.stamp_earned = true;
    }
    next.steps[result.step_id] = rec;
    outcome.step_cleared = !wasCleared && rec.stamps >= STAMPS_TO_CLEAR;
    if (outcome.step_cleared) {
      const index = STEPS.findIndex((s) => s.id === result.step_id);
      outcome.next_step_id = STEPS[index + 1] ? STEPS[index + 1].id : null;
    }
  }

  if (result.kind === "song") {
    const rec = next.songs[result.song_id] || { best: 0, plays: 0 };
    outcome.song_best = rec.plays > 0 && round3(ratio) > rec.best;
    rec.plays += 1;
    rec.best = Math.max(rec.best, round3(ratio));
    next.songs[result.song_id] = rec;
  }

  for (const [note, stat] of Object.entries(result.note_stats || {})) {
    const rec = next.note_stats[note] || { n: 0, ok: 0, ms: 0 };
    rec.n += stat.n;
    rec.ok += stat.ok;
    rec.ms += stat.ms;
    next.note_stats[note] = rec;
  }

  if (result.sticker_id) {
    outcome.sticker_new = !(next.stickers[result.sticker_id] > 0);
    next.stickers[result.sticker_id] = (next.stickers[result.sticker_id] || 0) + 1;
  }

  return { notebook: next, outcome };
}

/**
 * 端末の写しの手帳の欄を、渡した手帳で置き換える（写しそのものを書き換える。settings は残す）。
 * app.progress を同じオブジェクトのまま新しくするため。
 */
export function replaceCopy(copy, notebook) {
  const fresh = normalizeNotebook(clone(notebook ?? null));
  copy.version = fresh.version;
  for (const key of NOTEBOOK_KEYS) copy[key] = fresh[key];
  return copy;
}

/** 写しへ結果を足して（端末で数えて）、その outcome を返す。送れずに置き場へ入れた結果に使う。 */
export function applyToCopy(copy, result) {
  const { notebook, outcome } = applyResult(copy, result);
  replaceCopy(copy, notebook);
  return outcome;
}

/** 持っているシールの ID（1 枚以上）。drawSticker（ui/marks.js）の「もう持っている」に渡す。 */
export function ownedStickers(copy) {
  const stickers = isPlainObject(copy?.stickers) ? copy.stickers : {};
  return Object.keys(stickers).filter((id) => stickers[id] > 0);
}

// ---------------------------------------------------------------------------
// 計測（6 章。検出器の側は変えない）
// ---------------------------------------------------------------------------

export function emptyInputCounts() {
  return { mic: 0, screen: 0, computer: 0 };
}

/** 答えの入力手段を 1 つ数える。mic（マイク）・screen（画面の鍵盤）・computer（パソコンのキー）だけ。 */
export function countInput(counts, source) {
  if (counts && INPUT_SOURCES.includes(source)) counts[source] += 1;
  return counts;
}

export function emptyMicStats() {
  return { attacks: 0, resolved: 0, unresolved: 0, clipped: 0 };
}

/**
 * 音量から立った打鍵（attack）を数える。音の変わり目から立てた attack（source が pitch_change）は
 * 数えない。弾いていないのに立つことがある入口で、「打鍵」ではないため（AGENTS.md 2 章）。
 */
export function countMicAttack(stats, attack) {
  if (!stats || !attack) return stats;
  if (attack.source === "pitch_change") return stats;
  stats.attacks += 1;
  return stats;
}

/**
 * 第2段の答え（terminal pitch）を数える。音名が決まった（resolved）、音が大きすぎた（clipped）、
 * 決まらなかった（それ以外）。音の変わり目から立てた attack の「決まらなかった」は数えない
 * （弾いていないのに立つことがあり、押さえているだけで数が増えるため）。決まったものは数える。
 */
export function countMicPitch(stats, pitch) {
  if (!stats || !pitch) return stats;
  if (pitch.status === "resolved") stats.resolved += 1;
  else if (pitch.reject_reason === "clipped") stats.clipped += 1;
  else if (pitch.attack_source !== "pitch_change") stats.unresolved += 1;
  return stats;
}

/** マイクの経路（detector.getCapability() の mode）。サーバーが受ける 3 つのどれかにする。 */
export function micMode(capability) {
  const mode = capability && capability.mode;
  return mode === "full" || mode === "legacy_pitch_only" ? mode : "unknown";
}

// ---------------------------------------------------------------------------
// 送る本文
// ---------------------------------------------------------------------------

/**
 * 結果の ID（client_result_id。8〜64 文字の A-Za-z0-9_-）。crypto.randomUUID は安全なコンテキストでしか
 * 使えない（LAN の http では無い）ので、無ければ getRandomValues で 128 ビットを作る。
 */
export function newClientResultId(cryptoLike = globalThis.crypto) {
  if (cryptoLike && typeof cryptoLike.randomUUID === "function") return cryptoLike.randomUUID();
  if (cryptoLike && typeof cryptoLike.getRandomValues === "function") {
    const bytes = cryptoLike.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  throw new Error("no random source for client_result_id");
}

function clampInt(value, min, max) {
  const n = Math.round(Number(value) || 0);
  return Math.min(max, Math.max(min, n));
}

function cleanCounts(counts, keys, max) {
  const out = {};
  for (const key of keys) out[key] = clampInt(counts?.[key], 0, max);
  return out;
}

function cleanNoteStats(stats) {
  const out = {};
  for (const [note, s] of Object.entries(stats || {})) {
    if (!s || !(s.n > 0)) continue;
    out[note] = { n: clampInt(s.n, 0, 10000), ok: clampInt(s.ok, 0, s.n), ms: clampInt(s.ms, 0, s.ok * 60000) };
  }
  return out;
}

/**
 * 練習 1 回の結果の本文（計画書 D5）。client_result_id と local_day は練習の終わりに決めた値を渡す。
 * 置き場へ入れた結果は、この本文のまま送り直す（作り直さない。作り直すと二重に数え、日付も送った日になる）。
 * 端末を特定する情報（User-Agent、端末 ID など）は入れない。screen は画面（窓）の大きさだけ。
 */
export function buildResultBody({
  config, song = null, measure = false, total, correct, averageMs = 0, misses = [], noteStats = {},
  stickerId = null, clientResultId, localDay, inputCounts = null, micStats = null, screen = null, durationMs = null
}) {
  const kind = config.kind;
  const accuracy = total ? correct / total : 0;
  return {
    client_result_id: clientResultId,
    kind,
    step_id: kind === "step" ? config.stepId : null,
    song_id: kind === "song" ? config.songId : null,
    assignment_id: kind === "assignment" ? String(config.assignmentId || "") : "",
    mode: song ? `song_reading:${song.id}` : measure ? "measure_reading" : "single_notes",
    total_questions: total,
    correct_count: correct,
    accuracy: Number(accuracy.toFixed(3)),
    average_reaction_ms: clampInt(averageMs, 0, LIMITS.reactionMs),
    missed_notes: misses.slice(),
    weak_notes: [...new Set(misses)],
    local_day: localDay,
    note_stats: cleanNoteStats(noteStats),
    sticker_id: stickerId,
    input_counts: inputCounts ? cleanCounts(inputCounts, INPUT_SOURCES, LIMITS.inputCount) : null,
    mic_stats: micStats ? { mode: micMode({ mode: micStats.mode }), ...cleanCounts(micStats, MIC_COUNTS, LIMITS.micCount) } : null,
    screen: screen ? { width: clampInt(screen.width, 1, LIMITS.screenPx), height: clampInt(screen.height, 1, LIMITS.screenPx) } : null,
    duration_ms: durationMs === null || durationMs === undefined ? null : clampInt(durationMs, 0, LIMITS.durationMs)
  };
}

/**
 * 送る本文に、練習した生徒（置き場の持ち主）の student_id を載せる（WP-4b の F2）。サーバーは、セッションの
 * 生徒と違えば保存せずに 409 で断る。結果を送っている間にクッキーが別の生徒に替わっても（同じタブの
 * 参加リンク、別のタブでの参加）、A の練習が B の分にならない。置き場の本文は書き換えず、送るときに付ける。
 * 置き場にある従来の形の結果と、student_id の無い D5 の結果も、これで持ち主の ID を載せて送られる。
 */
export function withOwner(body, ownerId) {
  return { ...body, student_id: ownerId };
}

// ---------------------------------------------------------------------------
// 送り直し
// ---------------------------------------------------------------------------

/**
 * 置き場の結果を古い順に 1 本ずつ送る。`list()` はいまの置き場（古い順）、`remove(entry)` はその 1 件を
 * 外して成否を返す、`send(body)` は送る（失敗は例外）。
 * - 送れたら外して次へ。
 * - 送り直しても通らない失敗（400 など。shouldKeepUnsent が false）は、外して次へ。
 * - ログインが切れた・つながらない・混んでいる・サーバーの不調・練習した生徒といま入っている生徒が違う（409）
 *   なら、そこで止める（残りは置いたまま）。
 * 返り値の `ok` は、置き場が空になったか。置き場は渡された持ち主のものだけを扱う（呼ぶ側が決める）。
 * 外せなかった（端末に書けない）ときも止める。同じ結果を送り続けないため。
 */
export async function flushUnsent({ list, remove, send, max = 200 }) {
  let sent = 0;
  let dropped = 0;
  for (let i = 0; i < max; i += 1) {
    const entry = list()[0];
    if (!entry) return { ok: true, sent, dropped, error: null };
    try {
      await send(entry.body);
    } catch (error) {
      if (shouldKeepUnsent(error)) return { ok: false, sent, dropped, error };
      if (!remove(entry)) return { ok: false, sent, dropped, error };
      dropped += 1;
      continue;
    }
    if (!remove(entry)) return { ok: false, sent, dropped, error: null };
    sent += 1;
  }
  return { ok: false, sent, dropped, error: null };
}

/**
 * 送った結果への応答が、D5 の結果として手帳を更新したものか（`notebook` と `outcome` があるか）。
 * D5 を知らない古いサーバー（切り戻しの直後など）は項目を読み捨てて `{ result }` だけを返す。そのとき
 * 写しを空の手帳で置き換えると、端末のスタンプが全部消える。呼ぶ側は、false なら端末で数える。
 */
export function isNotebookAnswer(response) {
  const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
  return plain(response) && plain(response.notebook) && plain(response.outcome);
}

/**
 * 結果を送った（置き場へ入れた）後に、端末の写しをどうするか。`copy` は、端末に**いま保存されている**写しを
 * 読み直したもの（メモリの app.progress ではない。開きっぱなしの古いタブのメモリは、別のタブが保存した写しより
 * 古いことがあり、それを数えて保存すると新しいスタンプやシールを消す）。`copy` を書き換え、
 * `{ outcome, save }` を返す。`unsentLeft` はいま置き場に残っている数。
 * - 送れた: サーバーの outcome で見せる。置き場が空なら写しをサーバーの手帳で置き換え、残っていれば端末で数える。
 *   応答に手帳と outcome が無ければ（D5 を知らない古いサーバー）、置き換えずに端末で数える。
 * - 置き場へ入れた: 同じ規則で端末で数える。
 * - 送り直しても通らない（rejected）・置けなかった（lost）: 数えず、保存もしない（save: false）。
 */
export function settleCopy(copy, settled, body, unsentLeft) {
  const status = settled && settled.status;
  if (status === "sent") {
    if (!isNotebookAnswer(settled.response)) return { outcome: applyToCopy(copy, body), save: true };
    if (unsentLeft === 0) replaceCopy(copy, settled.response.notebook);
    else applyToCopy(copy, body);
    return { outcome: settled.response.outcome, save: true };
  }
  if (status === "kept") return { outcome: applyToCopy(copy, body), save: true };
  return { outcome: null, save: false };
}

/**
 * 結果の送信・置き場の送り直し・手帳を開くときの読み込みにかける時間の上限（ミリ秒）。越えたら、つながらない
 * ときと同じに扱う（置き場へ入れて結果画面を出す。手帳は端末の写しで描く）。中断は fetch の AbortError に
 * なり、ApiError ではないので shouldKeepUnsent が「残す」に分ける（400 などと取り違えて捨てない）。
 */
export const SEND_TIMEOUT_MS = 10000;

/**
 * 締め切り（`Date.now()` の値）までの残りの ms。手帳を開くときは、送り直し・手帳・記録の読み込みを
 * 合わせて SEND_TIMEOUT_MS で区切るので、後の読み込みには残りだけを渡す（1 つずつ 10 秒にすると、
 * 止まった接続で手帳が出るまで 20 秒かかった）。`api()` の `timeoutMs` は 0 だと「区切らない」になるので、
 * 締め切りを過ぎていても 1 を返す（すぐ打ち切る）。
 */
export function timeLeft(deadline, now = Date.now()) {
  return Math.max(1, Math.ceil(deadline - now));
}

/** 結果の送信がこれより長くかかったら、練習画面の言葉の欄に SENDING_TEXT を出す。 */
export const SENDING_NOTICE_MS = 1000;
export const SENDING_TEXT = "きろくを 先生に とどけています…";

/**
 * 練習の終わりに結果を送る。置き場に結果が残っていれば、先にそれを古い順に送り（`flush`）、空になって
 * から、この練習の結果を送る（`send`）。サーバーの outcome（スタンプ・クリア）を端末で数えた順と
 * 同じにするため。置き場が空にならなかった・この結果を送れなかったときは、`keep(body)` で置き場の
 * 最後へ入れる（順番が保たれる）。
 *
 * status: "sent"（送れた。response はサーバーの答え）、"kept"（置き場へ入れた）、
 * "lost"（置くべきだったが端末に書けなかった）、"rejected"（送り直しても通らない。置かない）。
 * toWelcome はログインが切れていた（401）か。switched は、練習した生徒といま入っている生徒が違った（409）か。
 */
export async function submitResult({ body, flush, send, keep }) {
  let error = null;
  const flushed = await flush();
  if (flushed.ok) {
    try {
      return { status: "sent", response: await send(body), error: null, toWelcome: false };
    } catch (err) {
      error = err;
    }
  } else {
    error = flushed.error;
  }
  const plan = sendFailurePlan(error);
  if (!plan.keep) return { status: "rejected", response: null, error, toWelcome: plan.toWelcome, switched: plan.switched };
  const kept = Boolean(keep(body));
  return { status: kept ? "kept" : "lost", response: null, error, toWelcome: plan.toWelcome, switched: plan.switched };
}

/**
 * 置き場の送り直しと写しの置き換えを、1 本ずつ順に走らせる。同時に 2 本走ると、同じ結果を二度送ったり、
 * 送り直しの途中で写しを置き換えたりする。`locks`（navigator.locks。安全なコンテキストにだけある）が
 * あれば、同じ端末の別のタブとも順番にする。無ければこのタブの中だけで順番にする。
 *
 * `deadline`（`Date.now()` の値）を渡すと、順番が来ないままその時刻を過ぎたら `fn` を走らせずに
 * `TimeoutError` で断る（`navigator.locks` の待ちも `signal` でやめる）。手帳を開くとき、別のタブが止まった
 * 送信で順番を持っていると、手帳が出るまで 19 秒かかった（WP-4b の直しの確認の O6）。順番が来て `fn` が
 * 走り始めたら、もう断らない（`fn` の中の送信にはそれぞれ時間の上限がある）。
 */
export function createExclusive(locks = null, name = "onkan-notebook-sync") {
  let chain = Promise.resolve();
  return function exclusive(fn, { deadline = null } = {}) {
    let timedOut = false;
    let timer = null;
    const controller = deadline !== null && typeof AbortController === "function" ? new AbortController() : null;
    const guarded = () => {
      if (timedOut) throw exclusiveTimeout();
      // 走り始めたら、締め切りの見張りを外す（もう断らない）。timer は下で同期的に決まり、guarded は
      // chain.then の後（マイクロタスク以降）にしか走らないので、ここでは必ず決まっている。
      clearTimeout(timer);
      return fn();
    };
    const useLocks = locks && typeof locks.request === "function";
    const run = () => (useLocks
      ? (controller ? locks.request(name, { signal: controller.signal }, guarded) : locks.request(name, guarded))
      : guarded());
    const result = chain.then(run, run);
    chain = result.catch(() => {});
    if (deadline === null) return result;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (controller) controller.abort();
        reject(exclusiveTimeout());
      }, Math.max(0, deadline - Date.now()));
      result.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
    });
  };
}

/** 順番を待ちきれなかったときの失敗。ApiError ではないので shouldKeepUnsent は「残す」に分ける。 */
function exclusiveTimeout() {
  const error = new Error("waited too long for the notebook sync");
  error.name = "TimeoutError";
  return error;
}

// ---------------------------------------------------------------------------
// 結果画面の言葉
// ---------------------------------------------------------------------------

/**
 * 結果画面の段階の欄の一言。`outcome` が null（記録できなかった: lost・rejected）なら何も言わない。
 * 「正解率 85% でスタンプがもらえます。」を出すと、85% を超えたのにスタンプが無い理由が子どもに伝わらない。
 * `nextTitle` は次の段階の名前（最後の段階なら null）。
 */
export function stepResultText(outcome, { nextTitle = null, stampAccuracy = STAMP_ACCURACY } = {}) {
  if (!outcome) return "";
  if (outcome.step_cleared) return `ステップクリア！${nextTitle ? `次は「${nextTitle}」です。` : "読譜の道をすべて歩きました。"}`;
  if (outcome.stamp_earned) return "スタンプをひとつ押しました。";
  return `正解率 ${Math.round(stampAccuracy * 100)}% でスタンプがもらえます。`;
}

/** 結果画面に添える言葉。送れたときは何も言わない。 */
export function resultNotice(status) {
  switch (status) {
    case "kept":
      return "きろくは あとで 先生に とどきます。この たんまつの 手帳には のこっています。";
    case "lost":
    case "rejected":
      return "この れんしゅうは きろく できませんでした。";
    case "trial":
      return "先生の試しの練習なので、記録は残しません。";
    default:
      return "";
  }
}
