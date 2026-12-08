// 端末に残す練習の記録。サーバーの練習結果とは別に、音ごとの読みの速さと正確さ、
// 段階の進み、集めたシール、画面の好みを持つ。アカウントごとに分ける。

const PREFIX = "onkan.v2.";

function defaults() {
  return {
    steps: {},
    stickers: [],
    noteStats: {},
    settings: { keyLabels: false, names: "doremi", sound: true, micPreferred: false },
    days: {}
  };
}

export function loadProgress(accountId) {
  try {
    const raw = localStorage.getItem(PREFIX + accountId);
    if (!raw) return defaults();
    const data = JSON.parse(raw);
    const base = defaults();
    return { ...base, ...data, settings: { ...base.settings, ...(data.settings || {}) } };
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
// 捨てずにここへ入れる。送り直しは WP-4 で作る。古いものから捨てて 50 件までにする。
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
    list.push({ at, body });
    localStorage.setItem(UNSENT_PREFIX + accountId, JSON.stringify(list.slice(-UNSENT_MAX)));
    return true;
  } catch {
    return false;
  }
}

export function recordAnswer(progress, note, correct, ms) {
  const s = progress.noteStats[note] || { n: 0, ok: 0, ms: 0 };
  s.n += 1;
  if (correct) {
    s.ok += 1;
    s.ms += Math.min(ms, 8000);
  }
  progress.noteStats[note] = s;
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
