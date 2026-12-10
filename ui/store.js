// 端末に残す練習の記録。アカウントごとに分ける。
//
// 写し（onkan.v2.<アカウント ID>）は、サーバーの手帳（GET /api/v1/notebook の notebook）と同じ形に、
// 端末ごとの好み（settings: 鍵盤の文字・音・マイク）を足したもの（計画書 D5、WP-4b）。
//   { version, steps, songs, note_stats: { 音名: { n, ok, ms } }, stickers: { シール: 枚数 }, days, settings }
// すぐ表示するための写しで、正本はサーバーの手帳。置き場が空のときに、サーバーの手帳で置き換える
// （ui/sync.js の replaceCopy）。設定はサーバーへ送らない。

const PREFIX = "onkan.v2.";

function defaults() {
  return {
    version: 1,
    steps: {},
    songs: {},
    note_stats: {},
    stickers: {},
    settings: { keyLabels: false, names: "doremi", sound: true, micPreferred: false },
    days: {}
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * WP-4b より前の写しを、いまの形へ直す。音ごとの記録は noteStats という名前で、シールは
 * 練習のたびに { id, at } を足す配列だった（際限なく増えた）。シールは種類ごとの枚数にする。
 */
export function migrateProgress(data) {
  const base = defaults();
  if (!isPlainObject(data)) return base;
  const out = { ...base };
  for (const key of ["steps", "songs", "days"]) {
    if (isPlainObject(data[key])) out[key] = data[key];
  }
  out.note_stats = isPlainObject(data.note_stats) ? data.note_stats : isPlainObject(data.noteStats) ? data.noteStats : {};
  if (Array.isArray(data.stickers)) {
    const counts = {};
    for (const item of data.stickers) {
      const id = item && typeof item.id === "string" ? item.id : null;
      if (id) counts[id] = (counts[id] || 0) + 1;
    }
    out.stickers = counts;
  } else if (isPlainObject(data.stickers)) {
    out.stickers = data.stickers;
  }
  out.settings = { ...base.settings, ...(isPlainObject(data.settings) ? data.settings : {}) };
  return out;
}

export function loadProgress(accountId) {
  try {
    const raw = localStorage.getItem(PREFIX + accountId);
    if (!raw) return defaults();
    return migrateProgress(JSON.parse(raw));
  } catch {
    return defaults();
  }
}

export function saveProgress(accountId, progress) {
  try {
    localStorage.setItem(PREFIX + accountId, JSON.stringify(progress));
  } catch {
    // 保存できない環境（プライベートウィンドウなど）でも練習は続けられる。
  }
}

// 送れなかった練習結果の置き場（計画書 D5）。ログインが切れた・つながらなかったときに、結果を
// 捨てずにここへ入れる。起動時・ログイン時・手帳を開くたび・練習の終わりに、古い順に送り直す
// （ui/sync.js の flushUnsent。送り直すのはログイン中の本人の置き場だけ）。古いものから捨てて 50 件までにする。
// 本文は練習の終わりに作ったまま持つ（client_result_id と local_day を作り直さない）。WP-3b の画面が
// 入れた、client_result_id の無い従来の形の本文も、そのまま従来の形で送り直す。
const UNSENT_PREFIX = "onkan.unsent.";
const UNSENT_MAX = 50;

export function unsentResults(accountId) {
  try {
    const list = JSON.parse(localStorage.getItem(UNSENT_PREFIX + accountId) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function keepUnsentResult(accountId, body, at = new Date().toISOString()) {
  try {
    const list = unsentResults(accountId);
    // 同じ client_result_id の結果は 2 つ置かない（置いても、サーバーは 1 回しか数えない）。
    const id = body && body.client_result_id;
    if (id && list.some((item) => item && item.body && item.body.client_result_id === id)) return true;
    list.push({ at, body });
    localStorage.setItem(UNSENT_PREFIX + accountId, JSON.stringify(list.slice(-UNSENT_MAX)));
    return true;
  } catch {
    return false;
  }
}

/**
 * 置き場から 1 件外す。送り直しが終わった（または通らないと分かった）結果。読み直してから外すので、
 * その間に別のタブが足した結果は残る。見つからなければ外したことにする（もう無い）。書けなければ false。
 */
export function removeUnsentResult(accountId, entry) {
  try {
    const list = unsentResults(accountId);
    const key = JSON.stringify(entry);
    const index = list.findIndex((item) => JSON.stringify(item) === key);
    if (index < 0) return true;
    list.splice(index, 1);
    if (list.length) localStorage.setItem(UNSENT_PREFIX + accountId, JSON.stringify(list));
    else localStorage.removeItem(UNSENT_PREFIX + accountId);
    return true;
  } catch {
    return false;
  }
}

/**
 * 音ごとの読みの記録へ 1 回ぶん足す。`stats` は練習 1 回ぶんの { 音名: { n, ok, ms } }（送る本文の note_stats）。
 * 端末の写しへは、練習の終わりに結果として足す（ui/sync.js の applyResult）。答えるたびに写しへ足すと、
 * 結果を足したときに二重に数える。
 */
export function recordAnswer(stats, note, correct, ms) {
  const s = stats[note] || { n: 0, ok: 0, ms: 0 };
  s.n += 1;
  if (correct) {
    s.ok += 1;
    s.ms += Math.min(ms, 8000);
  }
  stats[note] = s;
}

export function todayKey(date = new Date()) {
  const d = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 10);
}

export function streakDays(progress) {
  let n = 0;
  const d = new Date();
  for (;;) {
    const key = todayKey(d);
    if (!progress.days[key]) {
      if (n === 0) {
        // 今日まだ練習していなくても、昨日までの連続は途切れていない。
        d.setDate(d.getDate() - 1);
        if (!progress.days[todayKey(d)]) return 0;
        continue;
      }
      return n;
    }
    n += 1;
    d.setDate(d.getDate() - 1);
  }
}
