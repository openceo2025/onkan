// Onkan — 読譜手帳
//
// 画面は 6 つ。ようこそ / 生徒の手帳 / 練習 / 結果 / 先生のノート / 生徒ごとの記録。
// 練習は紙の楽譜を読むことそのもの。音符は流れてこない。1 ページ（1 小節）を
// 左から右へ読み、読み終えたらページをめくる。正解には先生の赤ペンの丸、
// 読み違えにはレ点と「どこを弾いたか」を薄く書き添える。

import { engrave, engraveBars, fitScore, ghostHead, redCircle, redTick, el as svgEl } from "./ui/notation.js";
import { hanamaru, stamp, sticker, STICKERS, stickerById, drawSticker } from "./ui/marks.js";
import {
  STEPS, STAMPS_TO_CLEAR, STAMP_ACCURACY, stepById, stepStatus, currentStep,
  notesForRange, buildSession, noteLabel, readingCue, ALL_NOTES, NATURALS
} from "./ui/curriculum.js";
import { createKeyboard, keyForCode, playNote, preloadSamples, audioContext } from "./ui/piano.js";
import {
  loadProgress, saveProgress, recordAnswer, todayKey, streakDays, keepUnsentResult, unsentResults, removeUnsentResult
} from "./ui/store.js";
import { SONGS, songById, songPages, parseScore, durationOf } from "./ui/songs.js";
import {
  ApiError, takeLinkFromLocation, shouldEndSession, unsentOwnerId, unsentNotice, isAccountMismatch, accountSwitchedNotice, switchCheck, tabAccountHeaders, NOTEBOOK_BUSY_TEXT,
  micErrorText, micModeNotice, joinLink, formatJoinCode, errorText, limitMessage
} from "./ui/session.js";
import {
  shouldSendResult, applyResult, replaceCopy, ownedStickers, emptyInputCounts, countInput,
  emptyMicStats, countMicAttack, countMicPitch, micMode, newClientResultId, buildResultBody, flushUnsent,
  submitResult, createExclusive, resultNotice, settleCopy, stepResultText, withOwner,
  SEND_TIMEOUT_MS, SENDING_NOTICE_MS, SENDING_TEXT, timeLeft
} from "./ui/sync.js";

// 以前の版がログインの代わりに置いていた写し。いまは認証にも画面の分岐にも使わず、見つけたら消す。
// ログインしているかどうかは、いつもサーバーに聞く（GET /api/v1/me。クッキーのセッション）。
const LEGACY_ACCOUNT_KEY = "onkan_account";
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
// 練習画面の譜面の 1 間（px）の上限。広い画面でも譜面を器いっぱいに伸ばさず、紙の上の大きさを保つ。
const PRACTICE_SPACE_MAX = 32;

const app = {
  account: null,
  progress: null,
  practice: null,
  mic: { on: false, subs: [], log: [], level: null, panel: null, starting: null },
  lastConfig: null,
  replay: null,
  // パソコンのキーで鍵盤を押している最中だけ "computer"。画面の鍵盤との区別に使う（input_counts）。
  pressSource: null
};

// 置き場の送り直しと写しの置き換えは、1 本ずつ順に走らせる（ui/sync.js の createExclusive）。
const syncExclusive = createExclusive(typeof navigator !== "undefined" ? navigator.locks : null);

// ---------------------------------------------------------------------------
// 小さな道具
// ---------------------------------------------------------------------------

function h(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "html") node.innerHTML = v;
      else node.setAttribute(k, v === true ? "" : String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return node;
}

const $ = (id) => document.getElementById(id);
const view = () => $("view");

function toast(message, tone = "") {
  const t = $("toast");
  t.textContent = message;
  t.className = `toast show ${tone}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = "toast"; }, 3200);
}

/**
 * サーバーの API を呼ぶ。ログインはクッキー（HTTPS では __Host-onkan_sid、開発の HTTP では onkan_sid）だけで、ほかに何も付けない。
 * 失敗は ApiError（status と code）で投げ、画面には errorText() で言葉にしてから出す。
 * つながらなかったときは fetch の例外をそのまま投げる（errorText が「つながりませんでした」にする）。
 * ログイン中に 401 が返ったら（期限切れ、先生があいことばを作り直した、ほかの端末でログアウトした）、
 * ようこそ画面へ戻して理由を伝える。`keepOn401` を付けた呼び出しは、戻す前に自分で後始末をする。
 * 戻すかどうかの判定は ui/session.js の shouldEndSession（tests/app-guards.test.js がこの関数ごと動かして確かめる）。
 */
async function api(path, options = {}) {
  // タブの本人をヘッダーで伝える（WP-4b の F5）。別のタブでほかの人が入ってクッキーが替わっていれば、サーバーは
  // 何もせずに 409 で断る（先生 A のタブから先生 B のクラスを書き換えない）。/auth/*・/me・/health には付けない。
  const headers = { ...tabAccountHeaders(path, app.account) };
  // この呼び出しを始めたときに入っていた人。答えが来るまでに入れ替わりに従っていたら、もう一度は従わない。
  const startedAs = app.account;
  if (options.body) headers["Content-Type"] = "application/json";
  // `timeoutMs` を付けた呼び出しは、その時間で打ち切る（本文の読み込みも含む）。打ち切ると fetch が AbortError を
  // 投げ、つながらないときと同じに扱われる（ui/session.js の shouldKeepUnsent が「残す」に分ける）。
  const controller = options.timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), options.timeoutMs) : null;
  let res;
  let payload;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: options.method || "GET",
      headers,
      credentials: "same-origin",
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller ? controller.signal : undefined
    });
    payload = await res.json().catch((e) => {
      // 本文の途中で打ち切ったときは、空の答え（{}）にしない（手帳が空として読まれ、写しが消える）。
      if (controller && controller.signal.aborted) throw e;
      return {};
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!res.ok) {
    const err = new ApiError({
      status: res.status,
      code: payload?.error?.code || "",
      details: payload?.error?.details || {},
      retryAfter: Number(res.headers.get("Retry-After")) || 0
    });
    if (shouldEndSession({ status: res.status, signedIn: Boolean(app.account), path, keepOn401: options.keepOn401 })) {
      sessionLost(err);
    } else if (!options.keepOn401 && await switchedAway(err)) {
      // 別のタブでほかの人が入り、クッキーが替わっていた（WP-4b の F4）。入れ替わりに従う。`keepOn401` を付けた
      // 呼び出し（練習の結果の送信と手帳の読み込み）は、置き場に残すかどうかを自分で決めるので、ここでは従わない。
      // いくつもの読み出しが同時に失敗したときや、遅れた答えが従い終えた後に届いたときは、従い直さない。
      err.switched = true;
      if (app.account === startedAs) followSwitch();
    }
    throw err;
  }
  return payload;
}

/**
 * 設定（鍵盤の文字・音・マイク）を保存する。端末にいま保存されている写しを読み直して、その settings だけを
 * 書き換える。メモリの写しごと保存すると、開きっぱなしの古いタブが、別のタブの保存した新しいスタンプや
 * シールを古いもので上書きする。
 */
function saveLocal() {
  if (!app.account) return;
  const id = app.account.account_id;
  const stored = loadProgress(id);
  stored.settings = { ...stored.settings, ...app.progress.settings };
  saveProgress(id, stored);
}

function labelStyle() {
  return app.progress?.settings?.names === "abc" ? "abc" : "doremi";
}

function formatDay(value) {
  if (!value) return "";
  return new Date(value).toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" });
}

function pct(x) {
  return `${Math.round((x || 0) * 100)}`;
}

function secondsLabel(ms) {
  if (!ms) return "—";
  return `${(ms / 1000).toFixed(1)}`;
}

function setScreen(name) {
  app.replay?.stop();
  app.scoreObserver?.disconnect();
  app.scoreObserver = null;
  document.body.dataset.screen = name;
  const tb = $("topbar");
  tb.hidden = name === "welcome" || name === "practice";
  window.scrollTo({ top: 0 });
  view().focus({ preventScroll: true });
}

function engraveInto(container, items, options) {
  const score = engrave(items, options);
  container.replaceChildren(score.svg);
  return score;
}

/** 音符を並べた小さな譜表（全音符、拍子なし）。見直す音や図鑑に使う。 */
function noteChart(notes, { onTap, classify } = {}) {
  const wrap = h("div", { class: "note-chart" });
  if (!notes.length) return wrap;
  const score = engraveInto(wrap, notes.map((note) => ({ note, kind: "whole" })), { barline: "final", spacing: 3.6, space: 9 });
  score.notes.forEach((n) => {
    const cls = classify ? classify(n.note) : "";
    if (cls) n.g.classList.add(cls);
    if (onTap) {
      n.g.classList.add("tappable");
      n.g.setAttribute("tabindex", "0");
      n.g.setAttribute("role", "button");
      n.g.setAttribute("aria-label", noteLabel(n.note, labelStyle()));
      n.g.addEventListener("click", () => onTap(n.note, n.g));
      n.g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onTap(n.note, n.g); } });
    }
  });
  const names = h("div", { class: "note-chart-names" }, notes.map((note) => h("span", null, noteLabel(note, labelStyle()))));
  wrap.appendChild(names);
  return wrap;
}

function stampSlots(filled, total) {
  return h("div", { class: "stamp-slots", "aria-label": `スタンプ ${filled}/${total}` },
    Array.from({ length: total }, (_, i) => {
      const slot = h("span", { class: `stamp-slot${i < filled ? " filled" : ""}` });
      if (i < filled) slot.appendChild(hanamaru(40, { animate: false, petals: 6 }));
      return slot;
    }));
}

// ---------------------------------------------------------------------------
// アカウント
// ---------------------------------------------------------------------------
//
// ログインしているかどうかは、いつもサーバーに聞く（GET /api/v1/me）。端末に残した写しで決めない。
// 写しを信じると、localStorage を書き換えるだけで別の人の画面が開いてしまう（中身は 401 で読めないが、
// 名前や端末内の記録は別の人のものが出る）。端末内の記録（ui/store.js）のキーも /me の ID から取る。

/** 読み込みを始めたときの本人が、まだ入っているか。途中で切れた・入れ替わったら、古い画面を描かない。 */
function stillSignedIn(account) {
  return app.account !== null && app.account === account;
}

function setAccount(account) {
  app.account = account;
  app.progress = loadProgress(account.account_id);
  $("whoami").textContent = `${account.name}${account.role === "teacher" ? " 先生" : " さん"}`;
  renderNav();
}

function clearAccount() {
  stopMic();
  app.practice = null;
  app.account = null;
  app.progress = null;
  $("whoami").textContent = "";
  renderNav();
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
}

/** ログイン中にセッションが切れた。ようこそ画面へ戻して、理由を短く伝える。 */
function sessionLost(err, notice) {
  err.sessionLost = true;
  const who = app.account?.role === "student" ? "student" : "teacher";
  clearAccount();
  renderWelcome({ notice: notice || errorText(err, { who }), tab: who });
}

/**
 * 練習した生徒と、いまサーバーに入っている生徒が違った（送った結果が 409 で断られた・手帳の読み込みが別の生徒の
 * 手帳を返した）。同じタブの参加リンクか、別のタブでの参加で、クッキーが替わっている（WP-4b の F2）。練習した
 * 生徒の結果はその人の置き場に残っていて、その人がまた入ると届く。このタブは、サーバーにいま入っている人に
 * 従う: 聞き直して、その人の手帳を開き、入れ替わったことを短く伝える。入っていなければようこそ画面へ。
 */
async function accountChanged() {
  // 言葉は、このタブで見ていた人に通じるものにする（WP-4b の F4）。先生のタブなら先生向け、生徒のタブならひらがな。
  const viewer = app.account?.role === "teacher" ? "teacher" : "student";
  clearAccount();
  const restored = await restore();
  if (!restored.ok) {
    const quiet = restored.error instanceof ApiError && restored.error.status === 401;
    renderWelcome({ notice: quiet ? accountSwitchedNotice(false, { viewer }) : errorText(restored.error, { who: viewer }), tab: viewer });
    return;
  }
  await route();
  toast(accountSwitchedNotice(true, { viewer, now: app.account?.role === "teacher" ? "teacher" : "student" }));
}

/**
 * 入れ替わりに従う（WP-4b の F4）。いくつもの読み出しが同時に入れ替わりで失敗しても、従うのは 1 回だけ。
 * 待たない: `accountChanged` は最初に（同期的に）`clearAccount` するので、読み出しを待っていた画面は
 * `stillSignedIn(me)` で止まり、別の人の記録を前の人の名前の下に描かない。
 */
let followingSwitch = null;
function followSwitch() {
  if (!followingSwitch) followingSwitch = accountChanged().finally(() => { followingSwitch = null; });
  return followingSwitch;
}

/**
 * この失敗が入れ替わり（別のタブでほかの人が入り、クッキーが替わった）によるものか（WP-4b の F4）。409
 * `ACCOUNT_MISMATCH` はそれだけで入れ替わり。先生のタブの 403 は、本物の 403 と見分けるため `/me` を聞き直し、
 * 入っている人が替わっていれば入れ替わり。聞き直しはこの関数の中で直接 fetch する（`api()` を通すと、
 * その失敗でまたここへ来る）。聞き直している間に別の入れ替わりに従い始めていたら（このタブの人が替わった）、
 * 入れ替わりとして扱い（言葉を出さない）、従うのはそちらに任せる（`api()` の `startedAs`）。
 */
async function switchedAway(err) {
  const before = app.account;
  const check = switchCheck(err, before);
  if (check === "switched") return true;
  if (check !== "ask") return false;
  try {
    const res = await fetch("/api/v1/me", { credentials: "same-origin" });
    if (app.account !== before) return true;
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const { account } = await res.json();
    return !account || account.account_id !== before.account_id;
  } catch {
    return false;
  }
}

/** 読み込みの失敗を伝える。セッション切れはようこそ画面が、入れ替わりは `accountChanged` が伝えるので、ここでは何もしない。 */
function toastError(prefix, err, who) {
  if (err?.sessionLost || err?.switched || followingSwitch) return;
  toast(`${prefix}${errorText(err, { who: who || app.account?.role || "teacher" })}`, "bad");
}

async function restore() {
  try {
    const { account } = await api("/me");
    setAccount(account);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

async function signedIn(account) {
  setAccount(account);
  await route();
}

async function demoLogin(role) {
  const { account } = await api("/auth/demo-login", { method: "POST", body: { role } });
  await signedIn(account);
}

async function teacherLogin(email, password) {
  const { account } = await api("/auth/login", { method: "POST", body: { email, password } });
  await signedIn(account);
}

async function joinWithCode(code) {
  const { account } = await api("/auth/join", { method: "POST", body: { code } });
  await signedIn(account);
}

async function setupPassword(token, password) {
  const { account } = await api("/auth/setup", { method: "POST", body: { token, password } });
  await signedIn(account);
}

async function logout() {
  $("settings-sheet").close();
  // サーバーのセッションを消す。つながらなくても画面からは出る（クッキーは期限まで残る）。
  try {
    await api("/auth/logout", { method: "POST" });
  } catch {
    // ignore
  }
  clearAccount();
  renderWelcome();
}

// ---------------------------------------------------------------------------
// 手帳の同期（計画書 D5、WP-4b）
// ---------------------------------------------------------------------------
//
// 正本はサーバーの手帳。端末の写し（app.progress）はすぐ表示するためのもので、送れなかった結果は
// 置き場（ui/store.js）に入れて、写しには端末で数えておく。置き場は、手帳を開くたび（起動時・
// ログイン時を含む）と練習の終わりに、古い順に送り直す。写しをサーバーの手帳で置き換えるのは、
// 置き場が空になってから（置き場の結果は写しには数えてあってサーバーには無いので、先に置き換えると
// 子どもが見たスタンプが一度消える）。どれも syncExclusive の中で 1 本ずつ走る。

/**
 * 練習結果を送る。本文に練習した生徒（置き場の持ち主）の student_id を載せる（withOwner）。サーバーは、いま
 * 入っている生徒と違えば保存せずに 409 で断る（送っている間にクッキーが別の生徒に替わっても、A の練習が
 * B の分にならない。WP-4b の F2）。401 のときは置き場に残したまま止める（ようこそ画面へ戻すのは呼ぶ側）。
 * `deadline` があればその時刻まで、無ければ SEND_TIMEOUT_MS で打ち切る。
 */
function sendResult(ownerId, body, deadline = null) {
  return api("/training-results", {
    method: "POST", body: withOwner(body, ownerId), keepOn401: true,
    timeoutMs: deadline === null ? SEND_TIMEOUT_MS : timeLeft(deadline)
  });
}

/** その人の置き場を送り直すための道具。送るのも外すのも、渡された持ち主の置き場だけ。 */
function unsentQueue(ownerId, deadline = null) {
  return {
    list: () => unsentResults(ownerId),
    remove: (entry) => removeUnsentResult(ownerId, entry),
    send: (body) => sendResult(ownerId, body, deadline)
  };
}

// 手帳を開くとき、送り直しと手帳の読み込みを始めるのに要る残りの時間。これより少なければ始めない（O6）。
const SYNC_MIN_MS = 1000;

/**
 * 置き場を送り直してから、サーバーの手帳で写しを置き換える。生徒本人のときだけ。送り直しが途中で
 * 止まった（つながらない、など）・置き場に結果が残っているときは、写しをそのまま使う。
 * 返り値の `lostSession` は、送り直しで 401 が返ったか（ようこそ画面へ戻すのは呼ぶ側）。
 * `deadline`（`Date.now()` の値）があれば、手帳の読み込みはその時刻までで打ち切る。
 * 返り値の `busy` は、別のタブの順番を待つうちに締め切りが近づき、送り直しも読み込みもしなかったか（O6）。
 */
async function syncNotebook(account, deadline = Date.now() + SEND_TIMEOUT_MS) {
  if (!shouldSendResult(account)) return { ok: false };
  const ownerId = unsentOwnerId(account);
  try {
    const synced = await syncExclusive(async () => {
      // 別のタブの送り直しの順番を待つうちに締め切りが近づいたら、送り直しも読み込みもしない（WP-4b の O6）。
      // 残り数ミリ秒で打ち切って「つながりませんでした」と出すと、実際と合わない。
      if (deadline - Date.now() < SYNC_MIN_MS) return { ok: false, busy: true };
      const flushed = await flushUnsent(unsentQueue(ownerId, deadline));
      if (!flushed.ok) {
        return {
          ok: false, lostSession: flushed.error instanceof ApiError && flushed.error.status === 401,
          switched: isAccountMismatch(flushed.error), error: flushed.error
        };
      }
      const answer = await api("/notebook", { keepOn401: true, timeoutMs: timeLeft(deadline) });
      // 答えの手帳が持ち主のものでなければ（別のタブの参加でクッキーが替わった）、写しを置き換えない。
      if (!answer || answer.student_id !== ownerId) return { ok: false, switched: true };
      const { notebook } = answer;
      if (unsentResults(ownerId).length > 0 || !notebook || typeof notebook !== "object") return { ok: false };
      // 端末にいま保存されている写しを読み直して、手帳の欄だけを置き換える（設定は残す）。メモリの写しを
      // 保存すると、古いタブの設定や記録で、別のタブが保存したものを上書きする。
      const copy = loadProgress(ownerId);
      replaceCopy(copy, notebook);
      saveProgress(ownerId, copy);
      return { ok: true, copy };
    }, { deadline });
    // 読み込みの間に切れた・入れ替わったら、別の人の写しを画面に入れない。
    if (synced.copy && stillSignedIn(account)) app.progress = synced.copy;
    return synced;
  } catch (error) {
    // 生徒の手帳の読み込み（GET /notebook）が 403 になるのは、このタブのクッキーが先生のものに替わったときだけ
    // （同じブラウザで先生が入った。生徒のセッションにはこの答えは返らない）。WP-4b の F3。F2 の 409 と同じく
    // 入れ替わりとして扱い、写しを置き換えず、宿題と記録も読まない（先生のデータをこの生徒の名前で出さない）。
    // 409 は、タブの本人とクッキーの本人が違う（WP-4b の F5。どのタブでも入れ替わり）。順番が来ないまま締め切りを
    // 過ぎた（TimeoutError）ときは、待ち切ったのであって、つながらないのではない（O6）。
    return {
      ok: false, lostSession: error instanceof ApiError && error.status === 401,
      switched: error instanceof ApiError && (error.status === 403 || isAccountMismatch(error)),
      busy: error?.name === "TimeoutError", error
    };
  }
}

// ---------------------------------------------------------------------------
// 参加リンク（#j=<コード>）と設定用リンク（#setup=<トークン>）
// ---------------------------------------------------------------------------
//
// コードとトークンは、読んだらすぐ（通信やエラーの起こりうる処理より前に）アドレスから消す。
// replaceState なので履歴にも残らず、「戻る」でも出てこない。読んだ値はこの変数と、送る本文にだけ置く。
// 下の linkAtLoad はモジュールの読み込み中（boot() より前）に走る。boot() の中へ動かすと、
// /me の通信やエラー報告が、コードの残ったアドレスのまま走る（tests/app-guards.test.js）。

function takeLinkFromAddress() {
  const taken = takeLinkFromLocation(window.location);
  if (!taken) return null;
  history.replaceState(history.state, "", taken.cleanUrl);
  return taken.link;
}

const linkAtLoad = takeLinkFromAddress();

async function openLink(link) {
  if (!link) return renderWelcome();
  // 練習の途中で貼られたら、その練習はやめる（記録は保存されない。「やめる」と同じ）。
  if (app.practice) {
    app.practice = null;
    stopMic();
  }
  if (link.kind === "setup") return renderSetup(link.value);
  // 先生が自分の生徒のリンクを開いた（試しに開いた）ときは、黙って生徒に入れ替えない。
  if (app.account?.role === "teacher") return renderJoinChoice(link.value);
  try {
    await joinWithCode(link.value);
  } catch (err) {
    clearAccount();
    renderWelcome({ notice: errorText(err, { who: "student" }), tab: "student" });
  }
}

function renderNav() {
  const nav = $("topnav");
  if (!app.account) return nav.replaceChildren();
  const items = app.account.role === "teacher"
    ? [["teacher", "先生のノート"]]
    : [["home", "手帳"], ["map", "読譜の道"], ["book", "音の図鑑"]];
  nav.replaceChildren(...items.map(([id, label]) =>
    h("button", { type: "button", class: "navlink", "data-target": id, onClick: () => goNav(id) }, label)));
}

function goNav(id) {
  if (id === "teacher") return renderTeacher();
  renderHome().then(() => {
    const target = document.querySelector(`[data-section="${id}"]`);
    if (target && id !== "home") target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  });
}

async function route() {
  if (!app.account) return renderWelcome();
  if (app.account.role === "teacher") return renderTeacher();
  return renderHome();
}

// ---------------------------------------------------------------------------
// ようこそ
// ---------------------------------------------------------------------------

function welcomeStage() {
  const stage = h("div", { class: "welcome-score paper" });
  const melody = ["E4", "G4", "C5", "B4", "A4", "F4", "D4", "C4"];
  const score = engraveInto(stage, melody.map((note) => ({ note, kind: "quarter" })), { time: "4/4", barline: "final", spacing: 3.9 });
  score.notes.forEach((n, i) => {
    n.g.classList.add("ink-in");
    n.g.style.animationDelay = `${0.35 + i * 0.22}s`;
  });
  const mark = hanamaru(140, { petals: 7 });
  mark.classList.add("welcome-hanamaru");
  stage.appendChild(mark);
  return stage;
}

/** サーバーの features（デモの入口を出すかどうか）。分からなければ出さない。 */
async function loadFeatures() {
  if (app.features) return app.features;
  try {
    const health = await api("/health");
    app.features = health.features || {};
  } catch {
    return {};
  }
  return app.features;
}

/**
 * 音あてビート（/rhythm.html）への入口。βの間は生徒に見せない（2026-12-23 のユーザーの決定）ので、サーバーの
 * features.rhythm_arcade が true のときだけ出す。分からないときは出さない（サーバーもフラグが false なら 404 を返す）。
 */
function arcadeDoor(caption) {
  const door = h("a", { class: "arcade-door", href: "./rhythm.html", hidden: true }, "♪ 音あてビートで遊ぶ", h("span", null, caption));
  loadFeatures().then((f) => { door.hidden = !f.rhythm_arcade; });
  return door;
}

/**
 * 送信中はボタンを止め、失敗したら欄の下に言葉で出す。成功したら画面ごと切り替わるので何もしない。
 * `who` は失敗の言葉づかい（生徒はひらがな多め）。
 */
function bindForm(form, who, submit) {
  const error = form.querySelector(".form-error");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = form.querySelector("button[type=submit]");
    error.textContent = "";
    button.disabled = true;
    try {
      await submit(new FormData(form));
    } catch (err) {
      error.textContent = typeof err === "string" ? err : errorText(err, { who });
    } finally {
      button.disabled = false;
    }
  });
}

function entryCard(tab) {
  const joinForm = h("form", { class: "entry-form", "aria-label": "あいことばで はじめる" },
    h("label", { class: "field" }, h("span", null, "あいことば"),
      h("input", {
        name: "code", required: true, autocomplete: "off", autocapitalize: "characters", spellcheck: "false",
        maxlength: 24, placeholder: "れい：ABCDE-FGHJK", class: "code-input"
      })),
    h("p", { class: "form-error", role: "alert" }),
    h("button", { class: "btn primary big", type: "submit" }, "はじめる"),
    h("p", { class: "fineprint" }, "先生から もらった リンクを ひらくと、そのまま はいれます。"));
  bindForm(joinForm, "student", (fd) => {
    const code = String(fd.get("code") || "").trim();
    if (!code) return Promise.reject("あいことばを いれてね。");
    return joinWithCode(code);
  });

  const loginForm = h("form", { class: "entry-form", "aria-label": "先生のログイン" },
    h("label", { class: "field" }, h("span", null, "メールアドレス"),
      h("input", { name: "email", type: "email", required: true, autocomplete: "username", inputmode: "email" })),
    h("label", { class: "field" }, h("span", null, "パスワード"),
      h("input", { name: "password", type: "password", required: true, autocomplete: "current-password" })),
    h("p", { class: "form-error", role: "alert" }),
    h("button", { class: "btn primary big", type: "submit" }, "ログイン"),
    h("p", { class: "fineprint" }, "はじめての方は、運営からお送りした設定用のリンクでパスワードを決めてください。パスワードを忘れたときも、運営に新しいリンクをお願いしてください。"));
  bindForm(loginForm, "teacher", (fd) => teacherLogin(String(fd.get("email") || "").trim(), String(fd.get("password") || "")));

  const panels = { student: joinForm, teacher: loginForm };
  const tabs = h("div", { class: "entry-tabs", role: "tablist", "aria-label": "入り方" });
  const select = (name, focus) => {
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
    for (const b of tabs.children) b.setAttribute("aria-selected", String(b.dataset.tab === name));
    if (focus) panels[name].querySelector("input")?.focus();
  };
  tabs.append(
    h("button", { type: "button", role: "tab", "data-tab": "student", onClick: () => select("student", true) }, "生徒の方"),
    h("button", { type: "button", role: "tab", "data-tab": "teacher", onClick: () => select("teacher", true) }, "先生の方"));
  select(tab === "teacher" ? "teacher" : "student", false);

  const demo = h("div", { class: "entry-demo", hidden: true },
    h("span", null, "体験用のアカウントで入る"),
    h("button", { class: "btn ghost small", type: "button", onClick: () => demoLogin("student").catch((e) => toast(errorText(e, { context: "demo" }), "bad")) }, "生徒"),
    h("button", { class: "btn ghost small", type: "button", onClick: () => demoLogin("teacher").catch((e) => toast(errorText(e, { context: "demo" }), "bad")) }, "先生"));
  loadFeatures().then((f) => { demo.hidden = !f.demo_login; });

  // 規約とプライバシーポリシー（WP-5）。同じタブで開く（新しいタブで開くと、参加の途中の画面が二つに分かれる）。
  const legal = h("p", { class: "fineprint legal-links" },
    h("a", { href: "./terms.html" }, "利用規約"), "　",
    h("a", { href: "./privacy.html" }, "プライバシーポリシー"), "　",
    h("a", { href: "./contact.html" }, "お問い合わせ"));

  return h("div", { class: "entry paper" }, tabs, joinForm, loginForm, demo, legal);
}

function renderWelcome({ notice = "", tab = "student" } = {}) {
  setScreen("welcome");
  const hero = h("section", { class: "welcome" },
    h("div", { class: "welcome-copy" },
      h("p", { class: "eyebrow" }, "ピアノ教室の読譜を、毎日五分の手帳に"),
      h("h1", { class: "welcome-title" }, "楽譜が、", h("br"), "読める。"),
      h("p", { class: "welcome-lead" },
        "紙の楽譜と同じ約束で彫った譜面を、左から右へ読んで、あなたのピアノで答えます。",
        "正解には先生の赤ペンの丸。よく読めた日には、はなまる。"),
      notice ? h("p", { class: "notice", role: "alert" }, notice) : null,
      entryCard(tab),
      arcadeDoor("ログイン不要　↗")),
    h("div", { class: "welcome-visual" }, welcomeStage()));

  const features = h("section", { class: "welcome-features" },
    feature("\u{1D11E}", "紙と同じ譜面", "符頭の傾き、符幹の長さ、加線の幅まで、印刷された楽譜の約束どおりに描きます。音符を記号として軽く扱いません。"),
    feature("♪", "本物のピアノで答える", "マイクがあなたのピアノの音を聴き分けます。画面の鍵盤やパソコンのキーでも答えられます。"),
    feature("\u{1D110}", "先生と手帳でつながる", "先生が出した宿題に、スタンプが一つずつ押されていきます。苦手な音も先生に届きます。"));

  view().replaceChildren(hero, features);
}

/**
 * 設定用リンク（#setup=）から来た先生が、パスワードを決める。トークンはこの画面の中にだけ置く。
 * 開いたらすぐ、リンクを使い切らずに確かめて（POST /auth/setup/check）、先生のメールアドレスを読み取り専用の
 * username の欄に入れる（WP-6）。パスワード管理ソフトが、保存するパスワードをこのメールアドレスと結び付けられる
 * ように。使い終わった・期限切れのリンクは、パスワードを打つ前に伝える。つながらないときは欄を空のまま、
 * パスワードは決められるようにしておく（確かめは決めるときにもう一度サーバーがする）。
 */
function renderSetup(token) {
  setScreen("welcome");
  const emailInput = h("input", {
    name: "username", type: "email", autocomplete: "username", readonly: true, tabindex: "-1",
    class: "readonly-field", placeholder: "確かめています…"
  });
  const form = h("form", { class: "entry-form", "aria-label": "パスワードを決める" },
    h("label", { class: "field" }, h("span", null, "メールアドレス（ログインに使います）"), emailInput),
    h("label", { class: "field" }, h("span", null, "パスワード"),
      h("input", { name: "password", type: "password", required: true, autocomplete: "new-password" })),
    h("label", { class: "field" }, h("span", null, "もう一度"),
      h("input", { name: "confirm", type: "password", required: true, autocomplete: "new-password" })),
    h("p", { class: "fineprint" }, "10 文字以上。文字の種類の決まりはありません。覚えやすい長めの言葉がおすすめです。"),
    h("p", { class: "form-error", role: "alert" }),
    h("button", { class: "btn primary big", type: "submit" }, "決めて、ノートを開く"));
  bindForm(form, "teacher", (fd) => {
    const password = String(fd.get("password") || "");
    if ([...password].length < 10) return Promise.reject("パスワードは 10 文字以上にしてください。");
    if (password !== String(fd.get("confirm") || "")) return Promise.reject("2 つの欄のパスワードが同じではありません。");
    return setupPassword(token, password);
  });

  view().replaceChildren(h("section", { class: "welcome" },
    h("div", { class: "welcome-copy" },
      h("p", { class: "eyebrow" }, "先生のノートの準備"),
      h("h1", { class: "welcome-title small" }, "パスワードを", h("br"), "決めましょう。"),
      h("p", { class: "welcome-lead" },
        "Onkan へようこそ。先生のノートに入るためのパスワードを決めてください。",
        "次からは、メールアドレスとこのパスワードでログインします。"),
      h("div", { class: "entry paper" }, form),
      h("button", { class: "btn ghost", type: "button", onClick: () => (app.account ? route() : renderWelcome({ tab: "teacher" })) }, app.account ? "もどる" : "ようこそ画面へ")),
    h("div", { class: "welcome-visual" }, welcomeStage())));

  api("/auth/setup/check", { method: "POST", body: { token } }).then(
    ({ email }) => {
      if (!form.isConnected) return;
      emailInput.value = email;
      emailInput.placeholder = "";
    },
    (err) => {
      if (!form.isConnected) return;
      emailInput.placeholder = "";
      if (err instanceof ApiError && err.code === "INVALID_SETUP_TOKEN") {
        // 使えないリンク。パスワードを打たせてから断らない。
        form.querySelector(".form-error").textContent = errorText(err, { who: "teacher" });
        for (const input of form.querySelectorAll("input")) input.disabled = true;
        form.querySelector("button[type=submit]").hidden = true;
      }
    });
}

/** 先生として入ったまま、生徒の参加リンクを開いたとき。黙って生徒に入れ替えない。 */
function renderJoinChoice(code) {
  setScreen("welcome");
  const error = h("p", { class: "form-error", role: "alert" });
  view().replaceChildren(h("section", { class: "welcome" },
    h("div", { class: "welcome-copy" },
      h("p", { class: "eyebrow" }, "生徒の参加リンク"),
      h("h1", { class: "welcome-title small" }, "生徒として", h("br"), "入りますか？"),
      h("p", { class: "welcome-lead" },
        `いま ${app.account.name} 先生としてログインしています。このリンクは、生徒が自分の手帳に入るためのものです。`,
        "生徒として入ると、この端末の先生のノートからはログアウトします。"),
      h("div", { class: "welcome-actions" },
        h("button", { class: "btn primary", type: "button", onClick: async (e) => {
          const button = e.currentTarget;
          button.disabled = true;
          try {
            await joinWithCode(code);
          } catch (err) {
            error.textContent = errorText(err, { who: "teacher" });
            button.disabled = false;
          }
        } }, "生徒として入る"),
        h("button", { class: "btn ghost", type: "button", onClick: () => route() }, "先生のノートにもどる")),
      error),
    h("div", { class: "welcome-visual" }, welcomeStage())));
}

function feature(glyph, title, text) {
  return h("article", { class: "feature" },
    h("span", { class: "feature-glyph", "aria-hidden": "true" }, glyph),
    h("h2", null, title),
    h("p", null, text));
}

// ---------------------------------------------------------------------------
// 生徒の手帳
// ---------------------------------------------------------------------------

async function renderHome() {
  setScreen("home");
  const skeleton = h("div", { class: "loading-note" }, "手帳を開いています…");
  view().replaceChildren(skeleton);
  const me = app.account;
  let assignments = [];
  let results = [];
  // 置き場を送り直してから、サーバーの手帳で写しを置き換える。届かなくても写しで手帳を開く。
  // 練習の記録は送り直しの後に読む（送り直した結果も記録に並ぶように）。
  // 止まった接続でも手帳がおよそ 10 秒で出るよう、ここからの読み込み全部を 1 つの締め切りで区切る。
  const deadline = Date.now() + SEND_TIMEOUT_MS;
  const sync = await syncNotebook(me, deadline);
  if (!stillSignedIn(me)) return;
  if (sync.lostSession) {
    sessionLost(sync.error);
    return;
  }
  if (sync.switched) {
    await accountChanged();
    return;
  }
  if (sync.busy) {
    // 別のタブの順番を待ち切った。写しで手帳を描き、宿題と記録は読みに行かない（残りの時間がほとんど無い）。
    toast(NOTEBOOK_BUSY_TEXT, "bad");
  } else {
    try {
      // 読み込みが止まっても、端末の写しで手帳を描けるよう時間を区切る。
      [{ assignments }, { results }] = await Promise.all([
        api("/assignments", { timeoutMs: timeLeft(deadline) }),
        api("/training-results", { timeoutMs: timeLeft(deadline) })
      ]);
    } catch (e) {
      toastError("記録を読み込めませんでした。", e);
    }
  }
  if (!stillSignedIn(me)) return;
  // 手帳を読んだ後に別のタブで先生や別の生徒が入ると、宿題と記録はその人のものが返る（WP-4b の F3）。
  // その人のデータをこの生徒の名前で出さず、入れ替わりに従う。
  if (me.role === "student" && [...(assignments || []), ...(results || [])].some((x) => x && x.student_id !== me.account_id)) {
    await accountChanged();
    return;
  }
  const p = app.progress;
  const step = currentStep(p);
  const st = stepStatus(p, step);
  const streak = streakDays(p);

  // ---- 今日のレッスン ----
  const preview = h("div", { class: "lesson-preview paper" });
  engraveInto(preview, step.notes.filter((n, i, a) => a.length <= 10 || !n.includes("#") || i % 2 === 0).slice(0, 10)
    .map((note) => ({ note, kind: "whole" })), { barline: "final", spacing: 3.2, space: 13 });

  const today = h("section", { class: "today card-lift", "data-section": "home" },
    h("div", { class: "today-head" },
      h("p", { class: "eyebrow" }, `${formatDay(new Date())}　今日のレッスン`),
      h("div", { class: "streak", title: "続けて練習した日数" },
        h("span", { class: "streak-num" }, String(streak)),
        h("span", { class: "streak-unit" }, "日れんぞく"),
        weekDots(p))),
    h("div", { class: "today-body" },
      h("div", { class: "today-copy" },
        h("span", { class: "step-no" }, `ステップ ${step.no}`),
        h("h1", { class: "today-title" }, step.title),
        h("p", { class: "today-lead" }, step.lead),
        h("div", { class: "today-stamps" }, stampSlots(Math.min(st.stamps || 0, STAMPS_TO_CLEAR), STAMPS_TO_CLEAR),
          h("span", { class: "stamps-caption" }, `正解率 ${Math.round(STAMP_ACCURACY * 100)}% 以上でスタンプ。${STAMPS_TO_CLEAR} つで次のステップへ`)),
        h("div", { class: "today-actions" },
          h("button", { class: "btn primary big", type: "button", onClick: () => startPractice(configForStep(step)) }, "画面の鍵盤で"),
          h("button", { class: "btn secondary big", type: "button", onClick: () => {
            startPractice(configForStep(step));
            openMic();
          } }, icon("mic"), "ピアノで"),
          weakCount(p) >= 2 ? h("button", { class: "btn ghost", type: "button", onClick: () => startPractice(configForWeak()) }, "苦手な音だけ") : null)),
      preview),
    h("p", { class: "today-tip" }, h("span", { class: "tip-mark" }, "先生のひとこと"), step.tip),
    arcadeDoor("自由にプレイ　↗"));

  // ---- 宿題 ----
  const hw = h("section", { class: "homework", "data-section": "homework" },
    sectionHead("先生からの宿題", assignments.length ? `${assignments.length} つ` : ""),
    assignments.length
      ? h("div", { class: "hw-grid" }, assignments.map((a) => homeworkCard(a, results)))
      : h("p", { class: "empty" }, "いまは宿題がありません。ステップのレッスンを進めましょう。"));

  // ---- 読譜の道 ----
  const map = h("section", { class: "path", "data-section": "map" },
    sectionHead("読譜の道", `${STEPS.filter((s) => stepStatus(p, s).cleared).length} / ${STEPS.length} ステップ`),
    h("ol", { class: "path-list" }, STEPS.map((s) => pathItem(s))));

  // ---- 曲で読む ----
  const songs = h("section", { class: "songs", "data-section": "songs" },
    sectionHead("曲で読む", `${SONGS.filter((s) => songRecord(s.id).best >= 0.9).length} / ${SONGS.length} 曲はなまる`),
    h("p", { class: "songs-lead" }, "誰もが知っている曲の旋律を、楽譜のとおりに読みます。音符の長さもよく見て。曲はみな、作曲者の没後 70 年を過ぎたものと、昔から歌い継がれてきた民謡です。"),
    h("div", { class: "song-grid" }, SONGS.map((s) => songCard(s))));

  // ---- 音の図鑑 ----
  const book = h("section", { class: "notebook", "data-section": "book" },
    sectionHead("音の図鑑", "音符をさわると音が鳴ります"),
    masteryChart(p),
    h("div", { class: "legend" },
      h("span", { class: "lg unseen" }, "まだ"), h("span", { class: "lg learning" }, "練習中"), h("span", { class: "lg known" }, "読める"), h("span", { class: "lg fluent" }, "すらすら")));

  // ---- シール帳 ----
  // シールは種類ごとの枚数で持つ（サーバーの手帳と同じ形）。
  const owned = ownedStickers(p);
  const book2 = h("section", { class: "stickers-book", "data-section": "stickers" },
    sectionHead("シール帳", `${owned.length} / ${STICKERS.length} しゅるい`),
    h("div", { class: "sticker-grid" }, STICKERS.map((s) => {
      const count = Number(p.stickers[s.id]) || 0;
      return h("div", { class: "sticker-cell" }, sticker(s, { size: 64, earned: count > 0 }),
        count ? h("span", { class: "sticker-name" }, s.name) : null, count > 1 ? h("span", { class: "sticker-count" }, `×${count}`) : null);
    })));

  // ---- 記録 ----
  const log = h("section", { class: "log", "data-section": "log" },
    sectionHead("練習の記録", results.length ? `${results.length} 回` : ""),
    results.length ? historyList(results.slice(0, 8)) : h("p", { class: "empty" }, "最初のレッスンが終わると、ここに記録されます。"));

  view().replaceChildren(h("div", { class: "home" }, today, hw, map, songs, h("div", { class: "home-pair" }, book, book2), log));
}

function sectionHead(title, meta) {
  return h("header", { class: "section-head" }, h("h2", null, title), meta ? h("span", { class: "section-meta" }, meta) : null);
}

function weekDots(p) {
  const days = [];
  const d = new Date();
  for (let i = 6; i >= 0; i -= 1) {
    const x = new Date(d);
    x.setDate(d.getDate() - i);
    days.push(x);
  }
  const names = ["日", "月", "火", "水", "木", "金", "土"];
  return h("div", { class: "week" }, days.map((x) => h("span", {
    class: `day${p.days[todayKey(x)] ? " done" : ""}${todayKey(x) === todayKey() ? " is-today" : ""}`,
    title: x.toLocaleDateString("ja-JP")
  }, names[x.getDay()])));
}

function weakNotes(p, limit = 6) {
  return Object.entries(p.note_stats)
    .filter(([, s]) => s.n >= 2 && s.ok / s.n < 0.8)
    .sort((a, b) => a[1].ok / a[1].n - b[1].ok / b[1].n)
    .slice(0, limit)
    .map(([note]) => note);
}

function weakCount(p) {
  return weakNotes(p).length;
}

function homeworkCard(a, results) {
  const done = results.filter((r) => r.assignment_id === a.assignment_id).length;
  const target = Math.max(1, Number(a.target_sessions || 1));
  const cfg = configForAssignment(a);
  const chart = h("div", { class: "hw-range" });
  const ends = cfg.notes.length > 1 ? [cfg.notes[0], cfg.notes[cfg.notes.length - 1]] : cfg.notes;
  engraveInto(chart, ends.map((note) => ({ note, kind: "whole" })), { barline: "none", spacing: 3, space: 6 });
  return h("article", { class: `hw-card${done >= target ? " complete" : ""}` },
    h("div", { class: "hw-top" },
      h("span", { class: "hw-badge" }, cfg.mode === "measure" ? "小節で読む" : "一音ずつ"),
      done >= target ? h("span", { class: "hw-done" }, "できました") : null),
    h("h3", null, a.title),
    h("div", { class: "hw-mid" }, chart, h("p", { class: "hw-range-text" }, `${noteLabel(ends[0], labelStyle())} 〜 ${noteLabel(ends[ends.length - 1], labelStyle())}`)),
    stampSlots(Math.min(done, target), target),
    h("button", { class: "btn secondary", type: "button", onClick: () => startPractice(cfg) }, done >= target ? "もう一度" : "この宿題をする"));
}

function songRecord(id) {
  const songs = app.progress.songs || {};
  return songs[id] || { best: 0, plays: 0 };
}

function songCard(s) {
  const rec = songRecord(s.id);
  const preview = h("div", { class: "song-preview" });
  const bars = songPages(s, 1)[0];
  preview.appendChild(engraveBars(bars, { time: s.time, key: s.key, final: false, space: 6 }).svg);
  const grade = rec.plays ? (rec.best >= 0.9 ? "はなまる" : rec.best >= 0.75 ? "よくできました" : "がんばりました") : null;
  return h("button", { type: "button", class: `song-card${rec.best >= 0.9 ? " done" : ""}`, onClick: () => startPractice(configForSong(s)) },
    h("span", { class: "song-level", "aria-label": `むずかしさ ${s.level}` }, Array.from({ length: 5 }, (_, i) => h("span", { class: i < s.level ? "on" : "" }))),
    h("strong", { class: "song-title" }, s.title),
    h("span", { class: "song-origin" }, s.origin),
    preview,
    h("span", { class: "song-foot" },
      h("span", null, `${songNotesCount(s)} 音`),
      grade ? h("span", { class: `song-grade g-${rec.best >= 0.9 ? "a" : rec.best >= 0.75 ? "b" : "c"}` }, grade) : h("span", { class: "song-new" }, "まだ")));
}

function songNotesCount(s) {
  return parseScore(s.score).flat().filter((i) => !i.rest).length;
}

function pathItem(s) {
  const st = stepStatus(app.progress, s);
  const cls = st.cleared ? "cleared" : st.unlocked ? "open" : "locked";
  return h("li", { class: `path-item ${cls}` },
    h("button", {
      type: "button", class: "path-node", disabled: !st.unlocked,
      onClick: () => startPractice(configForStep(s)),
      "aria-label": `ステップ${s.no} ${s.title}${st.cleared ? "（クリア）" : st.unlocked ? "" : "（まだ）"}`
    },
      h("span", { class: "path-no" }, st.cleared ? "✓" : String(s.no)),
      h("span", { class: "path-text" }, h("strong", null, s.title), h("small", null, s.lead)),
      h("span", { class: "path-mode" }, s.mode === "measure" ? "小節" : "一音"),
      st.unlocked ? h("span", { class: "path-stamps" }, `${Math.min(st.stamps || 0, STAMPS_TO_CLEAR)}/${STAMPS_TO_CLEAR}`) : h("span", { class: "path-lock", "aria-hidden": "true" }, "\u{1F512}")));
}

function mastery(p, note) {
  const s = p.note_stats[note];
  if (!s || s.n === 0) return "unseen";
  const acc = s.ok / s.n;
  const avg = s.ok ? s.ms / s.ok : 9999;
  if (s.n >= 4 && acc >= 0.95 && avg < 1500) return "fluent";
  if (acc >= 0.85) return "known";
  return "learning";
}

function masteryChart(p) {
  return noteChart(ALL_NOTES, {
    classify: (note) => `m-${mastery(p, note)}`,
    onTap: (note, g) => {
      audioContext();
      preloadSamples().then(() => playNote(note));
      g.classList.remove("pulse");
      void g.getBBox();
      g.classList.add("pulse");
    }
  });
}

function historyList(results) {
  return h("ul", { class: "history" }, results.map((r) => {
    const acc = Number(r.accuracy || 0);
    const grade = acc >= 0.9 ? "はなまる" : acc >= 0.75 ? "よくできました" : "がんばりました";
    return h("li", { class: "history-row" },
      h("span", { class: "history-date" }, formatDay(r.created_at)),
      h("span", { class: `history-grade g-${acc >= 0.9 ? "a" : acc >= 0.75 ? "b" : "c"}` }, grade),
      h("span", { class: "history-num" }, `${pct(acc)}%`),
      h("span", { class: "history-sub" }, `${r.correct_count}/${r.total_questions}問`),
      h("span", { class: "history-sub" }, `1音 ${secondsLabel(r.average_reaction_ms)} 秒`));
  }));
}

// ---------------------------------------------------------------------------
// 出題の設定
// ---------------------------------------------------------------------------

function configForStep(step) {
  return { kind: "step", stepId: step.id, title: `ステップ ${step.no}　${step.title}`, notes: step.notes, mode: step.mode, motion: step.motion, sharpBias: step.sharpBias };
}

function configForAssignment(a) {
  const mode = String(a.mode || "single");
  const sharps = mode.endsWith("_sharps");
  return {
    kind: "assignment",
    assignmentId: a.assignment_id,
    title: a.title,
    notes: notesForRange(a.note_range, sharps),
    mode: mode.startsWith("measure") ? "measure" : "single",
    motion: mode.startsWith("measure") ? "mixed" : undefined,
    sharpBias: sharps ? 0.2 : 0
  };
}

function configForSong(song) {
  return { kind: "song", songId: song.id, title: song.title, mode: "song" };
}

function configForWeak(notes) {
  const list = notes && notes.length ? notes : weakNotes(app.progress);
  return { kind: "weak", title: "苦手な音だけ", notes: list.length ? list : NATURALS, mode: "single", count: Math.max(8, list.length * 3) };
}

// ---------------------------------------------------------------------------
// 練習
// ---------------------------------------------------------------------------

function startPractice(config) {
  audioContext();
  preloadSamples();
  app.lastConfig = config;
  const song = config.kind === "song" ? songById(config.songId) : null;
  // 曲は楽譜のとおりの小節を順に読む。狭い画面では 1 ページ 1 小節、広ければ 2 小節。
  const songBars = song ? songPages(song, window.matchMedia("(max-width: 640px)").matches ? 1 : 2) : null;
  const pages = song
    ? songBars.map((bars) => bars.flat().filter((i) => !i.rest).map((i) => i.note))
    : buildSession(config, app.progress.note_stats);
  const measure = config.mode === "measure" || Boolean(song);
  const total = pages.reduce((a, pg) => a + pg.length, 0);
  app.practice = {
    // 練習した本人。結果はこの人のものとして送る・置く（終わるまでに入れ替わったら、送らずにこの人の置き場へ）。
    account: app.account,
    config, pages, measure, total, song, songBars,
    page: 0, index: 0, answered: 0, correct: 0,
    attempts: 0, combo: 0, bestCombo: 0,
    misses: [], comparisons: [], reactions: [], startedAt: 0, lockUntil: 0, score: null, done: false, paused: false, advancing: false,
    // この練習 1 回ぶんの記録。終わりに結果の本文（note_stats・input_counts・mic_stats・duration_ms）になる。
    noteStats: {}, inputs: emptyInputCounts(), mic: emptyMicStats(), micUsed: app.mic.on, beganAt: performance.now()
  };
  setScreen("practice");
  renderPracticeShell();
  showPage(true);
}

function icon(name) {
  const path = {
    mic: "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 0 0 14 0v-1M12 18v4M9 22h6",
    sound: "M3 9h4l5-4v14l-5-4H3ZM16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12",
    left: "m14 6-6 6 6 6",
    right: "m10 6 6 6-6 6"
  };
  return svgEl("svg", { viewBox: "0 0 24 24", width: 20, height: 20, "aria-hidden": "true", fill: "none",
    stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" },
  [svgEl("path", { d: path[name] })]);
}

function renderPracticeShell() {
  const pr = app.practice;
  const dots = h("div", { class: "page-dots", "aria-hidden": "true" }, pr.pages.map(() => h("span", { class: "pd" })));
  const micChip = h("button", { type: "button", class: "mic-chip", id: "mic-chip", "aria-haspopup": "dialog", onClick: openMic },
    icon("mic"), h("span", { class: "mic-chip-text" }));
  const top = h("header", { class: "practice-top" },
    h("button", { type: "button", class: "icon-btn close", id: "quit-x", "aria-label": "やめる", onClick: quitPractice }, "×"),
    h("div", { class: "practice-title" }, h("span", null, pr.config.title), dots),
    micChip);
  const combo = h("div", { class: "combo", id: "combo", "aria-live": "polite" });
  const sheet = h("div", { class: "sheet-stage" },
    h("div", { class: "paper score-paper", id: "score-paper" }, h("div", { class: "score-host", id: "score-host" })),
    combo);
  const feedback = h("p", { class: "practice-feedback", id: "feedback", "aria-live": "polite" }, "");
  const kb = h("div", { class: "keyboard-dock", id: "keyboard-dock" });
  const counter = h("div", { class: "practice-counter", id: "counter", role: "progressbar", "aria-label": "読んだ音", "aria-valuemax": pr.total });
  view().replaceChildren(h("div", { class: "practice" }, top, h("div", { class: "practice-main" }, counter, sheet, feedback), kb));
  updateMicChip();
  // スマホでは resize 時点でまだ 100dvh が古いことがある。実際の中央の段と
  // ヒントの折り返しを観測する。伸び縮みする譜面そのものは観測しない。
  if (typeof ResizeObserver !== "undefined") {
    app.scoreObserver = new ResizeObserver(fitPracticeScore);
    app.scoreObserver.observe(document.querySelector(".practice-main"));
    app.scoreObserver.observe(feedback);
  }
  app.keyboard = createKeyboard(kb, {
    onPress: pressedKey,
    labelStyle: (note) => {
      const s = app.progress.settings.keyLabels;
      if (s === "none" || !s) return null;
      return noteLabel(note, s === "abc" ? "abc" : "doremi").replace("高い", "");
    }
  });
  updateCounter();
}

/**
 * 鍵盤が押された。画面の鍵盤（タッチ・クリック）とパソコンのキー（pressComputerKey）は、どちらも
 * 鍵盤の press を通ってここへ来る。パソコンのキーで押している最中だけ app.pressSource が "computer"。
 */
function pressedKey(note) {
  if (app.progress.settings.sound && !app.mic.on) playNote(note);
  answer(note, app.pressSource === "computer" ? "computer" : "screen");
}

/** パソコンのキー（A/W/S/E...）で答える。鍵盤を押した形にして、答えの入力手段を computer にする。 */
function pressComputerKey(e) {
  if (!app.practice || app.practice.paused || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
  if (document.querySelector("dialog[open]")) return;
  const k = keyForCode(e.code);
  if (!k) return;
  e.preventDefault();
  app.pressSource = "computer";
  try {
    app.keyboard?.press(k.note);
  } finally {
    app.pressSource = null;
  }
}

function updateCounter() {
  const pr = app.practice;
  $("counter").textContent = `${pr.answered} / ${pr.total}`;
  $("counter").setAttribute("aria-valuenow", String(pr.answered));
  document.querySelectorAll(".page-dots .pd").forEach((d, i) => {
    d.classList.toggle("done", i < pr.page);
    d.classList.toggle("now", i === pr.page);
  });
}

function showPage(first) {
  const pr = app.practice;
  const host = $("score-host");
  const page = pr.pages[pr.page];
  const items = page.map((note) => ({ note, kind: pr.measure ? "quarter" : "whole" }));
  const opts = pr.measure
    ? { time: pr.page === 0 ? "4/4" : null, barline: pr.page === pr.pages.length - 1 ? "final" : "single", spacing: 4.4 }
    : { barline: "final", spacing: 4 };
  const render = () => {
    // めくりの 0.26 秒の間に練習が終わった・やめた・次の練習が始まったら、何もしない。描くと、もう無い練習
    // （null）を読んで例外になるか、次の練習の「いまの音」を最初の音へ戻し、答えを待つ印（advancing）を外す。
    if (app.practice !== pr) return;
    if (pr.song) {
      // 段のはじめには毎回ト音記号と調号を書く（紙の楽譜と同じ）。拍子は最初の段だけ。
      pr.score = engraveBars(pr.songBars[pr.page], {
        time: pr.page === 0 ? pr.song.time : null, meter: pr.song.time, key: pr.song.key,
        final: pr.page === pr.pages.length - 1
      });
      host.replaceChildren(pr.score.svg);
    } else {
      pr.score = engraveInto(host, items, opts);
    }
    fitPracticeScore();
    pr.index = 0;
    setCurrent(0);
    const paper = $("score-paper");
    paper.classList.remove("turn-out");
    paper.classList.add("turn-in");
    setTimeout(() => paper.classList.remove("turn-in"), 420);
  };
  if (first || reduceMotion) render();
  else {
    // めくっている間は前のページの音符が画面に残っている。ここで答えを受けると、
    // 見えている音符と採点する音符が食い違うので、新しいページが描かれるまで受け付けない。
    pr.score = null;
    $("score-paper").classList.add("turn-out");
    setTimeout(render, 260);
  }
  updateCounter();
}

/**
 * 練習画面で譜面に使える箱（px）。上の帯と鍵盤を除いた真ん中の段から、数（何問目か）・
 * 言葉の欄・紙の余白を引いた残り。真ん中の段は CSS で画面の高さに固定してあり、譜面の
 * 大きさでは伸び縮みしないので、いまの譜面が大きすぎても小さすぎても同じ値が出る。
 */
function practiceScoreBox() {
  const main = document.querySelector(".practice-main");
  const stage = document.querySelector(".sheet-stage");
  const paper = $("score-paper");
  const host = $("score-host");
  if (!main || !stage || !paper || !host) return null;
  const px = (node, prop) => parseFloat(getComputedStyle(node)[prop]) || 0;
  // 数と言葉の欄が縦に使う量。背の低い横長の画面では二つを一段にまとめるので、
  // 段の数を決め打ちせず、並んだ結果の上端から下端までを測って譜面の分を引く。
  let top = Infinity;
  let bottom = -Infinity;
  for (const child of main.children) {
    top = Math.min(top, child.offsetTop - px(child, "marginTop"));
    bottom = Math.max(bottom, child.offsetTop + child.offsetHeight + px(child, "marginBottom"));
  }
  const others = bottom - top - stage.offsetHeight;
  const height = main.clientHeight - px(main, "paddingTop") - px(main, "paddingBottom") - others
    - px(paper, "paddingTop") - px(paper, "paddingBottom");
  // 小数の丸めで 1px はみ出して縦のスクロールが出ないよう、1px 余らせる。
  return { width: host.clientWidth, height: Math.max(0, height - 1) };
}

/**
 * いまのページの譜面を、画面に収まる大きさへ置き直す。描き直さないので、読み終えた音符の
 * 赤丸や、いま読む音符の位置はそのまま残り、採点する音符と見えている音符が食い違わない。
 * めくっている最中（pr.score が null）は何もしない。めくり終えたページを描くときに合わせる。
 */
function fitPracticeScore() {
  const pr = app.practice;
  if (!pr || !pr.score) return;
  const box = practiceScoreBox();
  if (box) pr.space = fitScore(pr.score, box, PRACTICE_SPACE_MAX);
}

function setCurrent(i) {
  const pr = app.practice;
  pr.index = i;
  pr.attempts = 0;
  // 次の音が「いまの音」になった。ここから答えを受け付ける（answer の pr.advancing）。
  pr.advancing = false;
  pr.startedAt = performance.now();
  pr.score.notes.forEach((n, k) => {
    n.g.classList.toggle("current", k === i);
    n.g.classList.toggle("upcoming", k > i);
  });
  app.keyboard?.hintKey(null);
  setFeedback(pr.answered === 0 && i === 0 && pr.page === 0
    ? (pr.measure ? "左から順に、読んで弾いてください。" : "音符を読んで、弾いてください。")
    : "", "");
}

function setFeedback(text, tone) {
  const f = $("feedback");
  if (!f) return;
  f.textContent = text;
  f.className = `practice-feedback ${tone || ""}`;
}

function answer(note, source) {
  const pr = app.practice;
  // 正解の後、次の音が「いまの音」になるまで（pr.advancing）は受け付けない。受け付けると、同じ音への
  // 2 回目として数えられ（正しく読めた音が note_stats で間違いになる）、advance の予約が二重になって
  // 次の音やページを飛ばす（最後のページを越えると練習が止まり、結果が送られない）。
  if (!pr || pr.done || pr.paused || pr.advancing || !pr.score) return;
  const now = performance.now();
  if (now < pr.lockUntil) return;
  pr.lockUntil = now + (source === "mic" ? 260 : 120);
  // 答えの入力手段（mic / screen / computer）を数える（βの計測。6 章）。受け付けた答えだけ。
  countInput(pr.inputs, source);
  const expected = pr.pages[pr.page][pr.index];
  const target = pr.score.notes[pr.index];
  const ms = Math.round(now - pr.startedAt);
  const firstTry = pr.attempts === 0;
  pr.attempts += 1;

  if (note === expected) {
    if (firstTry) {
      pr.correct += 1;
      pr.combo += 1;
      pr.bestCombo = Math.max(pr.bestCombo, pr.combo);
      pr.reactions.push(ms);
    }
    recordAnswer(pr.noteStats, expected, firstTry, ms);
    pr.answered += 1;
    target.g.classList.add("read");
    target.g.classList.toggle("second-try", !firstTry);
    target.g.querySelectorAll(".ghost").forEach((g) => g.classList.add("fade"));
    redCircle(pr.score, pr.index);
    target.g.appendChild(svgEl("text", {
      x: target.cx, y: pr.score.bottomLine + 3.6 * 10, class: "note-name", "text-anchor": "middle"
    }, [document.createTextNode(noteLabel(expected, labelStyle()).replace("高い", ""))]));
    app.keyboard?.flash(note, "good");
    showCombo(pr.combo, firstTry);
    setFeedback(firstTry ? praise(pr.combo) : "そう、それです。", "good");
    pr.advancing = true;
    advance();
  } else {
    pr.combo = 0;
    showCombo(0, false);
    if (firstTry) {
      pr.misses.push(expected);
      // 画面で聴きくらべるためだけの組。送信・置き場・端末の手帳には入れない。
      pr.comparisons.push({ expected, played: note, number: pr.answered + 1, source });
    }
    recordAnswer(pr.noteStats, expected, false, ms);
    target.g.querySelectorAll(".ghost").forEach((g) => g.remove());
    ghostHead(pr.score, pr.index, note);
    if (firstTry) redTick(pr.score, pr.index);
    target.g.classList.remove("shake");
    void target.g.getBBox();
    target.g.classList.add("shake");
    app.keyboard?.flash(note, "bad");
    const said = noteLabel(note, labelStyle());
    const prefix = source === "mic" ? `聴こえたのは ${said}。` : `今の音は ${said}。`;
    if (pr.attempts >= 3) {
      app.keyboard?.hintKey(expected);
      setFeedback(`${prefix}印のついた鍵盤です。`, "bad");
    } else {
      setFeedback(`${prefix}${readingCue(expected, note).hint}`, "bad");
    }
  }
  updateCounter();
}

function praise(combo) {
  if (combo >= 12) return "すらすら読めています。";
  if (combo >= 8) return "いい流れ。";
  if (combo >= 4) return "その調子。";
  return "正解。";
}

function showCombo(n, fresh) {
  const c = $("combo");
  if (!c) return;
  if (n < 3) { c.classList.remove("show"); return; }
  c.replaceChildren(h("span", { class: "combo-num" }, String(n)), h("span", { class: "combo-unit" }, "れんぞく"));
  c.classList.add("show");
  if (fresh) {
    c.classList.remove("bump");
    void c.offsetWidth;
    c.classList.add("bump");
  }
}

/**
 * 正解の後、次の音（またはページ）へ進む。次の位置は予約した時点で決める（発火した時の pr.index から
 * 数えると、予約が 2 つあったときに音を飛ばす）。進み先はページと練習の長さを越えない。
 * 進むまでの間は答えを受け付けない（pr.advancing。setCurrent が外す）。
 */
function advance() {
  const pr = app.practice;
  const pageLen = pr.pages[pr.page].length;
  const nextIndex = pr.index + 1;
  if (nextIndex < pageLen) {
    // 小節の中は間を置かずに次の音へ。目は先へ進んでいるので、待たせない。
    const page = pr.page;
    setTimeout(() => {
      if (app.practice !== pr || pr.done || pr.page !== page || pr.index !== nextIndex - 1) return;
      setCurrent(nextIndex);
    }, 140);
    return;
  }
  const nextPage = pr.page + 1;
  if (nextPage < pr.pages.length) {
    setTimeout(() => {
      if (app.practice !== pr || pr.done || pr.page !== nextPage - 1) return;
      pr.page = nextPage;
      showPage(false);
    }, pr.measure ? 520 : 560);
    return;
  }
  pr.done = true;
  // 予約した時点の練習を渡す（0.7 秒の間に app.practice が変わっても、この練習の結果を送る）。
  setTimeout(() => finishPractice(pr), 700);
}

function quitPractice() {
  const pr = app.practice;
  // 最後の音に答えた後（pr.done）は、結果画面がすぐ出る。ここで練習を捨てると結果が送られないので、何もしない。
  if (pr && pr.done) return;
  if (pr && pr.answered > 0) {
    askQuit(pr);
    return;
  }
  leavePractice();
}

function leavePractice() {
  app.practice = null;
  stopMic();
  route();
}

/**
 * 練習の途中で「やめる」を押した。画面の中の欄で確かめる（window.confirm() はブラウザの枠を出し、
 * 手帳の見た目から浮く。ブラウザのプレビューでは自動で取り消されて、練習から出られない）。
 * 確かめている間は答えを受け付けない（pr.paused）。
 */
function askQuit(pr) {
  if (document.querySelector(".quit-confirm")) return;
  pr.paused = true;
  const close = () => {
    box.remove();
    document.removeEventListener("keydown", onKey, true);
    if (app.practice === pr) pr.paused = false;
  };
  const onKey = (e) => {
    // 欄が「つづける」「やめる」を通らずに消えた（練習の途中で貼ったリンクで画面が替わった、など）。
    // 後に開く欄の Escape を横取りしないよう、ここで外す。
    if (!box.isConnected) {
      document.removeEventListener("keydown", onKey, true);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      $("quit-x")?.focus();
    }
  };
  const box = h("div", { class: "quit-confirm", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "quit-title" },
    h("div", { class: "quit-card" },
      h("p", { id: "quit-title" }, "ここで やめますか？ ここまでの きろくは のこりません。"),
      h("div", { class: "confirm-actions" },
        h("button", { class: "btn primary", type: "button", onClick: () => { close(); $("quit-x")?.focus(); } }, "つづける"),
        h("button", { class: "btn danger", type: "button", onClick: () => { close(); leavePractice(); } }, "やめる"))));
  document.addEventListener("keydown", onKey, true);
  document.querySelector(".practice")?.appendChild(box);
  box.querySelector(".btn")?.focus();
}

async function finishPractice(practice) {
  const pr = practice;
  // 練習した本人（練習を始めたときに取った）。置き場と写しは、この人のもの。先生の試しの練習は送らない
  // （shouldSendResult）。写しは、送った後に端末にいま保存されているものを読み直して数える（settleCopy）。
  const account = pr.account;
  const ownerId = unsentOwnerId(account);
  const sends = shouldSendResult(account);
  const capability = pr.micUsed ? window.onkanPitchDetector?.getCapability?.() : null;
  stopMic();
  const total = pr.total;
  const accuracy = total ? pr.correct / total : 0;
  const avg = pr.reactions.length ? Math.round(pr.reactions.reduce((a, b) => a + b, 0) / pr.reactions.length) : 0;
  const weak = [...new Set(pr.misses)];
  const prize = drawSticker(accuracy, ownedStickers(loadProgress(ownerId)));

  // client_result_id と local_day はここで決め、置き場へ入れても作り直さない（ui/sync.js の buildResultBody）。
  const body = buildResultBody({
    config: pr.config, song: pr.song, measure: pr.measure, total, correct: pr.correct, averageMs: avg,
    misses: pr.misses, noteStats: pr.noteStats, stickerId: prize.id,
    clientResultId: newClientResultId(), localDay: todayKey(),
    inputCounts: pr.inputs,
    micStats: pr.micUsed ? { mode: pr.micMode || micMode(capability), ...pr.mic } : null,
    screen: { width: window.innerWidth, height: window.innerHeight },
    durationMs: performance.now() - pr.beganAt
  });
  const shown = { accuracy, avg, weak, comparisons: pr.comparisons, total, correct: pr.correct, bestCombo: pr.bestCombo, prize, config: pr.config };

  if (!sends) {
    // 先生の試し: 送らず、置き場にも入れず、端末の写しも書き換えない。結果画面は同じ基準で見せる。
    const trial = applyResult(loadProgress(ownerId), body);
    if (app.practice === pr) renderResult({ ...shown, outcome: trial.outcome, notebook: trial.notebook, status: "trial" });
    return;
  }

  if (!stillSignedIn(account)) {
    // 最後の音から結果画面までの間に、ログインが切れた・別の人に入れ替わった（参加リンクを貼った、など）。
    // いまのクッキーは練習した本人のものではないので送らない。本人の置き場へ入れて写しに数え（次にその人が
    // 入ったときに送り直す）、画面はもう別の人のものなので描かない。
    await syncExclusive(() => {
      const kept = keepUnsentResult(ownerId, body);
      const copy = loadProgress(ownerId);
      if (settleCopy(copy, { status: kept ? "kept" : "lost" }, body, unsentResults(ownerId).length).save) saveProgress(ownerId, copy);
    });
    return;
  }

  // 送信が 1 秒を超えたら、練習画面の言葉の欄でそう伝える（結果画面は送り終えてから出る）。
  const slow = setTimeout(() => {
    if (app.practice === pr) setFeedback(SENDING_TEXT, "soft");
  }, SENDING_NOTICE_MS);
  // 置き場に結果が残っていれば先にそれを古い順に送り、それからこの練習の結果を送る（ui/sync.js の submitResult）。
  // 写しを数える・置き換える・保存するのも同じ順番の中で行う（別のタブの送り直しと交ざらない）。
  let settled;
  try {
    settled = await syncExclusive(async () => {
      const done = await submitResult({
        body,
        flush: () => flushUnsent(unsentQueue(ownerId)),
        send: (b) => sendResult(ownerId, b),
        keep: (b) => keepUnsentResult(ownerId, b)
      });
      // rejected（送り直しても通らない）・lost（置けなかった）は、写しに数えず（スタンプを押さない）、保存もしない。
      const copy = loadProgress(ownerId);
      const { outcome, save } = settleCopy(copy, done, body, unsentResults(ownerId).length);
      if (save) saveProgress(ownerId, copy);
      return { ...done, outcome, copy };
    });
  } finally {
    clearTimeout(slow);
  }
  // 送っている間に切れた・入れ替わったら、別の人の画面と写しには触らない（結果は本人の置き場と写しにある）。
  if (!stillSignedIn(account)) return;
  app.progress = settled.copy;
  if (settled.toWelcome) {
    // 練習の途中でログインが切れた（先生があいことばを作り直した、など）。結果を置いてから戻す。
    sessionLost(settled.error, unsentNotice(settled.status === "kept"));
    return;
  }
  if (settled.switched) {
    // 送っている間に別のタブの参加でクッキーが替わった（409）。結果は練習した本人の置き場に入れて写しに
    // 数えてある。別の人の手帳の outcome では結果画面を出さず、いま入っている人に従う。
    await accountChanged();
    return;
  }
  // 練習の画面がほかへ移っていたら（貼った設定用リンクの画面など）、結果画面で上書きしない。
  if (app.practice !== pr) return;
  renderResult({ ...shown, outcome: settled.outcome, notebook: settled.copy, status: settled.status });
}

// ---------------------------------------------------------------------------
// 結果
// ---------------------------------------------------------------------------

// 曲と聴きくらべは同時に鳴らさない。読み込み中の中断も含め、画面を移ると
// 予約と発音の両方を止める（次の練習でマイクが再生音を拾わないように）。
async function replayNotes(button, events, duration, onChange = () => {}) {
  const same = app.replay?.button === button;
  app.replay?.stop();
  if (same) return;
  const timers = [];
  const releases = [];
  const stop = () => {
    if (app.replay?.stop !== stop) return;
    app.replay = null;
    timers.forEach(clearTimeout);
    releases.forEach((release) => release());
    for (const e of events) e.node.classList.remove("playing");
    button.setAttribute("aria-pressed", "false");
    onChange(false);
  };
  const failed = () => {
    if (app.replay?.stop !== stop) return;
    stop();
    toast("音を再生できませんでした。譜面はそのまま見られます。", "bad");
  };
  app.replay = { button, stop };
  button.setAttribute("aria-pressed", "true");
  onChange(true);
  try {
    const ac = audioContext();
    if (!ac) return failed();
    if (ac.state === "suspended") await ac.resume();
    await preloadSamples();
    if (app.replay?.stop !== stop) return;
    let last;
    // 読み込めなかった鍵盤の音（playNote が何も返さない・投げる）は、その音だけを飛ばして先を鳴らす。
    // 1 つも鳴らせなかったときだけ失敗にする（元の版の振る舞い。PR #2 の確認で見つかった点）。
    let played = 0;
    let skipped = 0;
    const settle = () => {
      if (app.replay?.stop !== stop) return;
      if (played === 0 && skipped > 0) return failed();
      stop();
    };
    for (const e of events) {
      timers.push(setTimeout(() => {
        if (app.replay?.stop !== stop) return;
        last?.classList.remove("playing");
        last = e.node;
        e.node.classList.add("playing");
        // 遅延して実行されるので、外側の catch には入らない。
        try {
          const release = playNote(e.note, { gain: 0.8, length: e.length });
          if (!release) { skipped += 1; return; }
          played += 1;
          releases.push(release);
        } catch {
          skipped += 1;
        }
      }, e.at));
    }
    timers.push(setTimeout(settle, duration));
  } catch {
    failed();
  }
}

/** 迷った問題を順に、最初の答えと楽譜の音で聴きくらべる。使うのは 17 鍵の見本音だけ。 */
function compareNotes(pairs) {
  let index = 0;
  const number = h("span", { class: "compare-number" });
  const cue = h("p", { class: "compare-cue" });
  const cards = h("div", { class: "compare-pair" });
  const label = h("span");
  const play = h("button", { class: "btn secondary compare-play", type: "button", "aria-pressed": "false",
    onClick: () => replayNotes(play, events, 1900, (active) => { label.textContent = active ? "とめる" : "続けて聴く"; }) }, icon("sound"), label);
  const previous = h("button", { class: "icon-btn", type: "button", "aria-label": "前の音", onClick: () => draw(index - 1) }, icon("left"));
  const next = h("button", { class: "icon-btn", type: "button", "aria-label": "次の音", onClick: () => draw(index + 1) }, icon("right"));
  const pager = h("div", { class: "compare-pager" }, previous, number, next);
  const status = h("span", { class: "compare-status", role: "status", "aria-atomic": "true" });
  const explanation = h("p", { class: "compare-origin" });
  let events = [];
  function draw(i) {
    app.replay?.stop();
    index = (i + pairs.length) % pairs.length;
    const { expected, played, number: position, source } = pairs[index];
    const style = labelStyle();
    const { hint, position: staff } = readingCue(expected, played);
    number.textContent = `${index + 1} / ${pairs.length}`;
    label.textContent = "続けて聴く";
    const first = source === "mic" ? "聴こえた音" : "最初の音";
    const a = noteLabel(played, style);
    const b = noteLabel(expected, style);
    status.textContent = `${position} 音目　${first}は ${a}、楽譜は ${b}`;
    cue.replaceChildren(h("span", null, hint), h("span", null, `${b}は${staff}。`));
    explanation.textContent = source === "mic" ? "録音ではなく、聴き取った音名を鍵盤の音で再生します。" : "片方ずつでも聴けます。";
    const scores = [played, expected].map((note) => engrave([{ note, kind: "whole" }], { barline: "none" }));
    const width = Math.max(...scores.map((s) => s.width)) + 4;
    events = scores.map(({ svg, notes }, k) => {
      // ♯ の有無で左右の五線に段差がつかないよう、同じ縮尺で並べる。
      svg.setAttribute("viewBox", `-2 19 ${width} 91`);
      svg.setAttribute("aria-hidden", "true");
      const note = notes[0].note;
      const title = k === 0 ? first : "楽譜の音";
      const name = noteLabel(note, style);
      const node = h("button", { class: `compare-card ${k === 0 ? "played" : "target"}`, type: "button",
        "aria-label": `${title} ${name}を聴く`, "aria-pressed": "false",
        onClick: () => replayNotes(node, [{ note, node, at: 0, length: 1.2 }], 1200) },
      h("span", { class: "compare-title" }, title), svg,
      h("span", { class: "compare-name" }, icon("sound"), name));
      return { note, node, at: k * 950, length: 0.9 };
    });
    cards.replaceChildren(events[0].node, icon("right"), events[1].node);
  }
  draw(0);
  return h("div", { class: "compare" },
    h("div", { class: "compare-head" }, h("h3", null, "聴きくらべ"), pairs.length > 1 ? pager : null),
    status, cards, cue, play, explanation);
}

function renderResult(r) {
  setScreen("result");
  app.practice = null;
  const grade = r.accuracy >= 0.9 ? "a" : r.accuracy >= 0.75 ? "b" : "c";
  const mark = grade === "a" ? hanamaru(200, { petals: 7 }) : stamp(grade === "b" ? "よくできました" : "がんばりました", grade === "b" ? "vermilion" : "indigo");
  mark.classList.add("result-mark");

  // r.outcome はサーバーが決めたもの（送れたとき）か、端末で同じ基準で数えたもの（置き場へ入れたとき・
  // 先生の試し）。送り直しても通らなかった結果は null で、スタンプもシールも出さない。
  const outcome = r.outcome || null;
  const cleared = Boolean(outcome?.step_cleared);
  const step = r.config.kind === "step" ? stepById(r.config.stepId) : null;
  const st = step ? stepStatus(r.notebook, step) : null;
  const next = step && cleared ? STEPS.find((s) => s.id === outcome.next_step_id) || null : null;
  const stepText = step ? stepResultText(outcome, { nextTitle: next ? next.title : null, stampAccuracy: STAMP_ACCURACY }) : "";

  const weakBlock = r.weak.length
    ? h("section", { class: "review" },
      compareNotes(r.comparisons),
      h("button", { class: "btn ghost retry-weak", type: "button", onClick: () => startPractice(configForWeak(r.weak)) },
        `迷った ${r.weak.length} 種類だけ練習`))
    : h("section", { class: "review clean" }, h("h3", null, "見直す音"), h("p", null, "ひとつもありません。一度目で全部読めました。"));

  const prize = outcome
    ? h("div", { class: "prize" },
      h("p", { class: "prize-caption" }, outcome.sticker_new ? "あたらしいシール" : "シール"),
      sticker(r.prize, { size: 96 }),
      h("p", { class: "prize-name" }, r.prize.name))
    : null;

  const stepBlock = step
    ? h("div", { class: `step-progress${cleared ? " cleared" : ""}` },
      stampSlots(Math.min(st.stamps || 0, STAMPS_TO_CLEAR), STAMPS_TO_CLEAR),
      // 記録できなかった（outcome が null）ときは何も言わない（stepResultText）。
      stepText ? h("p", null, stepText) : null)
    : null;

  const song = r.config.kind === "song" ? songById(r.config.songId) : null;
  const songBlock = song ? songSheet(song, Boolean(outcome?.song_best)) : null;
  const notice = resultNotice(r.status);

  const card = h("article", { class: "result paper" },
    h("div", { class: "result-head" },
      h("div", { class: "result-summary" },
        h("p", { class: "eyebrow" }, r.config.title),
        h("h2", null, `${r.total} 音中 ${r.correct} 音`),
        h("p", null, "一度目で読めました")),
      h("div", { class: "result-mark-wrap" }, mark),
      h("div", { class: "result-stats" },
        stat(`${pct(r.accuracy)}`, "%", "正解率"),
        stat(secondsLabel(r.avg), "秒", "1 音を読む速さ"),
        stat(String(r.bestCombo), "", "最高れんぞく"))),
    notice ? h("p", { class: r.status === "trial" ? "hint" : "warn", role: "status" }, notice) : null,
    stepBlock,
    h("div", { class: "result-body" }, weakBlock, prize),
    songBlock,
    h("footer", { class: "result-actions" },
      h("button", { class: "btn ghost", type: "button", onClick: () => renderHome() }, "手帳にもどる"),
      next ? h("button", { class: "btn primary", type: "button", onClick: () => startPractice(configForStep(next)) }, "次のステップへ")
        : h("button", { class: "btn primary", type: "button", onClick: () => startPractice(app.lastConfig) }, "もう一度")));

  view().replaceChildren(h("div", { class: "result-wrap" }, card));
  if (cleared) celebrate();
}

/** 読み終えた曲の全体を、紙の楽譜のように段で並べる。「聴いてみる」で旋律を鳴らす。 */
function songSheet(song, best) {
  const perLine = window.matchMedia("(max-width: 640px)").matches ? 2 : 4;
  const bars = parseScore(song.score);
  const lines = [];
  // 弱起の小節は最初の段に足す。
  const [n, d] = song.time.split("/").map(Number);
  const pickup = bars[0].reduce((a, i) => a + durationOf(i.dur), 0) < (n * 4) / d - 1e-9;
  let i = 0;
  if (pickup) { lines.push(bars.slice(0, perLine + 1)); i = perLine + 1; }
  for (; i < bars.length; i += perLine) lines.push(bars.slice(i, i + perLine));
  const scores = [];
  const sheet = h("div", { class: "song-sheet" }, lines.map((ls, k) => {
    const sc = engraveBars(ls, { time: k === 0 ? song.time : null, meter: song.time, key: song.key, final: k === lines.length - 1 });
    scores.push(sc);
    return h("div", { class: "song-line" }, sc.svg);
  }));
  // 段ごとに器いっぱいへ伸ばすと段で音符の大きさが変わる。一番長い段に合わせて同じ縮尺にする。
  const widest = Math.max(...scores.map((sc) => sc.width));
  scores.forEach((sc) => { sc.svg.style.width = `${(100 * (sc.width + 6)) / (widest + 6)}%`; });
  const notes = scores.flatMap((sc) => sc.notes);
  const items = bars.flat();
  const button = h("button", { class: "btn secondary", type: "button" }, "聴いてみる");
  const beatMs = 60000 / song.tempo;
  let t = 0;
  const events = [];
  for (const it of items) {
    if (!it.rest) events.push({ note: it.note, node: notes[events.length].g, at: t });
    t += durationOf(it.dur) * beatMs;
  }
  button.addEventListener("click", () => replayNotes(button, events, t + 400, (active) => {
    button.textContent = active ? "とめる" : "聴いてみる";
  }));
  return h("section", { class: "song-result" },
    h("header", { class: "song-result-head" },
      h("div", null,
        h("h3", null, song.title),
        h("p", { class: "song-origin" }, song.origin),
        best ? h("p", { class: "song-best" }, "この曲の自己ベスト！") : null),
      button),
    h("p", { class: "song-note" }, song.note),
    sheet);
}

function stat(num, unit, label) {
  return h("div", { class: "stat" }, h("span", { class: "stat-num" }, num, h("small", null, unit)), h("span", { class: "stat-label" }, label));
}

/** ステップクリアの紙吹雪。音符の形をした紙片を少しだけ降らせる。 */
function celebrate() {
  if (reduceMotion) return;
  const layer = h("div", { class: "confetti", "aria-hidden": "true" });
  const glyphs = ["♩", "♪", "♫", "\u{1D11E}", "♯"];
  for (let i = 0; i < 26; i += 1) {
    const s = h("span", null, glyphs[i % glyphs.length]);
    s.style.left = `${Math.random() * 100}%`;
    s.style.animationDelay = `${Math.random() * 0.8}s`;
    s.style.setProperty("--drift", `${(Math.random() - 0.5) * 160}px`);
    s.style.setProperty("--spin", `${(Math.random() - 0.5) * 540}deg`);
    s.style.fontSize = `${18 + Math.random() * 18}px`;
    layer.appendChild(s);
  }
  document.body.appendChild(layer);
  setTimeout(() => layer.remove(), 4200);
}

// ---------------------------------------------------------------------------
// マイク
// ---------------------------------------------------------------------------

// ---- 聴き取りの記録 ----
//
// マイクで答えられないとき、原因は「鳴ったと気づいていない」「音が大きすぎる」
// 「音名を決めきれない」のどれかである。打鍵ごとに結末を残し、マイクの丸から見られるようにする。

function logStrike(attack) {
  app.mic.log.unshift({ id: attack.attack_id, clipping: !!attack.clipping, result: null });
  app.mic.log.length = Math.min(app.mic.log.length, 8);
  renderStrikeLog();
}

function logPitch(p) {
  const entry = app.mic.log.find((e) => e.id === p.attack_id);
  if (!entry) return;
  // 音の変わり目から立てた attack が外れたときは、記録から消す。
  // 弾いていないのに「音名を決めきれなかった」が並ぶと、置き場所の判断を誤らせる。
  if (p.status !== "resolved" && p.attack_source === "pitch_change") {
    app.mic.log = app.mic.log.filter((e) => e !== entry);
    renderStrikeLog();
    return;
  }
  if (p.status === "resolved") {
    const inRange = p.effective_in_target_range !== false;
    entry.result = inRange ? { kind: "ok", text: noteLabel(p.effective_note, labelStyle()) }
      : { kind: "warn", text: `音域の外（${p.effective_note}）` };
  } else if (p.reject_reason === "clipped") {
    entry.result = { kind: "bad", text: "音が大きすぎて決められない" };
  } else {
    entry.result = { kind: "warn", text: "音名を決めきれなかった" };
  }
  renderStrikeLog();
}

function showHeard(text, kind) {
  const field = $("heard-note");
  field.className = kind;
  field.textContent = text;
}

function renderStrikeLog() {
  const list = $("strike-log");
  if (!list || !$("mic-sheet").open) return;
  const last = app.mic.log[0];
  if (last?.result) showHeard(last.result.text, last.result.kind);
  else if (!last) showHeard("音を待っています", "wait");
  if (!app.mic.log.length) {
    list.replaceChildren(h("li", { class: "sl-empty" }, "まだ打鍵を聴いていません。ピアノを一つ弾いてみてください。"));
    return;
  }
  list.replaceChildren(...app.mic.log.map((e) => h("li", { class: `sl-row ${e.result ? e.result.kind : "wait"}` },
    h("span", { class: "sl-heard" }, e.clipping ? "鳴った（大きすぎ）" : "鳴った"),
    h("span", { class: "sl-arrow", "aria-hidden": "true" }, "→"),
    h("span", { class: "sl-result" }, e.result ? e.result.text : "聴いています…"))));
}

function dbOf(x) {
  return x > 0 ? 20 * Math.log10(x) : -100;
}

function updateMeter(frame) {
  app.mic.level = frame;
  if (!$("mic-sheet").open) return;
  // -70dB〜0dB を横幅へ。0dB の手前（-1dB）から先は赤い「大きすぎ」の帯。
  const pos = (db) => Math.max(0, Math.min(100, ((db + 70) / 70) * 100));
  const peakDb = dbOf(frame.peak);
  $("meter-fill").style.width = `${pos(peakDb)}%`;
  $("meter-floor").style.left = `${pos(dbOf(frame.noise_floor))}%`;
  const text = frame.clipping || peakDb > -1
    ? "音が大きすぎます。スマホをピアノ（スピーカー）から 1m ほど離してください。"
    : frame.calibrating ? "お部屋の静かさを測っています…"
      : peakDb < -45 ? "静かです。ピアノを弾くと、ここが伸びます。"
        : "聴こえています。";
  $("meter-text").textContent = text;
}

// 開いている間は試し弾き。入力を止め、閉じたときにこの音の読譜時間から
// 準備の時間だけを外す。ページめくりの途中なら、新しい譜面が出た時刻から外す。
function openMic() {
  const pr = app.practice;
  if (!pr || pr.done || pr.paused || app.mic.panel) return;
  pr.paused = true;
  app.mic.panel = { pr, openedAt: performance.now(), wasOn: app.mic.on };
  const det = window.onkanPitchDetector;
  $("mic-state").textContent = det ? "" : "マイクが使えません。画面の鍵盤で練習できます。";
  $("mic-start").disabled = !det;
  $("mic-history").open = false;
  $("mic-sheet").showModal();
  updateMicPanel();
}

function updateMicPanel() {
  const on = app.mic.on;
  $("mic-start").textContent = on ? "ピアノで続ける" : "マイクを使う";
  $("mic-screen").textContent = on ? "マイクを止めて、画面の鍵盤へ" : "画面の鍵盤へ";
  $("mic-lead").textContent = on
    ? "ピアノで 1 音弾いて、聴こえた音が合っているか確かめましょう。"
    : "ピアノから 50 cm〜1 m のところに置きます。マイクを許可したら、はじめの 1 秒は静かに。";
  $("mic-log").hidden = !on;
  if (!on) return;
  const cap = window.onkanPitchDetector?.getCapability?.();
  $("mic-history").hidden = cap?.mode === "legacy_pitch_only";
  $("mic-state").textContent = window.onkanPitchDetector?.getInputNotice?.() || micModeNotice(cap);
  renderStrikeLog();
  if (app.mic.level) updateMeter(app.mic.level);
}

function closeMicCheck() {
  const panel = app.mic.panel;
  if (!panel) return;
  app.mic.panel = null;
  const { pr, openedAt } = panel;
  if (app.practice === pr) {
    pr.startedAt += performance.now() - Math.max(openedAt, pr.startedAt);
    pr.paused = false;
  }
  $("mic-sheet").close();
}

// × / Escape は、開く前の入力方法に戻す。画面の鍵盤を選んだときは必ず止める。
function cancelMicCheck() {
  if (app.mic.panel?.wasOn) closeMicCheck();
  else stopMic();
}

async function startMic() {
  const det = window.onkanPitchDetector;
  const state = $("mic-state");
  const panel = app.mic.panel;
  if (!det || !panel || app.mic.starting) return;
  if (app.mic.on) {
    if (app.practice) app.practice.micUsed = true;
    panel.pr.micMode = micMode(det.getCapability?.());
    app.progress.settings.micPreferred = true;
    saveLocal();
    closeMicCheck();
    return;
  }
  const btn = $("mic-start");
  btn.disabled = true;
  state.textContent = "マイクを準備しています…";
  app.mic.starting = panel;
  const current = () => app.mic.panel === panel && app.mic.starting === panel && app.practice === panel.pr;
  try {
    stopMicSubs();
    app.mic.subs.push(det.onCalibration?.((ev) => {
      if (ev.status === "started") state.textContent = "お部屋の静かさを測っています。少しだけ静かに…";
      if (ev.status === "ready") state.textContent = "準備ができました。";
      if (ev.status === "needs_recalibration") toast("まわりの音が大きくなりました。静かなところで練習すると、よく聴き取れます。");
    }) || null);
    const ok = await det.init();
    if (!current()) return;
    if (!ok) throw new Error("マイクの準備が中断されました。");
    const resumed = await det.resume();
    if (!current()) return;
    if (resumed === false) throw new Error("マイクの準備が中断されました。");
    const cap = det.getCapability?.();
    if (cap && cap.mode !== "full") console.warn("[mic] capability", cap.mode, cap.reason);
    app.mic.subs.push(det.onDetection((payload) => {
      if (!payload || payload.clipping || app.practice !== panel.pr) return;
      if (panel.pr.paused) {
        if (cap?.mode === "legacy_pitch_only" && app.mic.panel) showHeard(noteLabel(payload.note, labelStyle()), "ok");
        return;
      }
      if (panel.pr.ignoreDetection) return;
      answer(payload.note, "mic");
    }));
    app.mic.subs.push(det.onFrame?.((frame) => updateMeter(frame)) || null);
    app.mic.subs.push(det.onAttack?.(heardAttack) || null);
    app.mic.subs.push(det.onPitch?.(heardPitch) || null);
    app.mic.on = true;
    updateMicChip();
    updateMicPanel();
  } catch (e) {
    if (!current()) return;
    console.warn("[mic]", e);
    releaseMic();
    updateMicPanel();
    state.textContent = micErrorText(e);
  } finally {
    if (app.mic.starting === panel) app.mic.starting = null;
    if (app.mic.panel === panel) btn.disabled = false;
  }
}

/** 打鍵が鳴った（第1段の attack）。練習中なら数える（mic_stats.attacks。音の変わり目からの attack は数えない）。 */
function heardAttack(a) {
  const pr = app.practice;
  logStrike(a);
  if (pr?.paused) {
    // 閉じたあとで音名が決まっても、試し弾きだった打鍵を答えにしない。
    (pr.checkAttacks ??= new Set()).add(a.attack_id);
    return;
  }
  if (pr && !pr.done) countMicAttack(pr.mic, a);
  const chip = $("mic-chip");
  chip?.classList.remove("hear");
  void chip?.offsetWidth;
  chip?.classList.add("hear");
  const cur = pr?.score?.notes?.[pr.index];
  if (cur && !a.clipping) {
    cur.g.classList.remove("listen");
    void cur.g.getBBox();
    cur.g.classList.add("listen");
  }
  if (a.clipping) setFeedback("音が大きすぎて聴き取れません。端末を少し離してください。", "bad");
}

/**
 * 音名が決まった・決まらなかった（第2段の terminal pitch）。練習中なら数える（mic_stats の resolved・
 * unresolved・clipped。音の変わり目からの attack の「決まらなかった」は数えない）。
 */
function heardPitch(p) {
  const pr = app.practice;
  logPitch(p);
  // full では、この pitch の直後に同じ打鍵の onDetection が同期で届く。
  // 音名だけの経路には attack / pitch が無いので、そちらは paused だけで止める。
  if (pr) {
    const checked = pr.checkAttacks?.delete(p.attack_id);
    pr.ignoreDetection = Boolean(checked || pr.paused);
    if (pr.ignoreDetection) return;
  }
  if (pr && !pr.done) countMicPitch(pr.mic, p);
  // 音の変わり目から立てた attack（レガート）は、確定できなくても何も言わない。
  // こちらは「鳴ったことは確かだが読めなかった」ではなく「変わったかもしれない」
  // という入口なので、外れたときに弾き直しを求めると、押さえているだけで注意が出る。
  if (p.status === "resolved" && p.effective_in_target_range === false && pr && !pr.done && !pr.advancing) {
    setFeedback("聴こえた音は範囲の外です。中央のドから高いミまでで弾いてください。", "soft");
  }
  if (p.status !== "resolved" && p.attack_source !== "pitch_change" && pr && !pr.done) {
    setFeedback(p.reject_reason === "clipped" ? "音が大きすぎます。端末を少し離してください。" : "聴き取れませんでした。もう一度、はっきり弾いてください。", "soft");
  }
}

function stopMicSubs() {
  for (const off of app.mic.subs) if (typeof off === "function") off();
  app.mic.subs = [];
}

function releaseMic() {
  stopMicSubs();
  if (app.mic.on || app.mic.starting) {
    const r = window.onkanPitchDetector?.stop?.();
    if (r?.catch) r.catch(() => {});
  }
  app.mic.on = false;
  app.mic.starting = null;
  app.mic.level = null;
  app.mic.log = [];
  $("strike-log").replaceChildren();
  $("meter-text").textContent = "";
  $("meter-fill").style.width = "0%";
  $("meter-floor").style.left = "0%";
  $("heard-note").textContent = "";
  if (app.practice) {
    app.practice.checkAttacks?.clear();
    app.practice.ignoreDetection = false;
  }
  updateMicChip();
}

function stopMic() {
  closeMicCheck();
  releaseMic();
}

function updateMicChip() {
  const chip = $("mic-chip");
  if (!chip) return;
  chip.classList.toggle("on", app.mic.on);
  chip.querySelector(".mic-chip-text").textContent = app.mic.on ? "聴取中" : "マイク";
  chip.setAttribute("aria-label", app.mic.on ? "マイクで聴取中。確認・停止" : "マイクでピアノの音を確認");
}

// ---------------------------------------------------------------------------
// 先生のノート
// ---------------------------------------------------------------------------

async function renderTeacher({ added = null } = {}) {
  setScreen("teacher");
  view().replaceChildren(h("div", { class: "loading-note" }, "ノートを開いています…"));
  const me = app.account;
  let students = [];
  let assignments = [];
  try {
    [{ students }, { assignments }] = await Promise.all([api("/students"), api("/assignments")]);
  } catch (e) {
    toastError("読み込めませんでした。", e);
  }
  if (!stillSignedIn(me)) return;
  // アーカイブした生徒（名簿から外した生徒）も返ってくる。数えるのは外していない生徒だけ（計画書 D4）。
  const active = students.filter((s) => !s.archived_at);
  const archived = students.filter((s) => s.archived_at);
  const cards = await Promise.all(active.map(async (s) => {
    try {
      const [{ progress, summary }, { results }] = await Promise.all([
        api(`/progress?student_id=${encodeURIComponent(s.student_id)}`),
        api(`/training-results?student_id=${encodeURIComponent(s.student_id)}`)
      ]);
      return studentCard(s, progress, results, assignments.filter((a) => a.student_id === s.student_id), summary);
    } catch {
      return studentCard(s, {}, [], [], null);
    }
  }));
  if (!stillSignedIn(me)) return;

  const limit = Number(me.student_limit) || 0;
  const full = limit > 0 && active.length >= limit;

  const addForm = h("form", { class: "add-student" },
    h("input", { name: "name", placeholder: "生徒の呼び名", required: true, maxlength: 40, autocomplete: "off", "aria-label": "生徒の呼び名" }),
    h("select", { name: "level", "aria-label": "レベル" }, ["初級", "中級", "上級"].map((l) => h("option", null, l))),
    h("button", { class: "btn primary", type: "submit" }, "生徒を追加"));
  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(addForm);
    const name = String(fd.get("name") || "").trim();
    if (!name) return;
    const button = addForm.querySelector("button");
    button.disabled = true;
    try {
      const { student } = await api("/students", { method: "POST", body: { name, level: String(fd.get("level") || "初級") } });
      toast(`${name} さんを追加しました`, "good");
      renderTeacher({ added: student });
    } catch (err) {
      button.disabled = false;
      toastError("追加できませんでした。", err);
      if (err.code === "STUDENT_LIMIT_REACHED") renderTeacher();
    }
  });

  const addSection = h("section", { class: "card-soft" }, sectionHead("生徒を追加", limit ? `${active.length} / ${limit} 人` : ""),
    full
      ? h("div", { class: "limit-note" },
        h("p", null, limitMessage(me.plan, limit)),
        h("p", { class: "hint" }, "人数を増やしたいときは、運営にご連絡ください。"))
      : h("div", { class: "add-wrap" }, addForm,
        h("p", { class: "hint" }, "呼び名だけで追加できます。本名やメールアドレスは要りません。追加すると、その生徒の「あいことば」と参加リンクができます。")));

  const addedPanel = added && !added.archived_at
    ? h("section", { class: "card-soft added" },
      sectionHead(`${added.name} さんを追加しました`, ""),
      h("p", { class: "teacher-lead" }, "下のリンクを保護者の方へ送ってください。生徒の端末でリンクを開くと、そのまま手帳が開きます。"),
      joinPanel(added))
    : null;

  const archivedSection = archived.length
    ? h("section", null, sectionHead("名簿から外した生徒", `${archived.length} 人`),
      h("p", { class: "hint" }, "外している間は手帳に入れません。記録は残っています。"),
      h("ul", { class: "archived-list" }, archived.map((s) => h("li", null,
        h("span", { class: "archived-name" }, `${s.name} さん`),
        h("span", { class: "archived-meta" }, `${formatDay(s.archived_at)} に外しました`),
        h("button", { class: "btn ghost small", type: "button", onClick: () => renderStudentDetail(s) }, "記録を見る"),
        h("button", { class: "btn ghost small", type: "button", onClick: (e) => setArchived(s, false, e.currentTarget) }, "名簿にもどす")))))
    : null;

  view().replaceChildren(h("div", { class: "teacher" },
    h("header", { class: "teacher-head" },
      h("div", null, h("p", { class: "eyebrow" }, "先生のノート"), h("h1", null, `${me.name}${me.name?.endsWith("先生") ? "" : " 先生"}のクラス`),
        h("p", { class: "teacher-lead" }, "生徒ごとの読めている音・迷っている音と、宿題の進み具合をひと目で。")),
      h("div", { class: "teacher-summary" },
        stat(String(active.length), "人", "生徒"),
        stat(String(assignments.length), "つ", "出している宿題"))),
    addedPanel,
    h("section", null, sectionHead("生徒", cards.length ? "名前をさわると、記録とあいことば" : ""),
      cards.length ? h("div", { class: "student-grid" }, cards) : h("p", { class: "empty" }, "まだ生徒がいません。下から追加してください。")),
    addSection,
    archivedSection,
    feedbackSection()));
  if (addedPanel) addedPanel.scrollIntoView({ block: "start", behavior: "auto" });
}

// 意見の上限（サーバーの FEEDBACK_MAX_CHARS と同じ）。
const FEEDBACK_MAX_CHARS = 2000;

/**
 * 先生のノートの「ご意見・不具合」の欄（WP-6）。POST /api/v1/feedback へ送る。運営は scripts/admin.js feedback で読む。
 * 開いたときだけ欄が出るよう、<details> にたたんでおく（毎日開くノートの邪魔をしない）。
 */
function feedbackSection() {
  const textarea = h("textarea", {
    name: "body", rows: 5, maxlength: FEEDBACK_MAX_CHARS, required: true, "aria-label": "ご意見・不具合",
    placeholder: "使いにくいところ、聴き取りがうまくいかなかったこと、ほしい機能など。"
  });
  const count = h("span", { class: "feedback-count" }, `0 / ${FEEDBACK_MAX_CHARS}`);
  const error = h("p", { class: "form-error", role: "alert" });
  const button = h("button", { class: "btn primary", type: "submit" }, "送る");
  textarea.addEventListener("input", () => {
    count.textContent = `${[...textarea.value].length} / ${FEEDBACK_MAX_CHARS}`;
  });
  const form = h("form", { class: "feedback-form" },
    textarea,
    h("div", { class: "feedback-foot" }, count, button),
    error,
    h("p", { class: "hint" },
      "運営が読みます。生徒の本名や連絡先など、だれのことか分かることは書かないでください。",
      "お返事が要るときは、ご登録のメールアドレスへご連絡します。"));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = textarea.value.trim();
    error.textContent = "";
    if (!text) {
      error.textContent = "書いてから送ってください。";
      return;
    }
    if ([...text].length > FEEDBACK_MAX_CHARS) {
      error.textContent = `${FEEDBACK_MAX_CHARS} 文字までです。`;
      return;
    }
    button.disabled = true;
    try {
      await api("/feedback", { method: "POST", body: { body: text } });
      textarea.value = "";
      count.textContent = `0 / ${FEEDBACK_MAX_CHARS}`;
      toast("届きました。ありがとうございます。", "good");
    } catch (err) {
      if (err?.sessionLost || err?.switched) return;
      error.textContent = errorText(err, { who: "teacher" });
    } finally {
      button.disabled = false;
    }
  });
  return h("section", { class: "card-soft feedback" },
    h("details", null,
      h("summary", null, h("span", { class: "feedback-title" }, "ご意見・不具合を送る")),
      form));
}

/** 名簿から外す（アーカイブ）・もどす。もどすと上限を超えるならサーバーが断る（計画書 D4）。 */
async function setArchived(s, archived, button) {
  if (button) button.disabled = true;
  try {
    await api(`/students/${encodeURIComponent(s.student_id)}`, { method: "PATCH", body: { archived } });
    toast(archived ? `${s.name} さんを名簿から外しました` : `${s.name} さんを名簿にもどしました`, "good");
    renderTeacher();
  } catch (err) {
    if (button) button.disabled = false;
    toastError(archived ? "外せませんでした。" : "もどせませんでした。", err);
  }
}

/** 画面の中で確かめる小さな欄。`confirm()` はブラウザの枠を出し、手帳の見た目から浮くので使わない。 */
function inlineConfirm({ trigger, message, ok, onOk, tone = "danger" }) {
  const wrap = h("div", { class: "inline-confirm" });
  const ask = () => {
    wrap.replaceChildren(h("div", { class: "confirm-box", role: "group" },
      h("p", null, message),
      h("div", { class: "confirm-actions" },
        h("button", { class: `btn small ${tone}`, type: "button", onClick: async (e) => {
          e.currentTarget.disabled = true;
          await onOk();
          reset();
        } }, ok),
        h("button", { class: "btn ghost small", type: "button", onClick: () => { reset(); wrap.querySelector("button")?.focus(); } }, "やめる"))));
    wrap.querySelector(".confirm-actions .btn")?.focus();
  };
  const reset = () => wrap.replaceChildren(h("button", { class: "btn ghost small", type: "button", onClick: ask }, trigger));
  reset();
  return wrap;
}

async function copyText(text, input) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // http の LAN など、clipboard が使えない環境では欄を選んでコピーする。
  }
  try {
    input.focus();
    input.select();
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

/** 生徒ごとのあいことばと参加リンク。コピー、共有、作り直し。 */
function joinPanel(s) {
  const panel = h("div", { class: "join-panel" });
  const draw = () => {
    const link = joinLink(window.location.origin, s.join_code);
    const linkInput = h("input", { class: "join-link", readonly: true, value: link, "aria-label": `${s.name} さんの参加リンク`, onFocus: (e) => e.target.select() });
    const actions = h("div", { class: "join-actions" },
      h("button", { class: "btn secondary small", type: "button", onClick: async () => {
        toast(await copyText(link, linkInput)
          ? "リンクをコピーしました。保護者の方へ送ってください。"
          : "コピーできませんでした。リンクの欄を長押しして選んでください。", "good");
      } }, "リンクをコピー"),
      typeof navigator.share === "function"
        ? h("button", { class: "btn ghost small", type: "button", onClick: async () => {
          try {
            await navigator.share({ title: "Onkan 読譜手帳", text: `${s.name} さんの読譜手帳に入るリンクです。`, url: link });
          } catch {
            // 共有をやめたときも何もしない。
          }
        } }, "共有する")
        : null);
    panel.replaceChildren(
      h("div", { class: "join-code-row" },
        h("span", { class: "join-label" }, "あいことば"),
        h("span", { class: "join-code", translate: "no" }, formatJoinCode(s.join_code))),
      linkInput,
      actions,
      h("p", { class: "hint" }, "リンクを開けないときは、ようこそ画面の「あいことば」の欄に上のことばを入れても入れます。家のスマホとタブレットのように、いくつかの端末から入れます（ログインしたままにできるのは 10 台まで。それより多いと、しばらく使っていない端末から順に出ます）。"),
      inlineConfirm({
        trigger: "あいことばを作り直す",
        ok: "作り直す",
        message: "作り直すと、いまのあいことばとリンクは使えなくなり、この生徒はいま入っている端末からも出ます。新しいリンクを送り直してください。",
        onOk: async () => {
          try {
            const { student } = await api(`/students/${encodeURIComponent(s.student_id)}/join-code`, { method: "POST" });
            s.join_code = student.join_code;
            toast("あいことばを作り直しました。新しいリンクを送ってください。", "good");
            draw();
          } catch (err) {
            toastError("作り直せませんでした。", err);
          }
        }
      }));
  };
  draw();
  return panel;
}

/**
 * 生徒の手帳の「いまのステップ」とスタンプ（GET /api/v1/progress の summary。サーバーの手帳から）。
 * 読めなかったときは何も出さない。
 */
function stepSummary(summary, { compact = false } = {}) {
  if (!summary || !summary.current_step_id) return null;
  const step = STEPS.find((x) => x.id === summary.current_step_id);
  if (!step) return null;
  const toClear = Number(summary.stamps_to_clear) || STAMPS_TO_CLEAR;
  const all = Number(summary.cleared_steps) >= STEPS.length;
  // 枠は見せるだけ。読み上げは横の「スタンプ n / 3」に任せる（同じことを二度読ませない）。
  const slots = all ? null : stampSlots(Math.min(Number(summary.current_step_stamps) || 0, toClear), toClear);
  slots?.setAttribute("aria-hidden", "true");
  return h("div", { class: `sc-step${compact ? " compact" : ""}` },
    h("div", { class: "sc-step-text" },
      h("span", { class: "sc-step-no" }, all ? "読譜の道を すべてクリア" : `いまは ステップ ${step.no}`),
      all ? null : h("strong", { class: "sc-step-title" }, step.title),
      h("span", { class: "sc-step-meta" }, `クリアしたステップ ${Number(summary.cleared_steps) || 0} / ${STEPS.length}`)),
    all ? null : h("div", { class: "sc-step-stamps" },
      slots,
      h("span", { class: "sc-step-caption" }, `スタンプ ${Math.min(Number(summary.current_step_stamps) || 0, toClear)} / ${toClear}`)));
}

function studentCard(s, progress, results, assignments, summary) {
  const acc = progress?.average_accuracy || 0;
  const last = results[0];
  const weak = (progress?.weak_notes || []).map((w) => w.note).filter((n) => ALL_NOTES.includes(n)).slice(0, 4);
  return h("article", { class: "student-card", tabindex: "0", role: "button", onClick: () => renderStudentDetail(s),
    onKeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); renderStudentDetail(s); } } },
  h("div", { class: "sc-top" },
    h("span", { class: "avatar" }, Array.from(s.name || "生")[0]),
    h("div", null, h("h3", null, s.name), h("span", { class: "sc-meta" }, `${s.level}${last ? `・最後の練習 ${formatDay(last.created_at)}` : "・まだ練習なし"}`))),
  stepSummary(summary, { compact: true }),
  h("div", { class: "sc-stats" },
    stat(String(progress?.sessions || 0), "回", "練習"),
    stat(pct(acc), "%", "正解率"),
    stat(String(progress?.streak_days || 0), "日", "れんぞく")),
  weak.length ? h("div", { class: "sc-weak" }, h("span", null, "迷っている音"), noteChart(weak, { classify: () => "m-learning" })) : h("p", { class: "sc-ok" }, "目立った苦手はありません"),
  h("p", { class: "sc-hw" }, assignments.length ? `宿題 ${assignments.length} つ` : "宿題はまだありません"));
}

async function renderStudentDetail(s) {
  setScreen("teacher");
  view().replaceChildren(h("div", { class: "loading-note" }, `${s.name} さんの記録を開いています…`));
  const me = app.account;
  let progress = {};
  let summary = null;
  let results = [];
  let assignments = [];
  try {
    const [pRes, rRes, aRes] = await Promise.all([
      api(`/progress?student_id=${encodeURIComponent(s.student_id)}`),
      api(`/training-results?student_id=${encodeURIComponent(s.student_id)}`),
      api("/assignments")
    ]);
    progress = pRes.progress;
    summary = pRes.summary || null;
    results = rRes.results;
    assignments = aRes.assignments.filter((a) => a.student_id === s.student_id);
  } catch (e) {
    toastError("読み込めませんでした。", e);
  }
  if (!stillSignedIn(me)) return;
  const weak = (progress.weak_notes || []).map((w) => w.note).filter((n) => ALL_NOTES.includes(n));

  view().replaceChildren(h("div", { class: "teacher detail" },
    h("button", { class: "btn ghost back", type: "button", onClick: renderTeacher }, "← クラスへ"),
    h("header", { class: "teacher-head" },
      h("div", null, h("p", { class: "eyebrow" }, `${s.level}`), h("h1", null, `${s.name} さん`)),
      h("div", { class: "teacher-summary" },
        stat(String(progress.sessions || 0), "回", "練習"),
        stat(pct(progress.average_accuracy), "%", "平均正解率"),
        stat(secondsLabel(progress.average_reaction_ms), "秒", "1 音の速さ"),
        stat(String(progress.streak_days || 0), "日", "れんぞく"))),
    summary ? h("section", { class: "card-soft" }, sectionHead("読譜の道", ""), stepSummary(summary)) : null,
    h("div", { class: "detail-grid" },
      h("section", { class: "card-soft" }, sectionHead("正解率の移り変わり", `最近 ${Math.min(results.length, 16)} 回`), trendChart(results.slice(0, 16).reverse())),
      h("section", { class: "card-soft" }, sectionHead("迷っている音", weak.length ? `${weak.length} つ` : ""),
        weak.length ? noteChart(weak, { classify: () => "m-learning", onTap: (n) => { preloadSamples().then(() => playNote(n)); } }) : h("p", { class: "empty" }, "目立った苦手はありません。"),
        weak.length ? h("p", { class: "hint" }, "この音をふくむ範囲で宿題を出すと、苦手な音ほど多く出題されます。") : null)),
    h("section", { class: "card-soft" }, sectionHead("宿題を出す", ""), assignmentForm(s, weak)),
    h("section", null, sectionHead("出している宿題", assignments.length ? `${assignments.length} つ` : ""),
      assignments.length ? h("div", { class: "hw-grid" }, assignments.map((a) => teacherHomework(a, results))) : h("p", { class: "empty" }, "まだありません。")),
    h("section", null, sectionHead("練習の記録", ""), results.length ? historyList(results.slice(0, 10)) : h("p", { class: "empty" }, "まだ練習の記録がありません。")),
    s.archived_at
      ? h("section", { class: "card-soft" }, sectionHead("名簿", ""),
        h("p", { class: "teacher-lead" }, `${formatDay(s.archived_at)} に名簿から外しました。いまは手帳に入れません。記録は残っています。`),
        h("button", { class: "btn primary", type: "button", onClick: (e) => setArchived(s, false, e.currentTarget) }, "名簿にもどす"))
      : h("div", { class: "detail-grid" },
        h("section", { class: "card-soft" }, sectionHead("あいことば", ""), joinPanel(s)),
        h("section", { class: "card-soft" }, sectionHead("名簿", ""),
          h("p", { class: "teacher-lead" }, "練習をやめた生徒は、名簿から外せます。外すと手帳に入れなくなりますが、記録は消えません。あとで名簿にもどせます。"),
          inlineConfirm({
            trigger: "名簿から外す",
            ok: "外す",
            message: `${s.name} さんを名簿から外します。いま入っている端末からも出ます。記録は残ります。`,
            onOk: () => setArchived(s, true)
          })))));
}

function teacherHomework(a, results) {
  const done = results.filter((r) => r.assignment_id === a.assignment_id).length;
  const target = Math.max(1, Number(a.target_sessions || 1));
  const cfg = configForAssignment(a);
  return h("article", { class: `hw-card${done >= target ? " complete" : ""}` },
    h("div", { class: "hw-top" }, h("span", { class: "hw-badge" }, cfg.mode === "measure" ? "小節で読む" : "一音ずつ"),
      done >= target ? h("span", { class: "hw-done" }, "できました") : null),
    h("h3", null, a.title),
    h("p", { class: "hw-range-text" }, `${noteLabel(cfg.notes[0], labelStyle())} 〜 ${noteLabel(cfg.notes[cfg.notes.length - 1], labelStyle())}`),
    stampSlots(Math.min(done, target), target));
}

/** 譜表の 2 点でも、小さな画面では下の選択欄でも読む範囲を決められる。 */
function assignmentForm(s, weak) {
  let from = weak.length ? NATURALS[Math.max(0, NATURALS.indexOf(weak.find((n) => NATURALS.includes(n)) || "C4") - 2)] : "C4";
  let to = "G4";
  if (NATURALS.indexOf(to) < NATURALS.indexOf(from)) to = NATURALS[Math.min(NATURALS.length - 1, NATURALS.indexOf(from) + 4)];
  let choosingEnd = false;
  const picker = h("div", { class: "range-picker" });
  const summary = h("p", { class: "range-summary", role: "status" });
  const sharps = h("input", { type: "checkbox", name: "sharps", onChange: draw });
  const choices = () => NATURALS.map((note) => h("option", { value: note }, noteLabel(note, labelStyle())));
  const low = h("select", { "aria-label": "いちばん低い音", onChange: () => {
    from = low.value;
    if (NATURALS.indexOf(from) > NATURALS.indexOf(to)) to = from;
    choosingEnd = false;
    draw();
  } }, choices());
  const high = h("select", { "aria-label": "いちばん高い音", onChange: () => {
    to = high.value;
    if (NATURALS.indexOf(to) < NATURALS.indexOf(from)) from = to;
    choosingEnd = false;
    draw();
  } }, choices());
  const score = engraveInto(picker, NATURALS.map((note) => ({ note, kind: "whole" })), { barline: "none", spacing: 3.2, space: 11 });
  score.svg.setAttribute("role", "group");
  score.svg.setAttribute("aria-label", "譜面で範囲を選ぶ");
  score.notes.forEach((n) => {
    n.g.classList.add("tappable");
    n.g.setAttribute("role", "button");
    n.g.setAttribute("tabindex", "0");
    n.g.setAttribute("aria-label", noteLabel(n.note, labelStyle()));
    const pick = () => {
      // 1 音目が前の上端より高くても、その音を起点にする。2 音目は上下どちらでもよい。
      if (!choosingEnd) from = to = n.note;
      else if (NATURALS.indexOf(n.note) < NATURALS.indexOf(from)) from = n.note;
      else to = n.note;
      choosingEnd = !choosingEnd;
      draw();
    };
    n.g.addEventListener("click", pick);
    n.g.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!e.repeat) pick(); } });
  });
  function draw() {
    low.value = from;
    high.value = to;
    const notes = notesForRange(`${from}-${to}`, sharps.checked);
    for (const { g, note } of score.notes) {
      g.classList.toggle("in-range", notes.includes(note));
      g.classList.toggle("edge", note === from || note === to);
      g.setAttribute("aria-pressed", String(notes.includes(note)));
    }
    const range = from === to ? noteLabel(from, labelStyle()) : `${noteLabel(from, labelStyle())} 〜 ${noteLabel(to, labelStyle())}`;
    summary.textContent = `${range}（${notes.length} 音）　${choosingEnd ? "もう一音で範囲を広げます。" : "譜面でも 2 音を選べます。"}`;
  }
  draw();
  const form = h("form", { class: "assign-form", onSubmit: async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const submit = e.target.querySelector("button[type=submit]");
    if (submit.disabled) return;
    submit.disabled = true;
    const mode = `${fd.get("mode")}${fd.get("sharps") ? "_sharps" : ""}`;
    try {
      await api("/assignments", { method: "POST", body: {
        student_id: s.student_id,
        title: String(fd.get("title") || "").trim() || (from === to ? `${noteLabel(from)} を読む` : `${noteLabel(from)}〜${noteLabel(to)} を読む`),
        note_range: `${from}-${to}`,
        mode,
        target_sessions: Math.max(1, Math.min(14, Number(fd.get("target") || 3)))
      } });
      toast("宿題を出しました", "good");
      renderStudentDetail(s);
    } catch (err) {
      submit.disabled = false;
      toastError("出せませんでした。", err);
    }
  } },
  h("label", { class: "field" }, h("span", null, "宿題の名前"), h("input", { name: "title", placeholder: "例：線の音をすらすら" })),
  h("div", { class: "field" }, h("span", null, "読む範囲"), picker,
    h("div", { class: "range-controls" }, low, h("span", { "aria-hidden": "true" }, "〜"), high), summary),
  h("div", { class: "field-row" },
    h("div", { class: "field" }, h("span", null, "読み方"),
      h("div", { class: "segmented" },
        h("label", null, h("input", { type: "radio", name: "mode", value: "single", checked: true }), h("span", null, "一音ずつ")),
        h("label", null, h("input", { type: "radio", name: "mode", value: "measure" }), h("span", null, "小節で読む")))),
    h("label", { class: "switch" }, sharps, h("span", { class: "switch-track" }), h("span", null, "♯ もまぜる")),
    h("label", { class: "field small" }, h("span", null, "回数"), h("input", { name: "target", type: "number", min: 1, max: 14, value: 3 }))),
  h("button", { class: "btn primary", type: "submit" }, "宿題を出す"));
  return form;
}

function trendChart(results) {
  const w = 320;
  const hgt = 120;
  if (!results.length) return h("p", { class: "empty" }, "記録がたまると、ここに線が引かれます。");
  const pts = results.map((r, i) => [
    results.length === 1 ? w / 2 : 12 + (i * (w - 24)) / (results.length - 1),
    12 + (1 - Number(r.accuracy || 0)) * (hgt - 24)
  ]);
  const svg = svgEl("svg", { viewBox: `0 0 ${w} ${hgt}`, class: "trend", role: "img", "aria-label": "正解率の移り変わり" }, [
    ...[0.25, 0.5, 0.75].map((y) => svgEl("line", { x1: 0, x2: w, y1: 12 + y * (hgt - 24), y2: 12 + y * (hgt - 24), class: "trend-grid" })),
    svgEl("line", { x1: 0, x2: w, y1: 12 + 0.1 * (hgt - 24), y2: 12 + 0.1 * (hgt - 24), class: "trend-goal" }),
    svgEl("polyline", { points: pts.map((p) => p.join(",")).join(" "), class: "trend-line" }),
    ...pts.map(([x, y]) => svgEl("circle", { cx: x, cy: y, r: 3.2, class: "trend-dot" }))
  ]);
  return h("div", { class: "trend-wrap" }, svg, h("div", { class: "trend-axis" }, h("span", null, "前"), h("span", null, "点線 90%"), h("span", null, "最近")));
}

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------

function openSettings() {
  const form = $("settings-form");
  const s = app.progress.settings;
  form.keyLabels.value = s.keyLabels || "none";
  form.sound.checked = !!s.sound;
  const tuning = window.onkanPitchDetector?.getTuning?.() || { sensitivity: 50, octave: 0 };
  form.sensitivity.value = String(tuning.sensitivity);
  $("sens-out").textContent = String(tuning.sensitivity);
  form.octave.value = String(tuning.octave);
  $("mic-tuning").hidden = app.account?.role === "teacher";
  $("settings-sheet").showModal();
}

function bindChrome() {
  $("brand").addEventListener("click", () => route());
  $("open-settings").addEventListener("click", openSettings);
  $("logout").addEventListener("click", logout);
  const form = $("settings-form");
  form.addEventListener("change", () => {
    const s = app.progress.settings;
    s.keyLabels = form.keyLabels.value;
    s.names = s.keyLabels === "abc" ? "abc" : "doremi";
    s.sound = form.sound.checked;
    saveLocal();
    window.onkanPitchDetector?.setTuning?.({ sensitivity: Number(form.sensitivity.value), octave: Number(form.octave.value) });
    app.keyboard?.refreshLabels();
  });
  form.sensitivity.addEventListener("input", () => { $("sens-out").textContent = form.sensitivity.value; });
  $("mic-start").addEventListener("click", startMic);
  $("mic-screen").addEventListener("click", stopMic);
  $("mic-cancel").addEventListener("click", cancelMicCheck);
  $("mic-sheet").addEventListener("cancel", (e) => { e.preventDefault(); cancelMicCheck(); });
  window.addEventListener("keydown", pressComputerKey);
  window.addEventListener("pagehide", () => {
    app.replay?.stop();
    stopMic();
  });
  // 向きや窓の大きさが変わったら、練習中のページの譜面を置き直す（小節の割り付けは変えない）。
  // requestAnimationFrame へ回さずにその場で行う。置き直しは軽く（幅を 1 つ書くだけ）、
  // rAF は画面に出ていない間は止まるので、向きを変えた直後に古い大きさのまま残ることがある。
  window.addEventListener("resize", fitPracticeScore);
  // 文字（和文フォント）が後から届くと、数や言葉の欄の高さがわずかに変わることがある。
  document.fonts?.addEventListener?.("loadingdone", fitPracticeScore);
}

async function boot() {
  bindChrome();
  try {
    localStorage.removeItem(LEGACY_ACCOUNT_KEY);
  } catch {
    // ignore
  }
  // 開いている画面に参加リンクや設定用リンクを貼り直したとき（# だけが変わり、読み込み直さない）。
  window.addEventListener("hashchange", () => {
    const link = takeLinkFromAddress();
    if (link) openLink(link);
  });
  const restored = await restore();
  if (linkAtLoad) return openLink(linkAtLoad);
  if (restored.ok) return route();
  // セッションが無い（401）のはふつうのこと。つながらなかったときだけ伝える。
  const quiet = restored.error instanceof ApiError && restored.error.status === 401;
  renderWelcome({ notice: quiet ? "" : errorText(restored.error) });
}

boot().catch((e) => {
  console.error(e);
  toast("画面を開けませんでした。読み込み直してください。", "bad");
});
