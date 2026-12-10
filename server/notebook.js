"use strict";

// 手帳（計画書 D5）。練習 1 回の結果を検査し、手帳（notebooks.data）へ足し、スタンプを押すかを決める。
//
// 段階・曲・音名・シールの一覧と、スタンプの基準（STAMP_ACCURACY・STAMPS_TO_CLEAR）は、画面と同じ
// ui/curriculum.js・ui/songs.js・ui/marks.js をサーバーの起動時に動的 import して使う（値を二重に
// 持たない）。読み方は tests/songs.test.js が ui/songs.js を読むのと同じ（pathToFileURL で import）。
// どれも読み込みの時点では DOM にも localStorage にも触れない（tests/notebook.test.js が確かめる）。
// 読み込めない・形が合わないときは例外にし、サーバーは起動しない。黙ってスタンプの判定を飛ばさない。
//
// このファイルは DB も HTTP も知らない。時刻は引数で受け取る（テストで日本時間の朝を作るため）。

const path = require("node:path");
const { pathToFileURL } = require("node:url");

const UI_DIR = path.join(__dirname, "..", "ui");
const NOTEBOOK_VERSION = 1;
const DAY_MS = 24 * 60 * 60 * 1000;

// 受け取る値の上限。不正（段階を飛ばすなど）を防ぐためではなく、壊れたデータを入れないためのもの（D5）。
const LIMITS = Object.freeze({
  questions: 1000, // 1 回の問題数
  attemptsPerNote: 10000, // 1 回の中の、1 つの音への答えの数（2 回目以降の答えも数える）
  msPerAnswer: 60000, // 音ごとの ms は正解の速さの合計。1 問あたりこれを超えない
  reactionMs: 600000,
  inputCount: 10000,
  micCount: 100000,
  screenPx: 20000,
  durationMs: 6 * 60 * 60 * 1000,
  modeLength: 64,
  days: 400 // 手帳に残す練習した日の数（新しい方から）
});

const KINDS = Object.freeze(["step", "assignment", "song", "weak"]);
const INPUT_SOURCES = Object.freeze(["mic", "screen", "computer"]);
const MIC_COUNTS = Object.freeze(["attacks", "resolved", "unresolved", "clipped"]);
const MIC_MODES = Object.freeze(["full", "legacy_pitch_only", "unknown"]);
const CLIENT_RESULT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const LOCAL_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

// client_result_id が無いのにこれらがあれば、手帳を更新できない（二重に数えない保証が無い）ので断る。
const NOTEBOOK_FIELDS = Object.freeze([
  "kind", "step_id", "song_id", "note_stats", "sticker_id", "local_day",
  "input_counts", "mic_stats", "screen", "duration_ms"
]);

class ResultError extends Error {
  constructor(field, message) {
    super(message);
    this.name = "ResultError";
    this.field = field;
  }
}

// ---------------------------------------------------------------------------
// 画面のモジュールから基準を読む
// ---------------------------------------------------------------------------

function fail(file, what) {
  throw new Error(`ui/${file}: ${what}`);
}

function idsOf(list, file, name) {
  if (!Array.isArray(list) || list.length === 0) fail(file, `${name} must be a non-empty array`);
  const ids = list.map((item) => item && item.id);
  if (ids.some((id) => typeof id !== "string" || !id)) fail(file, `every entry of ${name} must have an id`);
  if (new Set(ids).size !== ids.length) fail(file, `${name} has duplicate ids`);
  return ids;
}

/** import した 3 つのモジュールから、判定に使う基準を組み立てる。形が合わなければ例外。 */
function buildRules({ curriculum, songs, marks }) {
  const { STEPS, ALL_NOTES, STAMP_ACCURACY, STAMPS_TO_CLEAR, currentStep, stepStatus } = curriculum || {};
  if (typeof STAMP_ACCURACY !== "number" || !(STAMP_ACCURACY > 0 && STAMP_ACCURACY <= 1)) {
    fail("curriculum.js", "STAMP_ACCURACY must be a number in (0, 1]");
  }
  if (!Number.isInteger(STAMPS_TO_CLEAR) || STAMPS_TO_CLEAR < 1) {
    fail("curriculum.js", "STAMPS_TO_CLEAR must be a positive integer");
  }
  const stepIds = idsOf(STEPS, "curriculum.js", "STEPS");
  if (!Array.isArray(ALL_NOTES) || ALL_NOTES.length === 0 || ALL_NOTES.some((n) => typeof n !== "string" || !n)) {
    fail("curriculum.js", "ALL_NOTES must be a non-empty array of note names");
  }
  if (typeof currentStep !== "function" || typeof stepStatus !== "function") {
    fail("curriculum.js", "currentStep and stepStatus must be functions");
  }
  const songIds = idsOf(songs && songs.SONGS, "songs.js", "SONGS");
  const stickerIds = idsOf(marks && marks.STICKERS, "marks.js", "STICKERS");
  return Object.freeze({
    stampAccuracy: STAMP_ACCURACY,
    stampsToClear: STAMPS_TO_CLEAR,
    steps: STEPS,
    stepIds: Object.freeze(stepIds),
    notes: Object.freeze([...ALL_NOTES]),
    songIds: Object.freeze(songIds),
    stickerIds: Object.freeze(stickerIds),
    currentStep,
    stepStatus
  });
}

/** ui/ の 3 つのモジュールを動的 import して基準を作る。サーバーは起動時に 1 回だけ呼ぶ。 */
async function loadRules(uiDir = UI_DIR) {
  const load = (file) => import(pathToFileURL(path.join(uiDir, file)).href);
  const [curriculum, songs, marks] = await Promise.all([load("curriculum.js"), load("songs.js"), load("marks.js")]);
  return buildRules({ curriculum, songs, marks });
}

// ---------------------------------------------------------------------------
// 日付
// ---------------------------------------------------------------------------

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function dayNumber(day) {
  const m = LOCAL_DAY.exec(String(day));
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // 2026-02-30 のような日付は Date.UTC が翌月へ繰り上げるので、元に戻らないものを断る。
  if (new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return ms / DAY_MS;
}

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 端末の日付として形が正しいか（YYYY-MM-DD で、実在する日付）。 */
function isLocalDayShape(day) {
  return typeof day === "string" && dayNumber(day) !== null;
}

/**
 * 形の正しい端末の日付（YYYY-MM-DD）を、そのまま練習した日として使ってよいか（計画書 D5）。
 * 「その生徒を作った日（UTC の日付）の前日」から「サーバーの UTC の日付の翌日」まで。
 * - 下限が無い（何日前でもよい）のは、置き場の結果が数日〜数週間遅れて届くため（先生があいことばを
 *   作り直して次のレッスンまで入れない、Wi-Fi の無い場所で練習した、など）。
 * - 下限を生徒を作った日にするのは、時計を戻した端末が「最初の練習から何日目」を壊さないため。
 * - 上限を翌日にするのは、未来の日付が連続日数の「最後の日」に居座らないため。世界の時差は
 *   UTC-12〜UTC+14 なので、どこの端末の「今日」も翌日までに入る（日本の 0〜9 時は UTC より 1 日進む）。
 * 幅の外でも結果は断らない（呼ぶ側が local_day を null にして、受け取った日の UTC の日付を使う）。
 */
function isAcceptableLocalDay(day, now, studentCreatedAt) {
  const n = dayNumber(day);
  if (n === null) return false;
  const first = dayNumber(utcDay(requireDate(studentCreatedAt, "studentCreatedAt"))) - 1;
  const last = dayNumber(utcDay(now)) + 1;
  return n >= first && n <= last;
}

function requireDate(value, name) {
  const date = value instanceof Date ? value : new Date(value);
  if (value === undefined || value === null || Number.isNaN(date.getTime())) {
    // 黙って下限を外さない（呼ぶ側の誤り）。
    throw new TypeError(`${name} must be a date`);
  }
  return date;
}

// ---------------------------------------------------------------------------
// 結果の検査
// ---------------------------------------------------------------------------

function present(value) {
  return value !== undefined && value !== null && value !== "";
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integerIn(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ResultError(field, `${field} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function noteList(rules, value, field, maxLength) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxLength) {
    throw new ResultError(field, `${field} must be an array of at most ${maxLength} note names`);
  }
  for (const note of value) {
    if (!rules.notes.includes(note)) throw new ResultError(field, `${field} contains an unknown note name`);
  }
  return [...value];
}

function countsObject(value, keys, max, field) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw new ResultError(field, `${field} must be an object`);
  const out = {};
  for (const [key, count] of Object.entries(value)) {
    if (!keys.includes(key)) throw new ResultError(field, `${field} has an unknown key`);
    out[key] = integerIn(count, 0, max, `${field}.${key}`);
  }
  return out;
}

function noteStats(rules, value) {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new ResultError("note_stats", "note_stats must be an object");
  const out = {};
  for (const [note, stat] of Object.entries(value)) {
    if (!rules.notes.includes(note)) throw new ResultError("note_stats", "note_stats has an unknown note name");
    if (!isPlainObject(stat) || Object.keys(stat).some((k) => !["n", "ok", "ms"].includes(k))) {
      throw new ResultError("note_stats", "note_stats values must be { n, ok, ms }");
    }
    const n = integerIn(stat.n, 0, LIMITS.attemptsPerNote, `note_stats.${note}.n`);
    const ok = integerIn(stat.ok, 0, n, `note_stats.${note}.ok`);
    const ms = integerIn(stat.ms, 0, ok * LIMITS.msPerAnswer, `note_stats.${note}.ms`);
    out[note] = { n, ok, ms };
  }
  return out;
}

function micStats(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw new ResultError("mic_stats", "mic_stats must be an object");
  const { mode, ...counts } = value;
  const out = countsObject(counts, MIC_COUNTS, LIMITS.micCount, "mic_stats");
  if (mode !== undefined && mode !== null) {
    if (!MIC_MODES.includes(mode)) throw new ResultError("mic_stats.mode", "mic_stats.mode is unknown");
    out.mode = mode;
  }
  return out;
}

function screenSize(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value) || Object.keys(value).some((k) => !["width", "height"].includes(k))) {
    throw new ResultError("screen", "screen must be { width, height }");
  }
  return {
    width: integerIn(value.width, 1, LIMITS.screenPx, "screen.width"),
    height: integerIn(value.height, 1, LIMITS.screenPx, "screen.height")
  };
}

function optionalId(value, ids, field, required) {
  if (!present(value)) {
    if (required) throw new ResultError(field, `${field} is required for this kind`);
    return null;
  }
  if (!required) throw new ResultError(field, `${field} is not allowed for this kind`);
  if (typeof value !== "string" || !ids.includes(value)) throw new ResultError(field, `${field} is unknown`);
  return value;
}

/**
 * 手帳を更新する結果（client_result_id がある）かどうか。client_result_id が無いのに D5 の項目が
 * あれば例外（手帳を黙って更新しない形で保存すると、画面の側が気付けない）。
 */
function isNotebookResult(body) {
  if (present(body.client_result_id)) return true;
  const field = NOTEBOOK_FIELDS.find((key) => present(body[key]));
  if (field) throw new ResultError("client_result_id", `client_result_id is required with ${field}`);
  return false;
}

/**
 * 手帳に関わる項目（client_result_id か D5 の項目のどれか）を持つ本文か。値の検査はしない。
 * server.js は、これを持つ本文を生徒本人からだけ受ける（先生は 403。WP-4b）。先生が送った D5 の結果は
 * 生徒の練習と見分けられず、βの数字（6 章）へ生徒の練習として入ってしまうため。
 */
function hasNotebookFields(body) {
  return present(body.client_result_id) || NOTEBOOK_FIELDS.some((key) => present(body[key]));
}

/** 再送の判定に使ってよい client_result_id の形か。 */
function isClientResultId(value) {
  return typeof value === "string" && CLIENT_RESULT_ID.test(value);
}

/**
 * D5 の結果の assignment_id の型。空（無い・null・""）か、空でない文字列だけを受ける。0 や false を
 * 受けると、server.js の持ち主の確認（`if (body.assignment_id)`）をすり抜けて "0" として保存される。
 */
function checkAssignmentIdType(body) {
  if (present(body.assignment_id) && typeof body.assignment_id !== "string") {
    throw new ResultError("assignment_id", "assignment_id must be a string");
  }
}

/**
 * D5 の結果を検査して、保存する形に揃える。student_id・assignment_id の持ち主の確認と、
 * 結果の ID・時刻は呼ぶ側（server.js）が行う。studentCreatedAt はその生徒を作った時刻で、
 * local_day を練習した日として使ってよいかの下限に使う（isAcceptableLocalDay）。
 */
function validateResult(rules, body, now, studentCreatedAt) {
  if (typeof body.client_result_id !== "string" || !CLIENT_RESULT_ID.test(body.client_result_id)) {
    throw new ResultError("client_result_id", "client_result_id must be 8-64 characters of A-Z, a-z, 0-9, _ or -");
  }
  if (!KINDS.includes(body.kind)) throw new ResultError("kind", `kind must be one of ${KINDS.join(", ")}`);
  const kind = body.kind;
  const stepId = optionalId(body.step_id, rules.stepIds, "step_id", kind === "step");
  const songId = optionalId(body.song_id, rules.songIds, "song_id", kind === "song");
  checkAssignmentIdType(body);
  const assignmentId = present(body.assignment_id) ? body.assignment_id : "";
  if (kind === "assignment" && !assignmentId) throw new ResultError("assignment_id", "assignment_id is required for this kind");
  if (kind !== "assignment" && assignmentId) throw new ResultError("assignment_id", "assignment_id is not allowed for this kind");

  // 形が違う・実在しない日付は断る。形が正しければ断らず、幅の外なら null にする（練習した日は
  // 受け取った日の UTC の日付になる。practiceDay）。
  if (!isLocalDayShape(body.local_day)) {
    throw new ResultError("local_day", "local_day must be a real date written YYYY-MM-DD");
  }
  const localDay = isAcceptableLocalDay(body.local_day, now, studentCreatedAt) ? body.local_day : null;

  const total = integerIn(body.total_questions, 0, LIMITS.questions, "total_questions");
  const correct = integerIn(body.correct_count, 0, total, "correct_count");
  const accuracy = body.accuracy;
  if (typeof accuracy !== "number" || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 1) {
    throw new ResultError("accuracy", "accuracy must be a number from 0 to 1");
  }
  // 画面は正解率を小数 3 桁に丸めて送る。それより大きく食い違う値は壊れている。
  const ratio = total ? correct / total : 0;
  if (Math.abs(accuracy - ratio) > 0.0005 + 1e-9) {
    throw new ResultError("accuracy", "accuracy does not match correct_count / total_questions");
  }
  let reaction = 0;
  if (body.average_reaction_ms !== undefined && body.average_reaction_ms !== null) {
    reaction = body.average_reaction_ms;
    if (typeof reaction !== "number" || !Number.isFinite(reaction) || reaction < 0 || reaction > LIMITS.reactionMs) {
      throw new ResultError("average_reaction_ms", `average_reaction_ms must be a number from 0 to ${LIMITS.reactionMs}`);
    }
  }
  const mode = body.mode === undefined || body.mode === null ? "random_notes" : body.mode;
  if (typeof mode !== "string" || !mode || mode.length > LIMITS.modeLength) {
    throw new ResultError("mode", `mode must be a string of at most ${LIMITS.modeLength} characters`);
  }

  let stickerId = null;
  if (present(body.sticker_id)) {
    if (typeof body.sticker_id !== "string" || !rules.stickerIds.includes(body.sticker_id)) {
      throw new ResultError("sticker_id", "sticker_id is unknown");
    }
    stickerId = body.sticker_id;
  }

  let duration = null;
  if (body.duration_ms !== undefined && body.duration_ms !== null) {
    duration = integerIn(body.duration_ms, 0, LIMITS.durationMs, "duration_ms");
  }

  return {
    client_result_id: body.client_result_id,
    kind,
    step_id: stepId,
    song_id: songId,
    assignment_id: assignmentId,
    mode,
    total_questions: total,
    correct_count: correct,
    accuracy,
    average_reaction_ms: reaction,
    missed_notes: noteList(rules, body.missed_notes, "missed_notes", LIMITS.questions),
    weak_notes: noteList(rules, body.weak_notes, "weak_notes", rules.notes.length),
    local_day: localDay,
    note_stats: noteStats(rules, body.note_stats),
    sticker_id: stickerId,
    input_counts: countsObject(body.input_counts, INPUT_SOURCES, LIMITS.inputCount, "input_counts"),
    mic_stats: micStats(body.mic_stats),
    screen: screenSize(body.screen),
    duration_ms: duration
  };
}

// ---------------------------------------------------------------------------
// 手帳
// ---------------------------------------------------------------------------

/**
 * 空の手帳。形は ui/store.js の端末の記録に合わせてあるが、端末ごとの好み（settings: 鍵盤の文字・
 * 音・マイク）は持たない（D5）。シールは「いつ」を持たず種類ごとの枚数にし、練習した日は新しい方から
 * LIMITS.days 日だけ残す。どの欄も、キーは段階・曲・音名・シールの一覧か日付に限られるので、
 * 練習を重ねても JSON は際限なく大きくならない。
 */
function emptyNotebook() {
  return { version: NOTEBOOK_VERSION, steps: {}, songs: {}, note_stats: {}, stickers: {}, days: {} };
}

function normalizeNotebook(data) {
  const base = emptyNotebook();
  if (!isPlainObject(data)) return base;
  for (const key of ["steps", "songs", "note_stats", "stickers", "days"]) {
    if (isPlainObject(data[key])) base[key] = data[key];
  }
  return base;
}

function round3(x) {
  return Number(x.toFixed(3));
}

function pruneDays(days) {
  const keys = Object.keys(days).sort();
  for (const key of keys.slice(0, Math.max(0, keys.length - LIMITS.days))) delete days[key];
}

/**
 * 検査済みの結果を手帳へ足す。スタンプは画面と同じ基準で、このサーバーが決める。
 * 返す outcome は結果と一緒に保存し、同じ client_result_id の再送にはそれをそのまま返す。
 */
function applyResult(rules, current, result) {
  const notebook = normalizeNotebook(JSON.parse(JSON.stringify(current ?? null)));
  const ratio = result.total_questions ? result.correct_count / result.total_questions : 0;
  const outcome = { stamp_earned: false, step_cleared: false, next_step_id: null, song_best: false, sticker_new: false };

  const day = practiceDay(result);
  if (!isLocalDayShape(day)) throw new Error("a result needs local_day or created_at");
  notebook.days[day] = (notebook.days[day] || 0) + 1;
  pruneDays(notebook.days);

  if (result.kind === "step") {
    const rec = notebook.steps[result.step_id] || { stamps: 0, best: 0, sessions: 0 };
    const wasCleared = rec.stamps >= rules.stampsToClear;
    rec.sessions += 1;
    rec.best = Math.max(rec.best, round3(ratio));
    if (ratio >= rules.stampAccuracy) {
      rec.stamps += 1;
      outcome.stamp_earned = true;
    }
    notebook.steps[result.step_id] = rec;
    outcome.step_cleared = !wasCleared && rec.stamps >= rules.stampsToClear;
    if (outcome.step_cleared) {
      const next = rules.stepIds[rules.stepIds.indexOf(result.step_id) + 1];
      outcome.next_step_id = next || null;
    }
  }

  if (result.kind === "song") {
    const rec = notebook.songs[result.song_id] || { best: 0, plays: 0 };
    outcome.song_best = rec.plays > 0 && round3(ratio) > rec.best;
    rec.plays += 1;
    rec.best = Math.max(rec.best, round3(ratio));
    notebook.songs[result.song_id] = rec;
  }

  for (const [note, stat] of Object.entries(result.note_stats || {})) {
    const rec = notebook.note_stats[note] || { n: 0, ok: 0, ms: 0 };
    rec.n += stat.n;
    rec.ok += stat.ok;
    rec.ms += stat.ms;
    notebook.note_stats[note] = rec;
  }

  if (result.sticker_id) {
    outcome.sticker_new = !(notebook.stickers[result.sticker_id] > 0);
    notebook.stickers[result.sticker_id] = (notebook.stickers[result.sticker_id] || 0) + 1;
  }

  return { notebook, outcome };
}

/** 先生のノートと画面が使う要約。いまのステップは ui/curriculum.js の currentStep で決める。 */
function summarize(rules, notebook) {
  const progress = { steps: normalizeNotebook(notebook).steps };
  const step = rules.currentStep(progress);
  const status = rules.stepStatus(progress, step);
  return {
    current_step_id: step.id,
    current_step_stamps: status.stamps,
    stamps_to_clear: rules.stampsToClear,
    cleared_steps: rules.steps.filter((s) => rules.stepStatus(progress, s).cleared).length
  };
}

// ---------------------------------------------------------------------------
// 先生のノートの「進み具合」（GET /api/v1/progress）
// ---------------------------------------------------------------------------

/**
 * 練習した日。端末の日付（local_day）があればそれ。無い（いまの画面が送る形、または幅の外で null にした
 * 日付。isAcceptableLocalDay）なら、受け取った日（created_at）の UTC の日付。
 */
function practiceDay(result) {
  return result.local_day || String(result.created_at).slice(0, 10);
}

/**
 * 連続日数。最後に練習した日から遡って、続いている日を数える。最後の日が、サーバーの UTC の日付の
 * 前日より前なら途切れている（0）。前日までを許すのは、端末の「昨日まで練習していれば、今日まだでも
 * 途切れていない」（ui/store.js の streakDays）に合わせるためと、端末の日付が UTC より進んでいる地域
 * （日本の 0〜9 時）で、今日の練習を「明日の日付」と見て 0 にしないため。
 */
function streakDays(results, now) {
  const days = new Set(results.map(practiceDay));
  if (days.size === 0) return 0;
  const latest = [...days].sort().at(-1);
  if (latest < addDays(utcDay(now), -1)) return 0;
  let streak = 0;
  for (let day = latest; days.has(day); day = addDays(day, -1)) streak += 1;
  return streak;
}

function computeProgress(results, now = new Date()) {
  const total = results.length;
  if (total === 0) {
    return {
      sessions: 0,
      average_accuracy: 0,
      average_reaction_ms: 0,
      streak_days: 0,
      weak_notes: []
    };
  }
  const accuracy = results.reduce((sum, item) => sum + Number(item.accuracy || 0), 0) / total;
  const reaction = results.reduce((sum, item) => sum + Number(item.average_reaction_ms || 0), 0) / total;
  const misses = new Map();
  for (const result of results) {
    for (const note of result.missed_notes || []) {
      misses.set(note, (misses.get(note) || 0) + 1);
    }
  }
  return {
    sessions: total,
    average_accuracy: Number(accuracy.toFixed(3)),
    average_reaction_ms: Math.round(reaction),
    streak_days: streakDays(results, now),
    weak_notes: [...misses.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([note, count]) => ({ note, count }))
  };
}

module.exports = {
  LIMITS,
  KINDS,
  NOTEBOOK_FIELDS,
  ResultError,
  buildRules,
  loadRules,
  isLocalDayShape,
  isAcceptableLocalDay,
  isClientResultId,
  hasNotebookFields,
  checkAssignmentIdType,
  isNotebookResult,
  validateResult,
  emptyNotebook,
  normalizeNotebook,
  applyResult,
  summarize,
  practiceDay,
  streakDays,
  computeProgress
};
