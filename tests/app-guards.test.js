"use strict";

// app.js の守り（WP-3b で入れ、WP-4a でテストから見えるようにした）。計画書 WP-4a「やること」の最初。
//
// app.js は DOM を前提にしたモジュールなので、そのまま Node では読み込めない。守りの判定は
// ui/session.js に寄せて直接呼び、app.js がそれを正しい場所・正しい順で使っていることは、
// app.js から関数を切り出して vm の中で偽物の fetch・history と一緒に動かすか、ソースを読んで確かめる。
// 守りは次の 4 つ（計画書の優先順）。どれも、外すとこのファイルのテストが落ちることを確かめてある。
//   1. 参加リンク（#j=）と設定用リンク（#setup=）を、最初の通信より前にアドレスから消す。
//   2. 送れなかった練習結果を、送る前に取った本人の置き場へ入れ、401 ならようこそ画面へ戻す。
//   3. 401 でようこそ画面へ戻すのは、ログイン中・/auth/ 以外・keepOn401 でないときだけ。
//   4. 画面の文に、サーバーやブラウザの英語の文（.message）を差し込まない。
// WP-4b で、手帳の同期（置き場の送り直しは本人の分だけ・古い順・この練習の結果より先、写しの置き換えは
// 置き場が空のときだけ、先生は送らない）と、計測（input_counts の分け方、mic_stats の数え方）と、
// 「やめる」を画面の中で確かめることを足した。判定は ui/sync.js にあり、tests/sync.test.js が直接呼ぶ。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { extractFunction, topLevelCalls, stripComments } = require("./helpers/js-source");

const ROOT = path.join(__dirname, "..");
const APP_SOURCE = fs.readFileSync(path.join(ROOT, "app.js"), "utf8");
const loadSession = () => import(pathToFileURL(path.join(ROOT, "ui", "session.js")).href);

// 画面に出してはならない言葉（tests/session-ui.test.js と同じ）。
const TECHNICAL = /[A-Za-z]{4,}|セッション|トークン|エラーコード|サーバー|HTTP|\d{3}\b/;

/** app.js の関数を 1 つ切り出し、context の名前だけが見える vm の中で関数として返す。 */
function appFunction(name, context) {
  const source = extractFunction(APP_SOURCE, name);
  return vm.runInNewContext(`(${source})`, context, { filename: `app.js#${name}` });
}

/** app.js の一番外側の `const 名前 = 数;` の値（数だけ）。無ければ例外（名前を変えたら気づく）。 */
function appConstant(name) {
  const m = APP_SOURCE.match(new RegExp(`^const ${name} = (\\d+);`, "m"));
  if (!m) throw new Error(`app.js has no const ${name}`);
  return Number(m[1]);
}

// ---------------------------------------------------------------------------
// 1. 参加リンクと設定用リンクをアドレスから消す
// ---------------------------------------------------------------------------

test("takeLinkFromLocation returns the link and the address without it", async () => {
  const { takeLinkFromLocation } = await loadSession();
  assert.deepEqual(takeLinkFromLocation({ hash: "#j=ABCDEFGHJK", pathname: "/", search: "" }),
    { link: { kind: "join", value: "ABCDEFGHJK" }, cleanUrl: "/" });
  assert.deepEqual(takeLinkFromLocation({ hash: "#setup=tok_EN-123", pathname: "/terms.html", search: "?a=1" }),
    { link: { kind: "setup", value: "tok_EN-123" }, cleanUrl: "/terms.html?a=1" });
  // 値が空でも、#j= の形ならアドレスからは消す。
  assert.deepEqual(takeLinkFromLocation({ hash: "#j=", pathname: "/", search: "" }), { link: null, cleanUrl: "/" });
  for (const hash of ["", "#", "#view", "#join=ABC", "#x=1"]) {
    assert.equal(takeLinkFromLocation({ hash, pathname: "/", search: "" }), null, hash);
  }
  for (const hash of ["#j=ABCDEFGHJK", "#setup=secret"]) {
    const { cleanUrl } = takeLinkFromLocation({ hash, pathname: "/", search: "?q=1" });
    assert.doesNotMatch(cleanUrl, /#|ABCDEFGHJK|secret/);
  }
});

test("app.js removes the link from the address with history.replaceState", async () => {
  const { takeLinkFromLocation } = await loadSession();
  const run = (location) => {
    const replaced = [];
    const takeLinkFromAddress = appFunction("takeLinkFromAddress", {
      takeLinkFromLocation,
      window: { location },
      history: { state: { keep: 1 }, replaceState: (...args) => replaced.push(args) }
    });
    return { link: takeLinkFromAddress(), replaced };
  };

  const joined = run({ hash: "#j=ABCDEFGHJK", pathname: "/", search: "?from=line" });
  assert.deepEqual(joined.link, { kind: "join", value: "ABCDEFGHJK" });
  assert.equal(joined.replaced.length, 1, "the address is rewritten once");
  assert.deepEqual(joined.replaced[0], [{ keep: 1 }, "", "/?from=line"]);

  const setup = run({ hash: "#setup=secret-token", pathname: "/", search: "" });
  assert.equal(setup.link.kind, "setup");
  assert.deepEqual(setup.replaced[0], [{ keep: 1 }, "", "/"]);

  const plain = run({ hash: "#view", pathname: "/", search: "" });
  assert.equal(plain.link, null);
  assert.equal(plain.replaced.length, 0, "an address without a link is left alone");
});

test("app.js takes the link out of the address while loading, before boot() talks to the server", () => {
  const calls = topLevelCalls(APP_SOURCE);
  const names = calls.map((call) => call.name);
  const take = names.indexOf("takeLinkFromAddress");
  const boot = names.indexOf("boot");
  assert.ok(take >= 0, "takeLinkFromAddress() is called at the top level of app.js (while the module loads)");
  assert.ok(boot >= 0, "boot() is called at the top level of app.js");
  assert.ok(take < boot, "the link is taken out of the address before boot() runs");
  // 読み込みの間に、boot() より前に通信する文が無いこと。
  for (const name of ["api", "fetch", "restore", "openLink"]) {
    const at = names.indexOf(name);
    assert.ok(at < 0 || at > boot, `${name}() must not run at the top level before boot()`);
  }
  // boot() は読み込み時に取ったリンクを使い、アドレスを読み直さない。リンクを貼り直したとき（hashchange）も、
  // 先にアドレスから消してから開く。
  const bootSource = stripComments(extractFunction(APP_SOURCE, "boot"));
  assert.match(bootSource, /openLink\(linkAtLoad\)/);
  const hashchange = /addEventListener\("hashchange",([\s\S]*?)\}\);/.exec(bootSource);
  assert.ok(hashchange, "boot() listens for hashchange");
  const takeAt = hashchange[1].indexOf("takeLinkFromAddress()");
  const openAt = hashchange[1].indexOf("openLink(");
  assert.ok(takeAt >= 0 && openAt > takeAt, "on hashchange the link is taken out of the address before it is opened");
  assert.doesNotMatch(stripComments(APP_SOURCE), /location\.hash/, "only ui/session.js reads the hash (through window.location)");
});

// ---------------------------------------------------------------------------
// 3. 401 でようこそ画面へ戻す条件
// ---------------------------------------------------------------------------

test("shouldEndSession is true only for a 401 while signed in, outside /auth/, without keepOn401", async () => {
  const { shouldEndSession } = await loadSession();
  assert.equal(shouldEndSession({ status: 401, signedIn: true, path: "/students" }), true);
  assert.equal(shouldEndSession({ status: 401, signedIn: true, path: "/training-results", keepOn401: false }), true);
  assert.equal(shouldEndSession({ status: 401, signedIn: false, path: "/students" }), false, "not signed in");
  assert.equal(shouldEndSession({ status: 401, signedIn: true, path: "/auth/join" }), false, "a wrong join code");
  assert.equal(shouldEndSession({ status: 401, signedIn: true, path: "/auth/login" }), false, "a wrong password");
  assert.equal(shouldEndSession({ status: 401, signedIn: true, path: "/training-results", keepOn401: true }), false, "the caller cleans up");
  for (const status of [400, 403, 404, 429, 500, 0]) {
    assert.equal(shouldEndSession({ status, signedIn: true, path: "/students" }), false, String(status));
  }
});

/**
 * app.js の api() を偽物の fetch で動かす。`me` は入れ替わりを確かめるときの GET /api/v1/me の答え
 * （`{ status, account }`。既定は、いま画面に入っている人のまま）。`followed` は入れ替わりに従った回数。
 */
async function runApi({ status, payload = {}, account = { account_id: "stu_a", role: "student" }, path: route, options, me = null }) {
  const { ApiError, shouldEndSession, switchCheck, tabAccountHeaders } = await loadSession();
  const requests = [];
  const lost = [];
  const followed = [];
  const app = { account };
  const meAnswer = me || { status: 200, account };
  const respond = (code, body) => ({
    ok: code >= 200 && code < 300,
    status: code,
    json: async () => body,
    headers: { get: (name) => (name === "Retry-After" ? "30" : null) }
  });
  const context = {
    app,
    ApiError,
    shouldEndSession,
    switchCheck,
    tabAccountHeaders,
    sessionLost: (err) => lost.push(err),
    followSwitch: () => { followed.push(app.account); },
    fetch: async (url, init) => {
      requests.push({ url, init });
      // 入れ替わりを確かめる聞き直し（いま試している呼び出しそのものが /me のときは、その答え）。
      if (url === "/api/v1/me" && route !== "/me") return respond(meAnswer.status, { account: meAnswer.account });
      return respond(status, payload);
    },
    JSON,
    Number
  };
  context.switchedAway = appFunction("switchedAway", context);
  const api = appFunction("api", context);
  let error = null;
  let value = null;
  try {
    value = await api(route, options);
  } catch (err) {
    error = err;
  }
  return { requests, lost, followed, error, value, ApiError };
}

test("app.js api() sends only the cookie and returns to the welcome screen on a 401 only when it should", async () => {
  const ok = await runApi({ status: 200, payload: { students: [] }, path: "/students" });
  assert.deepEqual(ok.value, { students: [] });
  assert.equal(ok.requests[0].url, "/api/v1/students");
  assert.equal(ok.requests[0].init.credentials, "same-origin");
  for (const name of Object.keys(ok.requests[0].init.headers)) {
    assert.notEqual(name.toLowerCase(), "x-account-id", "api() must not send X-Account-Id");
  }

  const expired = await runApi({ status: 401, payload: { error: { code: "UNAUTHORIZED" } }, path: "/students" });
  assert.ok(expired.error instanceof expired.ApiError);
  assert.equal(expired.error.status, 401);
  assert.equal(expired.lost.length, 1, "a 401 while signed in returns to the welcome screen");
  assert.equal(expired.lost[0], expired.error);

  const cases = [
    { path: "/auth/join", note: "a wrong join code" },
    { path: "/auth/login", note: "a wrong password" },
    { path: "/training-results", options: { method: "POST", body: {}, keepOn401: true }, note: "keepOn401" },
    { path: "/me", account: null, note: "not signed in yet" }
  ];
  for (const item of cases) {
    const result = await runApi({ status: 401, payload: { error: { code: "UNAUTHORIZED" } }, account: item.account === undefined ? { account_id: "stu_a" } : item.account, path: item.path, options: item.options });
    assert.equal(result.error.status, 401, item.note);
    assert.equal(result.lost.length, 0, `${item.note}: stays where it is`);
  }
  const forbidden = await runApi({ status: 403, payload: { error: { code: "FORBIDDEN" } }, path: "/students" });
  assert.equal(forbidden.lost.length, 0);
  assert.equal(forbidden.error.code, "FORBIDDEN");
});

// ---------------------------------------------------------------------------
// 2. 送れなかった練習結果
// ---------------------------------------------------------------------------

test("the unsent-result decisions: who owns it, whether to keep it, and what to say", async () => {
  const { ApiError, unsentOwnerId, sendFailurePlan, unsentNotice } = await loadSession();
  assert.equal(unsentOwnerId({ account_id: "stu_a", role: "student" }), "stu_a");
  assert.equal(unsentOwnerId(null), null);
  assert.equal(unsentOwnerId({}), null);
  assert.equal(unsentOwnerId({ account_id: "" }), null);

  assert.deepEqual(sendFailurePlan(new ApiError({ status: 401, code: "UNAUTHORIZED" })), { keep: true, toWelcome: true, switched: false });
  assert.deepEqual(sendFailurePlan(new TypeError("Failed to fetch")), { keep: true, toWelcome: false, switched: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 503 })), { keep: true, toWelcome: false, switched: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 429, code: "TOO_MANY_REQUESTS" })), { keep: true, toWelcome: false, switched: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 400, code: "INVALID_REQUEST" })), { keep: false, toWelcome: false, switched: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 403, code: "FORBIDDEN" })), { keep: false, toWelcome: false, switched: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 409, code: "ACCOUNT_MISMATCH" })), { keep: true, toWelcome: false, switched: true });

  assert.match(unsentNotice(true), /のこっています/);
  assert.doesNotMatch(unsentNotice(false), /のこっています/);
  for (const text of [unsentNotice(true), unsentNotice(false)]) assert.doesNotMatch(text, TECHNICAL);
});

// ---------------------------------------------------------------------------
// 手帳の同期（WP-4b）。finishPractice・syncNotebook・unsentQueue を、本物の ui/sync.js と ui/store.js
// （localStorage は偽物）と、server/notebook.js で手帳を数える偽物のサーバーと一緒に動かす。
// 守るのは: 置き場の送り直しは本人の分だけ・古い順・この練習の結果より先、写しの置き換えは置き場が
// 空のときだけ、先生は送らない、送れなかった結果は練習した本人の置き場へ入れて写しに同じ基準で数える。
// ---------------------------------------------------------------------------

const notebooks = require("../server/notebook");
const loadSync = () => import(pathToFileURL(path.join(ROOT, "ui", "sync.js")).href);
const loadStore = () => import(pathToFileURL(path.join(ROOT, "ui", "store.js")).href);
const TODAY = "2026-12-09";
const STUDENT_A = { account_id: "stu_a", role: "student", name: "A" };
const STUDENT_B = { account_id: "stu_b", role: "student", name: "B" };

/** `full(key)` が true のキーには書けない（localStorage が一杯のときの QuotaExceededError）。 */
function fakeStorage({ full = () => false } = {}) {
  const map = new Map();
  const writes = [];
  return {
    map,
    writes,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (full(k)) throw new Error("QuotaExceededError");
      writes.push(k);
      map.set(k, String(v));
    },
    removeItem: (k) => {
      if (full(k)) throw new Error("QuotaExceededError");
      writes.push(k);
      map.delete(k);
    }
  };
}

function freshCopy(overrides = {}) {
  return {
    version: 1, steps: {}, songs: {}, note_stats: {}, stickers: {}, days: {},
    settings: { keyLabels: "abc", names: "abc", sound: false, micPreferred: true },
    ...overrides
  };
}

function practiceState(overrides = {}) {
  return {
    config: { kind: "step", stepId: "doremi" },
    total: 12, correct: 11, reactions: [900, 1100], misses: ["C4"], bestCombo: 6,
    song: null, measure: false, pages: [], page: 0, index: 0,
    noteStats: { C4: { n: 3, ok: 2, ms: 1800 }, D4: { n: 10, ok: 10, ms: 9000 } },
    inputs: { mic: 0, screen: 12, computer: 1 },
    mic: { attacks: 0, resolved: 0, unresolved: 0, clipped: 0 },
    micUsed: false,
    beganAt: 10000,
    ...overrides
  };
}

function d5Entry(id, localDay = "2026-12-07") {
  return {
    at: `${localDay}T09:00:00.000Z`,
    body: {
      client_result_id: id, kind: "step", step_id: "doremi", assignment_id: "", mode: "single_notes",
      total_questions: 10, correct_count: 10, accuracy: 1, average_reaction_ms: 800, missed_notes: [], weak_notes: [],
      local_day: localDay, note_stats: { E4: { n: 1, ok: 1, ms: 700 } }, sticker_id: "quarter-rose",
      input_counts: null, mic_stats: null, screen: null, duration_ms: null
    }
  };
}

/**
 * app.js の同期の関数を、偽物の api・偽物のサーバー・偽物の localStorage と一緒に動かす。
 * `fail(route, body)` が Error を返せばそれを投げる。`beforeAnswer(route, body)` は答える前に呼ぶ（await してよい）。
 * 端末に保存されている写しは、既定ではメモリの写し（`copy`）と同じ。`storedCopy` で別にできる（別のタブが
 * 保存した新しい写し）。`practisedBy` は練習した本人（既定は `account`）。`server` はサーバーの手帳の初め。
 */
async function syncHarness({
  account = STUDENT_A, copy = freshCopy(), storedCopy = copy, queues = {}, practice = practiceState(), practisedBy = account,
  fail = () => null, beforeAnswer = () => {}, oldServer = false, server = null, full = () => false
} = {}) {
  const session = await loadSession();
  const sync = await loadSync();
  const store = await loadStore();
  const rules = await notebooks.loadRules();
  const storage = fakeStorage({ full });
  for (const [owner, entries] of Object.entries(queues)) storage.map.set(`onkan.unsent.${owner}`, JSON.stringify(entries));
  if (storedCopy && practisedBy) storage.map.set(`onkan.v2.${practisedBy.account_id}`, JSON.stringify(storedCopy));
  // サーバーの手帳は生徒ごと。`server` は練習した本人の手帳の初め。クッキー（`cookie.id`）が誰のものかで、
  // 結果をどの生徒の分にするか・どの手帳を返すかが決まる（本物のサーバーと同じ）。既定はいま画面に入っている人。
  const books = new Map();
  if (practisedBy) books.set(practisedBy.account_id, server ? JSON.parse(JSON.stringify(server)) : null);
  // `role` が "teacher" なら、同じブラウザで先生が入ってクッキーが先生のものに替わった（WP-4b の F3）。
  const cookie = { id: account ? account.account_id : null, role: account ? account.role : null };
  const calls = [];
  const clock = fakeClock();
  const record = { sessionLost: [], results: [], feedback: [], calls, storage, switched: 0, saved: [] };
  if (practice && !("account" in practice)) practice.account = practisedBy;
  const app = { account, progress: copy, practice };
  const api = async (route, options = {}) => {
    const method = options.method || "GET";
    calls.push({ route, method, body: options.body, keepOn401: options.keepOn401, timeoutMs: options.timeoutMs });
    const error = fail(route, options.body, session.ApiError);
    await beforeAnswer(route, options.body, { app, storage, clock, cookie });
    if (error) throw error;
    if (route === "/notebook") {
      // 本物のサーバーと同じ: 先生には生徒の手帳（GET /notebook）は 403。
      if (cookie.role === "teacher") throw new session.ApiError({ status: 403, code: "FORBIDDEN" });
      const book = books.get(cookie.id);
      return { student_id: cookie.id, notebook: book ? JSON.parse(JSON.stringify(book)) : notebooks.emptyNotebook() };
    }
    if (route === "/training-results" && method === "POST") {
      const body = options.body;
      // 本物のサーバーと同じ: 先生のセッションに届いた D5 の結果は 409（F3）。生徒のセッションでは、本文の
      // student_id がクッキーの生徒と違えば、保存せずに 409（F2）。
      if (cookie.role === "teacher" && body.client_result_id) {
        throw new session.ApiError({ status: 409, code: "ACCOUNT_MISMATCH" });
      }
      if (cookie.role !== "teacher" && body.student_id !== undefined && body.student_id !== null && body.student_id !== cookie.id) {
        throw new session.ApiError({ status: 409, code: "ACCOUNT_MISMATCH" });
      }
      record.saved.push({ student: cookie.id, client_result_id: body.client_result_id || null });
      if (!body.client_result_id || oldServer) return { result: { mode: body.mode } };
      const checked = notebooks.validateResult(rules, body, new Date(`${TODAY}T03:00:00Z`), "2026-11-01T00:00:00.000Z");
      const applied = notebooks.applyResult(rules, books.get(cookie.id) || null, { ...checked, created_at: `${TODAY}T03:00:00.000Z` });
      books.set(cookie.id, applied.notebook);
      return { result: { client_result_id: body.client_result_id }, outcome: applied.outcome, notebook: JSON.parse(JSON.stringify(applied.notebook)), duplicate: false };
    }
    throw new Error(`unexpected ${method} ${route}`);
  };
  const context = {
    app, api, ApiError: session.ApiError, JSON, Number, Math, Promise,
    unsentOwnerId: session.unsentOwnerId, unsentNotice: session.unsentNotice, isAccountMismatch: session.isAccountMismatch,
    withOwner: sync.withOwner,
    shouldSendResult: sync.shouldSendResult, applyResult: sync.applyResult, applyToCopy: sync.applyToCopy,
    replaceCopy: sync.replaceCopy, ownedStickers: sync.ownedStickers, micMode: sync.micMode,
    newClientResultId: sync.newClientResultId, buildResultBody: sync.buildResultBody, isNotebookAnswer: sync.isNotebookAnswer,
    flushUnsent: sync.flushUnsent, submitResult: sync.submitResult, settleCopy: sync.settleCopy,
    SEND_TIMEOUT_MS: sync.SEND_TIMEOUT_MS, SENDING_NOTICE_MS: sync.SENDING_NOTICE_MS, SENDING_TEXT: sync.SENDING_TEXT, timeLeft: sync.timeLeft,
    SYNC_MIN_MS: appConstant("SYNC_MIN_MS"),
    syncExclusive: sync.createExclusive(null),
    unsentResults: store.unsentResults, keepUnsentResult: store.keepUnsentResult,
    removeUnsentResult: store.removeUnsentResult, saveProgress: store.saveProgress, loadProgress: store.loadProgress,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    setFeedback: (text) => record.feedback.push(text),
    todayKey: () => TODAY,
    drawSticker: () => ({ id: "eighth-sky", name: "空色の八分音符" }),
    stopMic: () => {},
    window: { onkanPitchDetector: { getCapability: () => ({ mode: "full", reason: null }) }, innerWidth: 1280, innerHeight: 800 },
    performance: { now: () => 70000 },
    sessionLost: (err, notice) => record.sessionLost.push({ err, notice }),
    accountChanged: async () => { record.switched += 1; },
    renderResult: (r) => record.results.push(r)
  };
  context.stillSignedIn = appFunction("stillSignedIn", context);
  context.sendResult = appFunction("sendResult", context);
  context.unsentQueue = appFunction("unsentQueue", context);
  context.syncNotebook = appFunction("syncNotebook", context);
  context.finishPractice = appFunction("finishPractice", context);
  const queueOf = (owner) => JSON.parse(storage.map.get(`onkan.unsent.${owner}`) || "[]");
  const savedCopy = (owner) => JSON.parse(storage.map.get(`onkan.v2.${owner}`) || "null");
  const run = async (fn) => {
    const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
    try {
      return await fn();
    } finally {
      if (had) Object.defineProperty(globalThis, "localStorage", had);
      else delete globalThis.localStorage;
    }
  };
  return {
    app, context, record, calls, storage, queueOf, savedCopy, session, sync, rules, clock, cookie,
    server: (who = practisedBy) => books.get(who.account_id) || null,
    finish: () => run(() => context.finishPractice(context.app.practice)),
    finishPractice: (pr) => run(() => context.finishPractice(pr)),
    syncNotebook: (who = account, deadline) => run(() => context.syncNotebook(who, deadline))
  };
}

const posted = (calls) => calls.filter((c) => c.route === "/training-results" && c.method === "POST");
// 送るときは、練習した生徒（置き場の持ち主）の student_id を載せる（WP-4b の F2）。置き場の本文には付けない。
const asSent = (body, owner = "stu_a") => ({ ...body, student_id: owner });

test("finishPractice sends the student's own unsent results first, oldest first, then this one, and then replaces the copy", async () => {
  const legacy = { at: "2026-12-06T09:00:00.000Z", body: { assignment_id: "", mode: "single_notes", total_questions: 12, correct_count: 9, accuracy: 0.75, average_reaction_ms: 1400, missed_notes: ["E4"], weak_notes: ["E4"] } };
  const old = d5Entry("c-old-00000001");
  const others = d5Entry("c-bob-0000001");
  const copy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } }, stickers: { "quarter-rose": 1 } });
  const t = await syncHarness({ copy, queues: { stu_a: [legacy, old], stu_b: [others] } });
  await t.finish();

  const sent = posted(t.calls);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0].body, asSent(legacy.body), "a result in the old form is sent as it is, with the owner's student_id");
  assert.deepEqual(sent[1].body, asSent(old.body), "a kept D5 result is sent exactly as it was made (same client_result_id and local_day), with the owner's student_id");
  assert.equal(sent[2].body.student_id, "stu_a", "this practice's result names who practised");
  assert.equal(sent[2].body.local_day, TODAY);
  assert.ok(notebooks.isClientResultId(sent[2].body.client_result_id));
  assert.notEqual(sent[2].body.client_result_id, old.body.client_result_id);
  assert.ok(sent.every((c) => c.keepOn401 === true), "a 401 is handled here, after the result is kept");
  assert.ok(!sent.some((c) => c.body.client_result_id === others.body.client_result_id), "another student's place is never sent");
  assert.deepEqual(t.queueOf("stu_a"), []);
  assert.deepEqual(t.queueOf("stu_b"), [others], "another student's place is not touched");

  // 置き場が空になったので、写しはサーバーの手帳そのもの（端末の設定は残す）。
  const { settings, ...notebook } = t.app.progress;
  assert.deepEqual(notebook, t.server());
  assert.deepEqual(t.app.progress, t.savedCopy("stu_a"), "app.progress becomes the copy saved on the device");
  assert.equal(settings.keyLabels, "abc");
  assert.deepEqual(t.savedCopy("stu_a").steps, t.server().steps);
  assert.equal(t.server().steps.doremi.stamps, 2, "the old D5 result and this one; the legacy one does not stamp");
  assert.equal(t.record.results.length, 1);
  assert.equal(t.record.results[0].status, "sent");
  assert.deepEqual(t.record.results[0].outcome, { stamp_earned: true, step_cleared: false, next_step_id: null, song_best: false, sticker_new: true });
  assert.equal(t.record.results[0].notebook, t.app.progress);
  // マイクを使わなかった練習は mic_stats を送らない。計測は入力手段・画面の大きさ・時間。
  assert.equal(sent[2].body.mic_stats, null);
  assert.ok(!Object.hasOwn(sent[2].body, "comparisons"));
  assert.deepEqual(sent[2].body.input_counts, { mic: 0, screen: 12, computer: 1 });
  assert.deepEqual(sent[2].body.screen, { width: 1280, height: 800 });
  assert.equal(sent[2].body.duration_ms, 60000);
  assert.deepEqual(sent[2].body.note_stats, { C4: { n: 3, ok: 2, ms: 1800 }, D4: { n: 10, ok: 10, ms: 9000 } });
});

test("when the place cannot be emptied, this result is kept after the others and counted on the device by the same rule", async () => {
  const old = d5Entry("c-old-00000001");
  const copy = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  const t = await syncHarness({ copy, queues: { stu_a: [old] }, fail: () => new TypeError("Failed to fetch") });
  await t.finish();
  assert.equal(posted(t.calls).length, 1, "only the oldest is tried; this result is not sent past it");
  const queue = t.queueOf("stu_a");
  assert.equal(queue.length, 2);
  assert.deepEqual(queue[0], old, "the order is kept");
  assert.equal(queue[1].body.local_day, TODAY);
  assert.equal(t.app.progress.steps.doremi.stamps, 3, "counted on the device (3rd stamp)");
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 3);
  const result = t.record.results[0];
  assert.equal(result.status, "kept");
  assert.equal(result.outcome.stamp_earned, true);
  assert.equal(result.outcome.step_cleared, true);
  assert.equal(result.outcome.next_step_id, "five");

  // 次に手帳を開いて送り直すとき、置いた本文のまま送る（作り直さない）。
  const later = await syncHarness({ copy: t.app.progress, queues: { stu_a: queue } });
  await later.syncNotebook();
  const resent = posted(later.calls);
  assert.deepEqual(resent.map((c) => c.body), queue.map((e) => asSent(e.body)));
  assert.equal(later.server().steps.doremi.stamps, 2, "the server counts both kept results once");
});

test("a result the server turns down (400) is not kept and does not stamp the copy", async () => {
  const copy = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  const before = JSON.parse(JSON.stringify(copy));
  const t = await syncHarness({ copy, fail: (route, body, E) => (body && body.client_result_id ? new E({ status: 400, code: "INVALID_REQUEST" }) : null) });
  await t.finish();
  assert.deepEqual(t.queueOf("stu_a"), []);
  assert.deepEqual(t.app.progress, before, "no stamp, no sticker on the device");
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_a"), "the copy is not saved");
  assert.equal(t.record.results[0].status, "rejected");
  assert.equal(t.record.results[0].outcome, null);
});

test("a 401 keeps the result for the student who practised, then returns to welcome", async () => {
  const t = await syncHarness({
    fail: (route, body, E) => (body && body.client_result_id ? new E({ status: 401, code: "UNAUTHORIZED" }) : null)
  });
  await t.finish();
  const queue = t.queueOf("stu_a");
  assert.equal(queue.length, 1);
  assert.deepEqual(asSent(queue[0].body), posted(t.calls)[0].body, "the very body that could not be sent is kept");
  assert.equal(queue[0].body.student_id, undefined, "the place keeps the body without the owner's id (it is added when sending)");
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 1, "counted in A's copy");
  assert.equal(t.record.sessionLost.length, 1);
  assert.equal(t.record.sessionLost[0].notice, t.session.unsentNotice(true));
  assert.equal(t.record.results.length, 0, "no result screen after the session ended");
});

test("if someone else signed in while sending, the result stays the practiser's, and the other person's screen and copy are left alone", async () => {
  const bCopy = freshCopy({ steps: { five: { stamps: 1, best: 1, sessions: 1 } } });
  const t = await syncHarness({
    copy: freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } }),
    fail: (route, body, E) => (body && body.client_result_id ? new E({ status: 401, code: "UNAUTHORIZED" }) : null),
    beforeAnswer: (route, body, { app }) => { app.account = STUDENT_B; app.progress = bCopy; }
  });
  await t.finish();
  assert.equal(t.queueOf("stu_a").length, 1, "kept for A");
  assert.deepEqual(t.queueOf("stu_b"), []);
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 2, "counted in A's copy");
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_b"), "B's copy is not written");
  assert.equal(t.app.progress, bCopy, "B's copy stays on the screen");
  assert.equal(t.record.sessionLost.length, 0, "B is not sent back to the welcome screen for A's 401");
  assert.equal(t.record.results.length, 0, "no result screen over B's");
});

test("if the account changed between the last answer and the result screen, nothing is sent as the new person", async () => {
  // 最後の音の 0.7 秒の間に参加リンクを貼った、など。いまのクッキーは B のもの。
  const t = await syncHarness({ account: STUDENT_B, practisedBy: STUDENT_A, queues: { stu_a: [d5Entry("c-old-00000001")] } });
  await t.finish();
  assert.deepEqual(t.calls, [], "neither A's place nor this result is sent with B's cookie");
  const queue = t.queueOf("stu_a");
  assert.equal(queue.length, 2, "this result waits in A's place, after the older one");
  assert.equal(queue[1].body.local_day, TODAY);
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 1, "counted in A's copy");
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_b"));
  assert.equal(t.record.results.length, 0);
});

// ---- WP-4b の F2: 結果を送っている間にクッキーが別の生徒に替わる -------------------------------------------
// 本物の手順（直しの確認）: 同じタブで送り直しの最中に参加リンク #j= で B が入る（app.account とクッキーが B に）、
// または別のタブで B が参加する（クッキーだけが B に。このタブの app.account は A のまま）。以前は A の結果が B の
// 分として保存され、A の写しが B の手帳になり、A の置き場が空になった。いまは本文に A の student_id が載り、
// 偽物のサーバーも本物と同じに 409 で断る。

test("F2, same tab: B joins while A's place is being resent; nothing more is saved for B, everything waits in A's place", async () => {
  const first = d5Entry("c-first-000001");
  const second = d5Entry("c-second-00001");
  const aCopy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } }, stickers: { "quarter-rose": 1 } });
  const bCopy = freshCopy({ steps: { five: { stamps: 2, best: 1, sessions: 2 } } });
  let posts = 0;
  const t = await syncHarness({
    copy: aCopy,
    queues: { stu_a: [first, second] },
    beforeAnswer: (route, body, { app, cookie }) => {
      if (route !== "/training-results") return;
      posts += 1;
      // 1 件目が届いた後、2 件目を送る前に、参加リンクで B が入った。
      if (posts === 2) { cookie.id = "stu_b"; app.account = STUDENT_B; app.progress = bCopy; }
    }
  });
  await t.finish();
  assert.deepEqual(t.record.saved, [{ student: "stu_a", client_result_id: first.body.client_result_id }], "only the first one, sent before B joined, is saved, and as A's");
  const queue = t.queueOf("stu_a");
  assert.deepEqual(queue.map((e) => e.body.client_result_id).slice(0, 1), [second.body.client_result_id], "the second one stays in A's place");
  assert.equal(queue.length, 2, "this practice's result waits in A's place too");
  assert.equal(queue[1].body.local_day, TODAY);
  assert.equal(t.server(STUDENT_B), null, "B's notebook on the server is untouched");
  assert.deepEqual(t.savedCopy("stu_a").steps, { doremi: { stamps: 2, best: 1, sessions: 2 } }, "A's copy counts this practice on the device and is not B's notebook");
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_b"), "B's copy is not written");
  assert.equal(t.app.progress, bCopy, "B's screen keeps B's copy");
  assert.equal(t.record.results.length, 0, "no result screen of A over B's screen");
  assert.equal(t.record.switched, 0, "the tab already follows B");
});

test("F2, same tab: B joins while this practice's result is being sent; it is turned down (409) and kept for A", async () => {
  const t = await syncHarness({
    beforeAnswer: (route, body, { app, cookie }) => {
      if (route === "/training-results") { cookie.id = "stu_b"; app.account = STUDENT_B; }
    }
  });
  await t.finish();
  assert.deepEqual(t.record.saved, [], "nothing is saved for B");
  assert.equal(posted(t.calls)[0].body.student_id, "stu_a");
  assert.equal(t.queueOf("stu_a").length, 1, "kept in A's place");
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 1, "counted in A's copy");
  assert.equal(t.record.results.length, 0);
});

test("F2, another tab: only the cookie becomes B's; A's result is kept for A, no outcome of B's is shown, the tab follows B", async () => {
  const aCopy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } });
  const t = await syncHarness({
    copy: aCopy,
    beforeAnswer: (route, body, { cookie }) => { cookie.id = "stu_b"; }
  });
  await t.finish();
  assert.deepEqual(t.record.saved, [], "the result is not saved as B's");
  assert.equal(t.server(STUDENT_B), null, "B's notebook is untouched");
  assert.equal(t.queueOf("stu_a").length, 1, "kept in A's place");
  assert.deepEqual(t.savedCopy("stu_a").steps, { doremi: { stamps: 2, best: 1, sessions: 2 } }, "A's copy counts it as kept, not B's notebook");
  assert.equal(t.record.results.length, 0, "no result screen with B's outcome under A's name");
  assert.equal(t.record.switched, 1, "the tab follows whoever is signed in now");
  assert.equal(t.record.sessionLost.length, 0);
});

test("F2, another tab: opening A's notebook while the cookie is B's never puts B's notebook into A's copy", async () => {
  const aCopy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } });
  const before = JSON.stringify(aCopy);
  // 置き場が空: 手帳の読み込みが B の手帳を返す。
  const empty = await syncHarness({ copy: aCopy, beforeAnswer: (route, body, { cookie }) => { cookie.id = "stu_b"; } });
  const r = await empty.syncNotebook();
  assert.equal(r.ok, false);
  assert.equal(r.switched, true);
  assert.ok(!empty.storage.writes.includes("onkan.v2.stu_a"), "A's copy is not replaced");
  assert.equal(JSON.stringify(empty.app.progress), before);
  // 置き場がある: 送り直しが 409 で止まり、置き場に残る。手帳は読みに行かない。
  const queued = await syncHarness({ copy: aCopy, queues: { stu_a: [d5Entry("c-wait-0000001")] }, beforeAnswer: (route, body, { cookie }) => { cookie.id = "stu_b"; } });
  const q = await queued.syncNotebook();
  assert.equal(q.switched, true);
  assert.equal(q.lostSession, false);
  assert.equal(queued.queueOf("stu_a").length, 1);
  assert.deepEqual(queued.calls.map((c) => c.route), ["/training-results"]);
  assert.deepEqual(queued.record.saved, []);
});

// ---- WP-4b の F3: 同じブラウザで先生が入る（生徒のタブのクッキーが先生のものに替わる） -------------------------
// 以前はサーバーが先生の D5 を 403 で断り、画面は「送り直しても通らない」と読んで置き場から捨てた（サーバーには
// 0 件）。手帳の読み込みの 403 も入れ替わりとして扱わず、A の名前のまま先生の宿題と記録を読みに行った。
const asTeacher = (cookie) => { cookie.id = "teacher_demo"; cookie.role = "teacher"; };

test("F3: a teacher signs in in the same browser while A's place is resent; it is turned down (409) and stays in A's place", async () => {
  const aCopy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } });
  const before = JSON.stringify(aCopy);
  const t = await syncHarness({ copy: aCopy, queues: { stu_a: [d5Entry("c-teach-000001")] }, beforeAnswer: (route, body, { cookie }) => asTeacher(cookie) });
  const r = await t.syncNotebook();
  assert.equal(r.ok, false);
  assert.equal(r.switched, true, "the tab follows whoever is signed in");
  assert.equal(r.lostSession, false);
  assert.equal(t.queueOf("stu_a").length, 1, "A's result stays in A's place");
  assert.deepEqual(t.record.saved, []);
  assert.equal(posted(t.calls)[0].body.student_id, "stu_a");
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_a"), "A's copy is not replaced");
  assert.equal(JSON.stringify(t.app.progress), before);
});

test("F3: a teacher signs in in the same browser while this practice's result is sent; it is kept for A and the tab follows", async () => {
  const t = await syncHarness({ beforeAnswer: (route, body, { cookie }) => asTeacher(cookie) });
  await t.finish();
  assert.deepEqual(t.record.saved, []);
  assert.equal(t.queueOf("stu_a").length, 1, "kept in A's place, not dropped like a 400");
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 1, "counted in A's copy as kept");
  assert.equal(t.record.results.length, 0, "no result screen");
  assert.equal(t.record.switched, 1);
});

test("F3: opening A's notebook when the cookie is a teacher's (403) never replaces A's copy and follows the switch", async () => {
  const aCopy = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } });
  const before = JSON.stringify(aCopy);
  const t = await syncHarness({ copy: aCopy, beforeAnswer: (route, body, { cookie }) => asTeacher(cookie) });
  const r = await t.syncNotebook();
  assert.equal(r.ok, false);
  assert.equal(r.switched, true, "a 403 on the student's own notebook means someone else is signed in");
  assert.equal(r.lostSession, false);
  assert.deepEqual(t.calls.map((c) => c.route), ["/notebook"]);
  assert.ok(!t.storage.writes.includes("onkan.v2.stu_a"));
  assert.equal(JSON.stringify(t.app.progress), before);
  // 手帳を開くとき: 入れ替わりなら宿題と記録を読まずに従う。読んだものに別の人のものが混じっていても従う。
  const home = stripComments(extractFunction(APP_SOURCE, "renderHome"));
  const switchedAt = home.indexOf("if (sync.switched)");
  assert.ok(switchedAt > 0 && switchedAt < home.indexOf('api("/assignments"'), "the switch is followed before the reads");
  const readGuard = 'if (me.role === "student" && [...(assignments || []), ...(results || [])].some((x) => x && x.student_id !== me.account_id)) {';
  const guardAt = home.indexOf(readGuard);
  assert.ok(guardAt > 0, "the reads are checked for someone else's data");
  assert.match(home.slice(guardAt + readGuard.length), /^\s*await accountChanged\(\);\s*return;\s*\}/);
  assert.ok(home.indexOf("x.student_id !== me.account_id") < home.indexOf("const p = app.progress"), "checked before anything is drawn");
});

test("C2: a queued body that names another student is still sent as the owner's", async () => {
  const legacy = { at: "2026-12-07T09:00:00.000Z", body: { student_id: "stu_b", mode: "single_notes", total_questions: 10, correct_count: 9, accuracy: 0.9 } };
  const stray = d5Entry("c-stray-000001");
  stray.body.student_id = "stu_b";
  const t = await syncHarness({ queues: { stu_a: [legacy, stray] } });
  await t.finish();
  const sent = posted(t.calls);
  assert.equal(sent.length, 3);
  for (const call of sent) assert.equal(call.body.student_id, "stu_a", "the owner's id always wins");
  assert.deepEqual(t.record.saved.map((x) => x.student), ["stu_a", "stu_a", "stu_a"]);
  assert.equal(t.queueOf("stu_a").length, 0);
});

test("accountChanged follows whoever is signed in now, or goes to welcome, and says why", async () => {
  const session = await loadSession();
  // `viewer` はこのタブで見ていた人、`now` は入れ替わった後にいる人（restore が入れる）。
  const run = async (restored, { viewer = STUDENT_A, now = STUDENT_B } = {}) => {
    const record = { cleared: 0, routed: 0, toasts: [], welcome: [] };
    const app = { account: viewer };
    const context = {
      app, ApiError: session.ApiError, errorText: session.errorText, accountSwitchedNotice: session.accountSwitchedNotice,
      clearAccount: () => { record.cleared += 1; app.account = null; },
      restore: async () => { if (restored.ok) app.account = now; return restored; },
      route: async () => { record.routed += 1; },
      toast: (text) => record.toasts.push(text),
      renderWelcome: (opts) => record.welcome.push(opts)
    };
    await appFunction("accountChanged", context)();
    return record;
  };
  const followed = await run({ ok: true });
  assert.deepEqual(followed, { cleared: 1, routed: 1, toasts: [session.accountSwitchedNotice(true)], welcome: [] });
  const out = await run({ ok: false, error: new session.ApiError({ status: 401, code: "UNAUTHORIZED" }) });
  assert.equal(out.cleared, 1);
  assert.equal(out.routed, 0);
  assert.equal(out.welcome[0].notice, session.accountSwitchedNotice(false));
  assert.equal(out.welcome[0].tab, "student");
  // F4: 先生のタブだったなら、先生向けの言葉（ひらがなの生徒向けの文にしない）。
  const teacher = { account_id: "teacher_demo", role: "teacher", name: "デモ先生" };
  const fromTeacher = await run({ ok: true }, { viewer: teacher, now: STUDENT_A });
  assert.deepEqual(fromTeacher.toasts, [session.accountSwitchedNotice(true, { viewer: "teacher", now: "student" })]);
  assert.match(fromTeacher.toasts[0], /先生のノートに戻るには、ログインし直してください/);
  // F5: 先生のタブで、別のタブにほかの先生が入った。「生徒として入った」とは言わない（A13）。
  const otherTeacher = { account_id: "tch_b", role: "teacher", name: "先生B" };
  const teacherToTeacher = await run({ ok: true }, { viewer: teacher, now: otherTeacher });
  assert.deepEqual(teacherToTeacher.toasts, [session.accountSwitchedNotice(true, { viewer: "teacher", now: "teacher" })]);
  assert.match(teacherToTeacher.toasts[0], /ほかの先生として入った/);
  assert.doesNotMatch(teacherToTeacher.toasts[0], /生徒として入った/);
  const teacherOut = await run({ ok: false, error: new session.ApiError({ status: 401, code: "UNAUTHORIZED" }) }, { viewer: teacher });
  assert.equal(teacherOut.welcome[0].tab, "teacher");
  assert.equal(teacherOut.welcome[0].notice, session.accountSwitchedNotice(false, { viewer: "teacher" }));
  // 手帳を開くときの入れ替わりも、同じ所へ。
  const home = stripComments(extractFunction(APP_SOURCE, "renderHome"));
  assert.match(home, /if \(sync\.switched\) \{\s*await accountChanged\(\);\s*return;\s*\}/);
});

// ---- WP-4b の F4: 先生のノートを開いたまま、別のタブで生徒が入る（先生のタブのクッキーが生徒のものになる） --------
// 以前は、生徒のカードを開くと入った生徒の記録が別の生徒の名前の下に出て、クラスの一覧は「まだ生徒がいません」と
// 「読み込めませんでした」になり、書き込みは決まり文句の 403 の言葉を出して、見出しは先生のままだった。

const TEACHER = { account_id: "teacher_demo", role: "teacher", name: "デモ先生", plan: "beta", student_limit: 30 };

/**
 * 先生のタブ。本物の api()・switchedAway・stillSignedIn・toastError を、クッキーが `cookie.role` の人のものである
 * 偽物のサーバーと動かす。`followSwitch` は本物の accountChanged と同じく、最初に（同期的に）app.account を消す。
 */
async function teacherTab({ cookie = { ...STUDENT_A }, realForbidden = false } = {}) {
  const session = await loadSession();
  const app = { account: TEACHER };
  const record = { followed: 0, toasts: [], drawn: [], requests: [] };
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } });
  const forbidden = () => answer(403, { error: { code: "FORBIDDEN" } });
  const server = (url, init = {}) => {
    const u = new URL(url, "http://localhost");
    const route = u.pathname.replace("/api/v1", "");
    const asked = u.searchParams.get("student_id");
    if (route === "/me") return answer(200, { account: cookie });
    if (realForbidden) return forbidden();
    if (cookie.role === "teacher") return answer(200, { students: [], assignments: [], results: [], progress: {}, summary: null });
    // 生徒のクッキー: 本物のサーバーと同じ（F4 の直しの後）。
    if (route === "/students" || (init.method && init.method !== "GET")) return forbidden();
    if ((route === "/progress" || route === "/training-results") && asked && asked !== cookie.account_id) {
      return answer(409, { error: { code: "ACCOUNT_MISMATCH" } });
    }
    if (route === "/assignments") return answer(200, { assignments: [{ assignment_id: "as_a", student_id: cookie.account_id }] });
    return answer(200, { results: [{ student_id: cookie.account_id }], progress: { total_sessions: 9 }, summary: null, student_id: cookie.account_id });
  };
  const context = {
    app, ApiError: session.ApiError, shouldEndSession: session.shouldEndSession, switchCheck: session.switchCheck,
    tabAccountHeaders: session.tabAccountHeaders,
    errorText: session.errorText, JSON, Number, Promise, URL, encodeURIComponent,
    sessionLost: () => {},
    followSwitch: () => { record.followed += 1; app.account = null; },
    followingSwitch: null,
    fetch: async (url, init) => { record.requests.push(`${init?.method || "GET"} ${url}`); return server(url, init); },
    toast: (text) => record.toasts.push(text),
    h: (tag, attrs, ...kids) => ({ tag, attrs, kids }),
    view: () => ({ replaceChildren: (...nodes) => record.drawn.push(nodes) }),
    setScreen: () => {}
  };
  context.switchedAway = appFunction("switchedAway", context);
  context.api = appFunction("api", context);
  context.stillSignedIn = appFunction("stillSignedIn", context);
  context.toastError = appFunction("toastError", context);
  context.renderStudentDetail = appFunction("renderStudentDetail", context);
  context.renderTeacher = appFunction("renderTeacher", context);
  return { app, record, context, session };
}

test("F4: a teacher's tab whose cookie became a student's never shows that student's records under another student's name", async () => {
  const t = await teacherTab();
  await t.context.renderStudentDetail({ student_id: "stu_b", name: "ためし生徒B" });
  assert.equal(t.record.drawn.length, 1, "only the loading note; the card of B is never drawn with A's records");
  assert.equal(t.record.followed, 1, "the tab follows whoever is signed in now");
  assert.deepEqual(t.record.toasts, [], "no 'could not read' message over the switch");
});

test("F4: the class list on such a tab follows the switch instead of saying there are no students", async () => {
  const t = await teacherTab();
  await t.context.renderTeacher();
  assert.equal(t.record.drawn.length, 1, "the empty class is never drawn");
  assert.equal(t.record.followed, 1);
  assert.deepEqual(t.record.toasts, []);
  assert.ok(t.record.requests.includes("GET /api/v1/me"), "the 403 is checked against who is signed in now");
});

test("F4: a write on such a tab (403) follows the switch and says nothing of its own", async () => {
  const t = await teacherTab();
  let error = null;
  try {
    await t.context.api("/assignments", { method: "POST", body: { student_id: "stu_b", title: "x" } });
  } catch (err) {
    error = err;
  }
  assert.equal(error.status, 403);
  assert.equal(error.switched, true);
  assert.equal(t.record.followed, 1);
  t.context.toastError("出せませんでした。", error);
  assert.deepEqual(t.record.toasts, []);
});

test("F4: a real 403 on a teacher's tab (still the same teacher) is not a switch and keeps its words", async () => {
  const t = await teacherTab({ cookie: { ...TEACHER }, realForbidden: true });
  let error = null;
  try {
    await t.context.api("/students/stu_x", { method: "PATCH", body: { archived: true } });
  } catch (err) {
    error = err;
  }
  assert.equal(error.status, 403);
  assert.equal(error.switched, undefined);
  assert.equal(t.record.followed, 0);
  assert.equal(t.app.account, TEACHER);
  t.context.toastError("外せませんでした。", error);
  assert.deepEqual(t.record.toasts, [`外せませんでした。${t.session.errorText(error, { who: "teacher" })}`]);
});

test("F4: which failures are switches (409 anywhere, a teacher's 403 only after asking /me)", async () => {
  const conflict = { error: { code: "ACCOUNT_MISMATCH" } };
  const fromStudent = await runApi({ status: 409, payload: conflict, path: "/progress?student_id=stu_b" });
  assert.equal(fromStudent.error.switched, true, "409 on a student's tab");
  assert.equal(fromStudent.followed.length, 1);
  assert.ok(!fromStudent.requests.some((r) => r.url === "/api/v1/me"), "a 409 needs no asking");
  const fromTeacher = await runApi({ status: 409, payload: conflict, account: TEACHER, path: "/progress?student_id=stu_b" });
  assert.equal(fromTeacher.error.switched, true, "409 on a teacher's tab");
  // 先生のタブの 403: /me で別の人なら入れ替わり、同じ先生なら本物の 403。
  const forbidden = { error: { code: "FORBIDDEN" } };
  const switched = await runApi({ status: 403, payload: forbidden, account: TEACHER, path: "/students", me: { status: 200, account: STUDENT_A } });
  assert.equal(switched.error.switched, true);
  assert.equal(switched.followed.length, 1);
  const signedOut = await runApi({ status: 403, payload: forbidden, account: TEACHER, path: "/students", me: { status: 401, account: null } });
  assert.equal(signedOut.error.switched, true, "nobody is signed in any more");
  const real = await runApi({ status: 403, payload: forbidden, account: TEACHER, path: "/students" });
  assert.equal(real.error.switched, undefined);
  assert.equal(real.followed.length, 0);
  // 聞き直さないもの: 生徒のタブの 403、先生の上限（STUDENT_LIMIT_REACHED）、ほかの Origin。
  for (const [account, code] of [[STUDENT_A, "FORBIDDEN"], [TEACHER, "STUDENT_LIMIT_REACHED"], [TEACHER, "FORBIDDEN_ORIGIN"]]) {
    const r = await runApi({ status: 403, payload: { error: { code } }, account, path: "/students", me: { status: 200, account: STUDENT_B } });
    assert.equal(r.error.switched, undefined, `${account.role} ${code}`);
    assert.ok(!r.requests.some((q) => q.url === "/api/v1/me"), `${account.role} ${code}: no asking`);
  }
  // 結果の送信と手帳の読み込み（keepOn401）は、置き場に残すかどうかを自分で決めるので、ここでは従わない。
  const kept = await runApi({ status: 409, payload: conflict, path: "/training-results", options: { method: "POST", body: {}, keepOn401: true } });
  assert.equal(kept.error.switched, undefined);
  assert.equal(kept.followed.length, 0);
});

test("F4: following a switch happens once even when several reads fail together", async () => {
  let calls = 0;
  let release;
  const context = { accountChanged: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } };
  const source = `let followingSwitch = null;\n${extractFunction(APP_SOURCE, "followSwitch")}\n({ followSwitch, state: () => followingSwitch })`;
  const { followSwitch, state } = vm.runInNewContext(source, context);
  const first = followSwitch();
  followSwitch();
  followSwitch();
  assert.equal(calls, 1);
  assert.ok(state());
  release();
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state(), null, "a later switch can be followed again");
  followSwitch();
  assert.equal(calls, 2);
});

// ---- WP-4b の F5: 先生 A のタブを開いたまま、別のタブで先生 B が入る（A のタブのクッキーが B のものになる） --------
// 403 も student_id のくい違いも起きないので、F4 の守りでは気づけなかった。以前は A のタブのクラスの一覧に B の生徒が
// 出て、生徒の追加・宿題・名簿から外す・あいことばの作り直しが B のクラスに効いた。いまはタブが自分を名乗り
// （X-Onkan-Account）、サーバーはクッキーの本人と違えば何もせずに 409 で断る。

const TEACHER_B = { account_id: "tch_b", role: "teacher", name: "先生B", plan: "beta", student_limit: 30 };

test("F5: api() tells the server who this tab is, except when signing in, asking /me, /health and error reports", async () => {
  const { TAB_ACCOUNT_HEADER } = await loadSession();
  assert.equal(TAB_ACCOUNT_HEADER, "X-Onkan-Account", "not X-Account-Id, which is never sent nor read");
  const named = (r) => r.requests[0].init.headers[TAB_ACCOUNT_HEADER];
  for (const route of ["/students", "/assignments", "/progress?student_id=stu_b", "/students/stu_b/join-code", "/notebook", "/training-results"]) {
    const r = await runApi({ status: 200, payload: {}, account: TEACHER, path: route, options: route.endsWith("join-code") ? { method: "POST" } : undefined });
    assert.equal(named(r), "teacher_demo", route);
  }
  const fromStudent = await runApi({ status: 200, payload: {}, account: STUDENT_A, path: "/training-results", options: { method: "POST", body: {}, keepOn401: true } });
  assert.equal(named(fromStudent), STUDENT_A.account_id, "the result's send names the student too");
  for (const route of ["/auth/login", "/auth/join", "/auth/setup", "/auth/logout", "/auth/demo-login", "/me", "/health", "/client-errors"]) {
    const r = await runApi({ status: 200, payload: {}, account: TEACHER, path: route });
    assert.equal(named(r), undefined, route);
  }
  const signedOut = await runApi({ status: 200, payload: {}, account: null, path: "/students" });
  assert.equal(named(signedOut), undefined, "nobody to name before signing in");
});

/**
 * 先生 A のタブ。クッキーは先生 B のもの。偽物のサーバーは本物と同じく、名乗り（X-Onkan-Account）がクッキーの本人と
 * 違えば 409 で断り、名乗りが無ければ B として動く（F5 の直しの前のサーバーと同じ）。B のクラスを `state` に持つ。
 */
async function otherTeacherTab() {
  const session = await loadSession();
  const app = { account: TEACHER };
  const cookie = TEACHER_B;
  const record = { followed: 0, toasts: [], drawn: [], requests: [] };
  const state = {
    students: [{ student_id: "stu_tb", name: "先生Bの生徒", level: "初級", join_code: "BCODEBCODE", archived_at: null }],
    assignments: []
  };
  const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } });
  const server = (url, init = {}) => {
    const u = new URL(url, "http://localhost");
    const route = u.pathname.replace("/api/v1", "");
    const method = init.method || "GET";
    if (route === "/me") return answer(200, { account: cookie });
    const claimed = (init.headers || {})[session.TAB_ACCOUNT_HEADER];
    if (claimed !== undefined && claimed !== cookie.account_id) return answer(409, { error: { code: "ACCOUNT_MISMATCH" } });
    const body = init.body ? JSON.parse(init.body) : {};
    const parts = route.split("/").filter(Boolean);
    if (route === "/students" && method === "GET") return answer(200, { students: structuredClone(state.students) });
    if (route === "/assignments" && method === "GET") return answer(200, { assignments: structuredClone(state.assignments) });
    if (route === "/students" && method === "POST") {
      const student = { student_id: "stu_new", name: body.name, level: body.level, join_code: "NEWCODENEW", archived_at: null };
      state.students.push(student);
      return answer(201, { student });
    }
    if (route === "/assignments" && method === "POST") {
      state.assignments.push({ assignment_id: "asn_new", ...body });
      return answer(201, { assignment: state.assignments.at(-1) });
    }
    if (parts[0] === "students" && parts.length === 2 && method === "PATCH") {
      const s = state.students.find((x) => x.student_id === parts[1]);
      s.archived_at = body.archived ? "2026-12-10T00:00:00.000Z" : null;
      return answer(200, { student: s });
    }
    if (parts[0] === "students" && parts[2] === "join-code" && method === "POST") {
      const s = state.students.find((x) => x.student_id === parts[1]);
      s.join_code = "REMADEREMA";
      return answer(200, { student: s });
    }
    return answer(200, { results: [], progress: { total_sessions: 0 }, summary: null, student_id: u.searchParams.get("student_id") });
  };
  const context = {
    app, ApiError: session.ApiError, shouldEndSession: session.shouldEndSession, switchCheck: session.switchCheck,
    tabAccountHeaders: session.tabAccountHeaders,
    errorText: session.errorText, JSON, Number, Promise, URL, encodeURIComponent,
    sessionLost: () => {},
    followSwitch: () => { record.followed += 1; app.account = null; },
    followingSwitch: null,
    fetch: async (url, init) => { record.requests.push(`${init?.method || "GET"} ${url}`); return server(url, init); },
    toast: (text) => record.toasts.push(text),
    h: (tag, attrs, ...kids) => ({ tag, attrs, kids }),
    view: () => ({ replaceChildren: (...nodes) => record.drawn.push(nodes) }),
    setScreen: () => {}
  };
  context.switchedAway = appFunction("switchedAway", context);
  context.api = appFunction("api", context);
  context.stillSignedIn = appFunction("stillSignedIn", context);
  context.toastError = appFunction("toastError", context);
  context.renderTeacher = appFunction("renderTeacher", context);
  context.renderStudentDetail = appFunction("renderStudentDetail", context);
  return { app, record, context, session, state, snapshot: () => JSON.stringify(state) };
}

test("F5: on a teacher's tab whose cookie became another teacher's, the class list shows nothing of that class and follows the switch", async () => {
  const t = await otherTeacherTab();
  await t.context.renderTeacher();
  assert.equal(t.record.drawn.length, 1, "only the loading note; B's students are never drawn under A's heading");
  assert.equal(t.record.followed, 1);
  assert.deepEqual(t.record.toasts, []);
  const card = await otherTeacherTab();
  await card.context.renderStudentDetail({ student_id: "stu_tb", name: "先生Bの生徒" });
  assert.equal(card.record.drawn.length, 1, "B's student's records are never drawn on A's tab");
  assert.equal(card.record.followed, 1);
});

test("F5: adding a student, homework, taking off the list and a new join code on such a tab change nothing and follow the switch", async () => {
  const writes = [
    ["/students", { method: "POST", body: { name: "Aのタブから足した生徒", level: "初級" } }],
    ["/assignments", { method: "POST", body: { student_id: "stu_tb", title: "Aのタブの宿題", mode: "single" } }],
    ["/students/stu_tb", { method: "PATCH", body: { archived: true } }],
    ["/students/stu_tb/join-code", { method: "POST" }]
  ];
  for (const [route, options] of writes) {
    const t = await otherTeacherTab();
    const before = t.snapshot();
    let error = null;
    try {
      await t.context.api(route, options);
    } catch (err) {
      error = err;
    }
    assert.ok(error, `${options.method} ${route} is turned down`);
    assert.equal(error.status, 409, route);
    assert.equal(error.switched, true, route);
    assert.equal(t.record.followed, 1, route);
    assert.equal(t.snapshot(), before, `${options.method} ${route}: B's class did not change`);
    t.context.toastError("できませんでした。", error);
    assert.deepEqual(t.record.toasts, [], `${route}: no words of its own over the switch`);
  }
});

test("toastError says nothing for an error that already went back to the welcome screen (P7)", async () => {
  const session = await loadSession();
  const toasts = [];
  const toastError = appFunction("toastError", {
    app: { account: TEACHER }, errorText: session.errorText, toast: (text) => toasts.push(text), followingSwitch: null
  });
  const lost = new session.ApiError({ status: 401, code: "UNAUTHORIZED" });
  lost.sessionLost = true;
  toastError("読み込めませんでした。", lost);
  assert.deepEqual(toasts, [], "the welcome screen already says why");
  toastError("読み込めませんでした。", new session.ApiError({ status: 500, code: "" }));
  assert.equal(toasts.length, 1, "other failures still say so");
});

test("O6: when waiting for another tab's turn leaves too little time, the notebook neither resends nor reads, and says to try later", async () => {
  const session = await loadSession();
  const mine = d5Entry("c-mine-0000001");
  // 順番が来たときに締め切りまで 1 秒も無い: 送り直しも手帳の読み込みもしない（残り数ミリ秒で打ち切らない）。
  const late = await syncHarness({ queues: { stu_a: [mine] } });
  const r = await late.syncNotebook(undefined, Date.now() + 200);
  assert.equal(r.busy, true);
  assert.equal(r.ok, false);
  assert.deepEqual(late.calls, []);
  assert.equal(late.queueOf("stu_a").length, 1, "the kept result stays for the next time");
  // 順番が来ないまま締め切りを過ぎた（TimeoutError）。
  const waited = await syncHarness();
  waited.context.syncExclusive = async () => { const e = new Error("turn"); e.name = "TimeoutError"; throw e; };
  const w = await waited.syncNotebook();
  assert.equal(w.busy, true);
  assert.equal(w.switched, false);
  // 時間があれば今までどおり。
  const plenty = await syncHarness();
  const p = await plenty.syncNotebook();
  assert.equal(p.ok, true);
  assert.ok(!p.busy);
  // つながらないのは busy ではない（「インターネットを たしかめてね」のまま）。
  const offline = await syncHarness({ queues: { stu_a: [mine] }, fail: () => new TypeError("Failed to fetch") });
  assert.ok(!(await offline.syncNotebook()).busy);
  // 手帳の読み込みの 409（タブの名乗りとクッキーが違う。F5）は入れ替わり。
  const switched = await syncHarness({ fail: (route, body, E) => (route === "/notebook" ? new E({ status: 409, code: "ACCOUNT_MISMATCH" }) : null) });
  assert.equal((await switched.syncNotebook()).switched, true);
  // 手帳を開く画面は、待ち切ったら宿題と記録を読みに行かず、待ち切ったことを言う。
  const home = stripComments(extractFunction(APP_SOURCE, "renderHome"));
  assert.match(home, /if \(sync\.busy\) \{\s*toast\(NOTEBOOK_BUSY_TEXT, "bad"\);\s*\} else \{\s*try \{\s*\[\{ assignments \}, \{ results \}\] = await Promise\.all/);
  assert.doesNotMatch(session.NOTEBOOK_BUSY_TEXT, /インターネット|つながり/);
});

// renderHome の頭（手帳の同期から、宿題と記録を読み終えるまで）を vm の中で動かす。描く部分は切り落とす。
function renderHomeHead(context) {
  const source = extractFunction(APP_SOURCE, "renderHome");
  const cut = source.indexOf("  const p = app.progress;");
  if (cut < 0) throw new Error("renderHome no longer reads app.progress where the test expects");
  return vm.runInNewContext(`(${source.slice(0, cut)}  return { assignments, results };
})`, context, { filename: "app.js#renderHome" });
}

test("A9: when the notebook read fails with 5xx, homework and records are still read and 'try later' is not shown", async () => {
  const session = await loadSession();
  const sync = await loadSync();
  for (const status of [500, 502, 503]) {
    // 本物の syncNotebook: 手帳の読み込みが 5xx でも、それは「順番待ちで時間が無い」（busy）ではない。
    const t = await syncHarness({ fail: (route, body, E) => (route === "/notebook" ? new E({ status, code: "INTERNAL_ERROR" }) : null) });
    const synced = await t.syncNotebook(undefined, Date.now() + sync.SEND_TIMEOUT_MS);
    assert.equal(synced.ok, false, `${status}`);
    assert.ok(!synced.busy, `a ${status} is not 'busy'`);
    assert.ok(!synced.switched, `a ${status} is not a switch`);
    assert.ok(!synced.lostSession, `a ${status} does not end the session`);

    // その答えを受けた renderHome は、宿題と記録を読みに行き、「すこし おいてから」を出さない。
    const toasts = [];
    const reads = [];
    const me = STUDENT_A;
    const context = {
      app: { account: me }, Date, Promise, SEND_TIMEOUT_MS: sync.SEND_TIMEOUT_MS, timeLeft: sync.timeLeft,
      NOTEBOOK_BUSY_TEXT: session.NOTEBOOK_BUSY_TEXT,
      setScreen: () => {}, h: () => ({}), view: () => ({ replaceChildren: () => {} }),
      syncNotebook: async () => synced,
      stillSignedIn: (who) => who === me,
      sessionLost: () => { throw new Error("must not go back to welcome"); },
      accountChanged: async () => { throw new Error("must not follow a switch"); },
      toast: (text) => toasts.push(text),
      toastError: (text) => toasts.push(text),
      api: async (route, options = {}) => {
        reads.push({ route, timeoutMs: options.timeoutMs });
        if (route === "/assignments") return { assignments: [{ id: "a1", student_id: me.account_id }] };
        if (route === "/training-results") return { results: [{ id: "r1", student_id: me.account_id }] };
        throw new Error(`unexpected ${route}`);
      }
    };
    const head = await renderHomeHead(context)();
    assert.deepEqual(reads.map((r) => r.route).sort(), ["/assignments", "/training-results"], `${status}: homework and records are read`);
    for (const r of reads) assert.ok(r.timeoutMs >= 1 && r.timeoutMs <= sync.SEND_TIMEOUT_MS, "inside the one deadline");
    assert.ok(!toasts.includes(session.NOTEBOOK_BUSY_TEXT), `${status}: 'try later' is not shown`);
    assert.deepEqual(head.assignments.map((a) => a.id), ["a1"]);
    assert.deepEqual(head.results.map((r) => r.id), ["r1"]);
  }

  // 対照: 本当に順番待ちで時間が無かったときは、読みに行かずに「すこし おいてから」を出す。
  const toasts = [];
  const reads = [];
  const busyContext = {
    app: { account: STUDENT_A }, Date, Promise, SEND_TIMEOUT_MS: sync.SEND_TIMEOUT_MS, timeLeft: sync.timeLeft,
    NOTEBOOK_BUSY_TEXT: session.NOTEBOOK_BUSY_TEXT,
    setScreen: () => {}, h: () => ({}), view: () => ({ replaceChildren: () => {} }),
    syncNotebook: async () => ({ ok: false, busy: true }),
    stillSignedIn: () => true, sessionLost: () => {}, accountChanged: async () => {},
    toast: (text) => toasts.push(text), toastError: (text) => toasts.push(text),
    api: async (route) => { reads.push(route); return {}; }
  };
  await renderHomeHead(busyContext)();
  assert.deepEqual(reads, []);
  assert.deepEqual(toasts, [session.NOTEBOOK_BUSY_TEXT]);
});

test("a teacher's trial result screen is not drawn over another screen", async () => {
  // F1e: 先生の試しの練習でも、結果画面の前に練習がまだ app.practice かを確かめる。
  const t = await syncHarness({ account: { account_id: "tch_a", role: "teacher", name: "T" } });
  const pr = t.app.practice;
  t.app.practice = null;
  await t.finishPractice(pr);
  assert.equal(t.record.results.length, 0);
  assert.deepEqual(t.calls, []);
});

test("the result screen is not drawn over another screen (a link pasted while sending)", async () => {
  const t = await syncHarness({ beforeAnswer: (route, body, { app }) => { app.practice = null; } });
  await t.finish();
  assert.equal(posted(t.calls).length, 1, "the result is still sent");
  assert.equal(t.server().steps.doremi.stamps, 1);
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 1);
  assert.equal(t.record.results.length, 0);
});

test("sent, but a result was kept meanwhile (another tab): the copy is not replaced, and this result is counted on the device", async () => {
  const copy = freshCopy();
  const t = await syncHarness({
    copy,
    beforeAnswer: (route, body, { storage }) => {
      if (body && body.client_result_id && !body.client_result_id.startsWith("c-tab")) {
        storage.setItem("onkan.unsent.stu_a", JSON.stringify([d5Entry("c-tab-00000001", TODAY)]));
      }
    }
  });
  await t.finish();
  assert.equal(t.record.results[0].status, "sent");
  assert.equal(t.queueOf("stu_a").length, 1);
  assert.equal(t.app.progress.steps.doremi.stamps, 1, "counted on the device, not replaced by the server's notebook");
  assert.equal(t.app.progress.stickers["eighth-sky"], 1);
});

test("a teacher's trial practice is not sent, not kept, and leaves the copy alone", async () => {
  const copy = freshCopy();
  const before = JSON.stringify(copy);
  const t = await syncHarness({ account: { account_id: "tch_a", role: "teacher", name: "T" }, copy, queues: { tch_a: [d5Entry("c-tch-00000001")] } });
  await t.finish();
  assert.deepEqual(t.calls, [], "nothing is sent, not even an old place");
  assert.deepEqual(t.storage.writes, [], "nothing is kept or saved on the device");
  assert.equal(JSON.stringify(copy), before);
  assert.equal(t.app.progress, copy);
  assert.equal(t.record.results[0].status, "trial");
  assert.equal(t.record.results[0].outcome.stamp_earned, true, "the result screen still shows what the rule would give");
});

test("a practice with the microphone sends mic_stats with the detector's mode", async () => {
  const t = await syncHarness({ practice: practiceState({ micUsed: true, mic: { attacks: 5, resolved: 4, unresolved: 1, clipped: 0 }, inputs: { mic: 4, screen: 8, computer: 0 } }) });
  await t.finish();
  const body = posted(t.calls)[0].body;
  assert.deepEqual(body.mic_stats, { mode: "full", attacks: 5, resolved: 4, unresolved: 1, clipped: 0 });
  assert.deepEqual(body.input_counts, { mic: 4, screen: 8, computer: 0 });
});

test("opening the notebook resends only the student's own place, then replaces the copy, never while results remain", async () => {
  const mine = d5Entry("c-mine-0000001");
  const others = d5Entry("c-bob-0000001");
  const ok = await syncHarness({ queues: { stu_a: [mine], stu_b: [others] } });
  assert.equal((await ok.syncNotebook()).ok, true);
  assert.deepEqual(ok.calls.map((c) => `${c.method} ${c.route}`), ["POST /training-results", "GET /notebook"], "resend first, then read");
  assert.deepEqual(posted(ok.calls)[0].body, asSent(mine.body));
  assert.deepEqual(ok.queueOf("stu_b"), [others]);
  const { settings, ...notebook } = ok.app.progress;
  assert.deepEqual(notebook, ok.server());
  assert.equal(settings.keyLabels, "abc");
  assert.deepEqual(ok.savedCopy("stu_a").steps, ok.server().steps);

  // つながらない: 読みに行かず、写しはそのまま。
  const copy = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  const before = JSON.stringify(copy);
  const offline = await syncHarness({ copy, queues: { stu_a: [mine] }, fail: () => new TypeError("Failed to fetch") });
  const r = await offline.syncNotebook();
  assert.equal(r.ok, false);
  assert.equal(r.lostSession, false);
  assert.deepEqual(offline.calls.map((c) => c.route), ["/training-results"]);
  assert.equal(JSON.stringify(copy), before);
  assert.equal(offline.queueOf("stu_a").length, 1);

  // 送り直しで 401: 置いたまま、ようこそ画面へ戻す合図。
  const expired = await syncHarness({ queues: { stu_a: [mine] }, fail: (route, body, E) => (route === "/training-results" ? new E({ status: 401 }) : null) });
  const lost = await expired.syncNotebook();
  assert.equal(lost.lostSession, true);
  assert.equal(expired.queueOf("stu_a").length, 1);

  // 読んでいる間に別のタブが結果を置いた: 置き換えない（置いた結果は写しに数えてあってサーバーには無い）。
  const copy2 = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  const before2 = JSON.stringify(copy2);
  const raced = await syncHarness({
    copy: copy2,
    beforeAnswer: (route, body, { storage }) => {
      if (route === "/notebook") storage.setItem("onkan.unsent.stu_a", JSON.stringify([d5Entry("c-tab-00000001", TODAY)]));
    }
  });
  assert.equal((await raced.syncNotebook()).ok, false);
  assert.equal(JSON.stringify(copy2), before2, "the stamps the child saw do not disappear");

  // 手帳が読めない: 写しはそのまま。
  const unreadable = await syncHarness({ copy: freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } } }), fail: (route, body, E) => (route === "/notebook" ? new E({ status: 503 }) : null) });
  assert.equal((await unreadable.syncNotebook()).ok, false);
  assert.equal(unreadable.app.progress.steps.doremi.stamps, 1);

  // 先生: 送り直しも読み出しもしない。
  const teacherSync = await syncHarness({ account: { account_id: "tch_a", role: "teacher" }, queues: { tch_a: [mine] } });
  assert.equal((await teacherSync.syncNotebook()).ok, false);
  assert.deepEqual(teacherSync.calls, []);
});

test("app.js takes the owner from the practice, re-reads the stored copy inside the lock, and runs every resend and replacement one at a time", () => {
  const finish = stripComments(extractFunction(APP_SOURCE, "finishPractice"));
  assert.match(finish, /const account = pr\.account;\s*const ownerId = unsentOwnerId\(account\);\s*const sends = shouldSendResult\(account\);/,
    "the owner is the one who practised, taken from the practice");
  assert.doesNotMatch(finish, /app\.account/, "finishPractice never asks app.account who owns the result (it may be someone else by then)");
  assert.match(finish, /flush: \(\) => flushUnsent\(unsentQueue\(ownerId\)\)/, "the owner's place is resent first");
  assert.match(finish, /keep: \(b\) => keepUnsentResult\(ownerId, b\)/, "an unsent result is kept under that owner");
  assert.match(finish, /if \(!sends\)[\s\S]*?return;\s*\}/, "a teacher's trial returns before anything is sent");
  // 写しは、送った後に、同じ順番（syncExclusive）の中で端末から読み直して数える。メモリの写しは保存しない。
  assert.match(finish, /const done = await submitResult\([\s\S]*?\}\);\s*const copy = loadProgress\(ownerId\);\s*const \{ outcome, save \} = settleCopy\(copy, done, body, unsentResults\(ownerId\)\.length\);\s*if \(save\) saveProgress\(ownerId, copy\);/);
  assert.equal([...finish.matchAll(/saveProgress\(/g)].length, 2, "the copy is saved only after settleCopy says so (here and for a changed account)");
  assert.match(finish, /if \(!stillSignedIn\(account\)\) return;\s*app\.progress = settled\.copy;/, "the screen's copy is renewed only for the same person");
  assert.equal([...finish.matchAll(/app\.progress/g)].length, 1);
  // 写しの置き換えは syncNotebook と ui/sync.js の settleCopy だけ。
  assert.equal([...stripComments(APP_SOURCE).matchAll(/replaceCopy\(/g)].length, 1, "replaceCopy is called in syncNotebook only");
  const syncSource = stripComments(extractFunction(APP_SOURCE, "syncNotebook"));
  assert.match(syncSource, /syncExclusive\(/);
  assert.match(syncSource, /if \(unsentResults\(ownerId\)\.length > 0 \|\| !notebook \|\| typeof notebook !== "object"\) return \{ ok: false \};\s*const copy = loadProgress\(ownerId\);\s*replaceCopy\(copy, notebook\);\s*saveProgress\(ownerId, copy\);/);
  assert.match(syncSource, /if \(synced\.copy && stillSignedIn\(account\)\) app\.progress = synced\.copy;/);
  assert.match(syncSource, /if \(!shouldSendResult\(account\)\) return/);
  // 手帳を開くとき（起動時・ログイン時を含む）は、送り直してから記録を読む。
  const home = stripComments(extractFunction(APP_SOURCE, "renderHome"));
  const syncAt = home.indexOf("await syncNotebook(me, deadline)");
  assert.ok(syncAt >= 0 && syncAt < home.indexOf("api(\"/training-results\""), "renderHome resends before it reads the results");
  // 置き場を扱うのは、持ち主を渡された unsentQueue だけ。
  const queue = stripComments(extractFunction(APP_SOURCE, "unsentQueue"));
  assert.match(queue, /unsentResults\(ownerId\)/);
  assert.match(queue, /removeUnsentResult\(ownerId, entry\)/);
  assert.equal([...stripComments(APP_SOURCE).matchAll(/unsentQueue\(/g)].length, 3, "declared once, used by finishPractice and syncNotebook");
  assert.match(stripComments(extractFunction(APP_SOURCE, "startPractice")), /app\.practice = \{\s*account: app\.account,/, "the practice remembers who practised");
  // 同じ端末のほかのタブとも順番にする（navigator.locks。安全なコンテキストにだけある）。
  assert.match(stripComments(APP_SOURCE), /const syncExclusive = createExclusive\(typeof navigator !== "undefined" \? navigator\.locks : null\);/);
});

test("the three sends and the notebook's reads are cut off after SEND_TIMEOUT_MS", () => {
  const code = stripComments(APP_SOURCE);
  const finish = stripComments(extractFunction(APP_SOURCE, "finishPractice"));
  // 結果を送るのは sendResult だけで、練習した生徒の student_id を載せ、時間を区切る（WP-4b の F2・O3）。
  const send = stripComments(extractFunction(APP_SOURCE, "sendResult"));
  assert.match(send, /api\("\/training-results", \{\s*method: "POST", body: withOwner\(body, ownerId\), keepOn401: true,\s*timeoutMs: deadline === null \? SEND_TIMEOUT_MS : timeLeft\(deadline\)\s*\}\)/);
  assert.match(finish, /send: \(b\) => sendResult\(ownerId, b\)/, "this practice's result");
  assert.match(finish, /flush: \(\) => flushUnsent\(unsentQueue\(ownerId\)\)/, "the resend at the end of a practice");
  assert.match(stripComments(extractFunction(APP_SOURCE, "unsentQueue")), /send: \(body\) => sendResult\(ownerId, body, deadline\)/, "the resend");
  const syncSource = stripComments(extractFunction(APP_SOURCE, "syncNotebook"));
  assert.match(syncSource, /async function syncNotebook\(account, deadline = Date\.now\(\) \+ SEND_TIMEOUT_MS\)/, "the notebook's read has a deadline of its own when none is given");
  assert.match(syncSource, /api\("\/notebook", \{ keepOn401: true, timeoutMs: timeLeft\(deadline\) \}\)/, "the notebook");
  // O6: 手帳を開くときは、送り直しも順番待ち（別のタブの送信を待つ）も同じ締め切りで区切る。
  assert.match(syncSource, /flushUnsent\(unsentQueue\(ownerId, deadline\)\)/, "the resend when the notebook opens");
  assert.match(syncSource, /\}, \{ deadline \}\);/, "the wait for the turn");
  const home = stripComments(extractFunction(APP_SOURCE, "renderHome"));
  // 手帳を開くときは、送り直し・手帳・記録の読み込みを 1 つの締め切りで区切る（1 つずつ 10 秒だと、止まった
  // 接続で手帳が出るまで 20 秒かかった。ブラウザで実測）。
  const deadlineAt = home.indexOf("const deadline = Date.now() + SEND_TIMEOUT_MS;");
  assert.ok(deadlineAt >= 0 && deadlineAt < home.indexOf("syncNotebook(me, deadline)"), "one deadline, set before the resend");
  assert.match(home, /api\("\/assignments", \{ timeoutMs: timeLeft\(deadline\) \}\)/);
  assert.match(home, /api\("\/training-results", \{ timeoutMs: timeLeft\(deadline\) \}\)/);
  assert.doesNotMatch(home, /timeoutMs: SEND_TIMEOUT_MS/, "no read in renderHome gets a fresh ten seconds");
  assert.equal([...code.matchAll(/api\("\/training-results", \{\s*method: "POST"/g)].length, 1, "no other way sends a result");
  // 1 回目の送り直しが 401 なら、手帳を開くのをやめてようこそ画面へ（GET /notebook の 401 も同じ）。
  assert.match(home, /const sync = await syncNotebook\(me, deadline\);\s*if \(!stillSignedIn\(me\)\) return;\s*if \(sync\.lostSession\) \{\s*sessionLost\(sync\.error\);\s*return;\s*\}/);
});


// ---------------------------------------------------------------------------
// 古いタブ（WP-4b の確認の O1）と、送信の時間の上限（O3）
// ---------------------------------------------------------------------------

const notebookOf = (copy) => { const { settings, ...rest } = copy; return JSON.parse(JSON.stringify(rest)); };

test("an old tab's copy never overwrites the newer copy another tab saved: sent, kept, lost or rejected", async () => {
  // 古いタブのメモリはスタンプ 1。別のタブがその後スタンプ 2 とコーダのシールを保存した。
  const stale = () => freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } }, stickers: { "quarter-rose": 1 } });
  const newer = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } }, stickers: { "quarter-rose": 1, "coda-sky": 1 }, days: { "2026-12-08": 2 } });
  const offline = () => new TypeError("Failed to fetch");
  const cases = [
    ["sent", { server: notebookOf(newer) }],
    ["kept", { fail: offline }],
    ["lost", { fail: offline, full: (key) => key.startsWith("onkan.unsent.") }],
    ["rejected", { fail: (route, body, E) => new E({ status: 400, code: "INVALID_REQUEST" }) }]
  ];
  for (const [status, options] of cases) {
    const t = await syncHarness({ copy: stale(), storedCopy: newer, ...options });
    await t.finish();
    assert.equal(t.record.results[0].status, status);
    const saved = t.savedCopy("stu_a");
    for (const copy of [saved, t.app.progress]) {
      assert.ok(copy.steps.doremi.stamps >= 2, `${status}: the stamps do not go back to 1`);
      assert.equal(copy.stickers["coda-sky"], 1, `${status}: the other tab's sticker stays`);
      assert.equal(copy.stickers["quarter-rose"], 1, `${status}`);
      assert.equal(copy.days["2026-12-08"], 2, `${status}: the days stay`);
    }
    if (status === "sent" || status === "kept") assert.equal(saved.steps.doremi.stamps, 3, `${status}: this practice is counted on top of the newer copy`);
    else assert.ok(!t.storage.writes.includes("onkan.v2.stu_a"), `${status}: the copy is not saved at all`);
  }
});

test("opening the notebook and saving a setting keep what another tab saved", async () => {
  const stale = freshCopy({ steps: { doremi: { stamps: 1, best: 1, sessions: 1 } }, settings: { keyLabels: "doremi", names: "doremi", sound: true, micPreferred: false } });
  const newer = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  // 手帳を開く: 端末の写しを読み直して、手帳の欄だけをサーバーの手帳で置き換える（設定は保存されているもの）。
  const t = await syncHarness({ copy: stale, storedCopy: newer, server: notebookOf(newer) });
  assert.equal((await t.syncNotebook()).ok, true);
  assert.equal(t.savedCopy("stu_a").settings.keyLabels, "abc", "the stored settings are kept, not the old tab's");
  assert.equal(t.app.progress.steps.doremi.stamps, 2);
  // 手帳が読めないときは、何も保存しない。
  const down = await syncHarness({ copy: stale, storedCopy: newer, fail: (route, body, E) => (route === "/notebook" ? new E({ status: 503 }) : null) });
  assert.equal((await down.syncNotebook()).ok, false);
  assert.deepEqual(down.storage.writes, []);

  // 設定の保存（saveLocal）: 保存されている写しの settings だけを書き換える。
  const store = await loadStore();
  const storage = fakeStorage();
  storage.map.set("onkan.v2.stu_a", JSON.stringify(newer));
  const app = { account: STUDENT_A, progress: stale };
  const saveLocal = appFunction("saveLocal", { app, loadProgress: store.loadProgress, saveProgress: store.saveProgress });
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  try {
    saveLocal();
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  }
  const saved = JSON.parse(storage.map.get("onkan.v2.stu_a"));
  assert.equal(saved.steps.doremi.stamps, 2, "the newer stamps stay");
  assert.deepEqual(saved.settings, stale.settings, "the setting just changed is saved");
});

test("a send that takes too long is kept like an unreachable one, never dropped like a 400", async () => {
  const aborted = () => new DOMException("This operation was aborted", "AbortError");
  const old = d5Entry("c-old-00000001");
  // 置き場の送り直しが時間切れ: 外さずに止め、この結果をその後ろへ置く。
  const t = await syncHarness({ queues: { stu_a: [old] }, fail: aborted });
  await t.finish();
  assert.equal(posted(t.calls).length, 1);
  const queue = t.queueOf("stu_a");
  assert.equal(queue.length, 2, "the timed-out result stays, and this one waits behind it");
  assert.deepEqual(queue[0], old);
  assert.equal(t.record.results[0].status, "kept");
  assert.equal(t.record.results[0].outcome.stamp_earned, true);
  // この結果の送信が時間切れ。
  const t2 = await syncHarness({ fail: (route, body) => (body && body.client_result_id ? aborted() : null) });
  await t2.finish();
  assert.equal(t2.queueOf("stu_a").length, 1);
  assert.equal(t2.record.results[0].status, "kept");
  // 手帳を開くときの送り直しも同じ。読み込みが時間切れなら、写しはそのまま（端末の写しで手帳を描く）。
  const t3 = await syncHarness({ queues: { stu_a: [old] }, fail: aborted });
  const r3 = await t3.syncNotebook();
  assert.equal(r3.ok, false);
  assert.equal(r3.lostSession, false);
  assert.deepEqual(t3.queueOf("stu_a"), [old]);
  const copy = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } } });
  const t4 = await syncHarness({ copy, fail: (route) => (route === "/notebook" ? aborted() : null) });
  assert.equal((await t4.syncNotebook()).ok, false);
  assert.equal(t4.app.progress, copy);
  assert.deepEqual(t4.storage.writes, []);
  // 手帳を開くときの 401（送り直しの後の GET）も、ようこそ画面へ戻す合図。
  const t5 = await syncHarness({ fail: (route, body, E) => (route === "/notebook" ? new E({ status: 401 }) : null) });
  assert.equal((await t5.syncNotebook()).lostSession, true);
});

test("a send that takes over a second says so on the practice screen", async () => {
  const sync = await loadSync();
  assert.ok(sync.SEND_TIMEOUT_MS >= 8000 && sync.SEND_TIMEOUT_MS <= 12000, "about ten seconds");
  assert.equal(sync.SENDING_NOTICE_MS, 1000);
  assert.doesNotMatch(sync.SENDING_TEXT, TECHNICAL);
  const slow = await syncHarness({ beforeAnswer: (route, body, { clock }) => { if (body && body.client_result_id) clock.tick(1500); } });
  await slow.finish();
  assert.deepEqual(slow.record.feedback, [sync.SENDING_TEXT]);
  assert.equal(slow.record.results.length, 1);
  assert.equal(slow.clock.pending(), 0);
  const fast = await syncHarness();
  await fast.finish();
  assert.deepEqual(fast.record.feedback, [], "nothing is said for a quick send");
  assert.equal(fast.clock.pending(), 0, "the timer is cleared");
  // 練習の画面が替わっていたら（貼ったリンク）、その画面に書かない。
  const moved = await syncHarness({ beforeAnswer: (route, body, { app, clock }) => { app.practice = null; clock.tick(1500); } });
  await moved.finish();
  assert.deepEqual(moved.record.feedback, []);
});

/** api() を本物の AbortController と時計で動かす。`respond(init)` が fetch の答え（Promise）を返す。 */
async function runTimedApi(respond, options) {
  const { ApiError, shouldEndSession, shouldKeepUnsent, tabAccountHeaders } = await loadSession();
  const api = appFunction("api", {
    app: { account: STUDENT_A }, ApiError, shouldEndSession, tabAccountHeaders, sessionLost: () => {}, switchedAway: async () => false, followSwitch: () => {},
    fetch: async (url, init) => respond(init), JSON, Number, AbortController, setTimeout, clearTimeout
  });
  // 打ち切りが効いていないと答えが永久に来ないので、テスト自身が 2 秒で見切る。
  let giveUp;
  const deadline = new Promise((resolve) => { giveUp = setTimeout(() => resolve({ hung: true }), 2000); });
  try {
    const value = await Promise.race([api("/notebook", options), deadline]);
    if (value && value.hung) return { error: { name: "NOT_CUT_OFF" }, shouldKeepUnsent };
    return { value, shouldKeepUnsent };
  } catch (error) {
    return { error, shouldKeepUnsent };
  } finally {
    clearTimeout(giveUp);
  }
}

const abortable = (signal, value) => new Promise((resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason));
  if (value !== undefined) resolve(value);
});

test("api() cuts a request off at timeoutMs, also while the body is still coming, as an error that is kept", async () => {
  // 答えが来ない。
  const hung = await runTimedApi((init) => abortable(init.signal), { timeoutMs: 30 });
  assert.equal(hung.error && hung.error.name, "AbortError");
  assert.equal(hung.shouldKeepUnsent(hung.error), true, "kept like an unreachable server, not dropped");
  // 頭は来たが本文が来ない: 空の答え（{}）にしない（手帳が空として読まれ、写しが消える）。
  const stalled = await runTimedApi((init) => ({
    ok: true, status: 200, headers: { get: () => null },
    json: () => abortable(init.signal)
  }), { timeoutMs: 30 });
  assert.equal(stalled.error && stalled.error.name, "AbortError");
  // 間に合えばそのまま。時間を指定しない呼び出しは打ち切らない（signal も付けない）。
  const quick = await runTimedApi((init) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ notebook: {}, signal: Boolean(init.signal) }) }), { timeoutMs: 30 });
  assert.equal(quick.value.signal, true);
  const plain = await runTimedApi((init) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ signal: Boolean(init.signal) }) }), {});
  assert.equal(plain.value.signal, false);
  // 壊れた本文（時間切れではない）は、これまでどおり空の答え。
  const broken = await runTimedApi(() => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError("bad"); } }), { timeoutMs: 30 });
  assert.equal(JSON.stringify(broken.value), "{}");
});

test("the result screen says nothing about the 85% stamp when the result could not be recorded", () => {
  const result = stripComments(extractFunction(APP_SOURCE, "renderResult"));
  assert.match(result, /const stepText = step \? stepResultText\(outcome, \{ nextTitle: next \? next\.title : null, stampAccuracy: STAMP_ACCURACY \}\) : "";/);
  assert.match(result, /stepText \? h\("p", null, stepText\) : null/);
  assert.doesNotMatch(result, /でスタンプがもらえます/, "the sentence lives in stepResultText only");
});

// ---------------------------------------------------------------------------
// 計測（WP-4b）: 答えの入力手段と、マイクの聴き取り
// ---------------------------------------------------------------------------

test("the screen keyboard and the computer keys are counted apart", () => {
  const answers = [];
  const context = {
    app: { progress: { settings: { sound: false } }, mic: { on: false }, practice: { paused: false }, pressSource: null },
    answer: (note, source) => answers.push([note, source]),
    playNote: () => {},
    keyForCode: (code) => (code === "KeyA" ? { note: "C4" } : null),
    document: { querySelector: () => null }
  };
  const pressedKey = appFunction("pressedKey", context);
  const pressComputerKey = appFunction("pressComputerKey", context);
  context.app.keyboard = { press: (note) => pressedKey(note) };
  pressedKey("D4");
  pressComputerKey({ code: "KeyA", repeat: false, preventDefault: () => {} });
  pressedKey("E4");
  assert.deepEqual(answers, [["D4", "screen"], ["C4", "computer"], ["E4", "screen"]]);
  assert.equal(context.app.pressSource, null, "the computer-key mark is cleared after the press");
  // 押す途中で失敗しても、印は残らない。
  context.app.keyboard = { press: () => { throw new Error("x"); } };
  assert.throws(() => pressComputerKey({ code: "KeyA", repeat: false, preventDefault: () => {} }));
  assert.equal(context.app.pressSource, null);
  // 「やめる」を確かめている間は、キーで答えない。
  context.app.keyboard = { press: (note) => pressedKey(note) };
  context.app.practice.paused = true;
  pressComputerKey({ code: "KeyA", repeat: false, preventDefault: () => {} });
  assert.equal(answers.length, 3);

  const answer = stripComments(extractFunction(APP_SOURCE, "answer"));
  const lockAt = answer.indexOf("pr.lockUntil = now +");
  const countAt = answer.indexOf("countInput(pr.inputs, source)");
  assert.ok(lockAt >= 0 && countAt > lockAt && countAt < answer.indexOf("const expected"), "an answer is counted once it is accepted");
  assert.match(answer, /if \(!pr \|\| pr\.done \|\| pr\.paused \|\| pr\.advancing \|\| !pr\.score\) return;/);
  assert.doesNotMatch(stripComments(APP_SOURCE), /answer\([^)]*"key"\)/, "no answer comes in as the old undivided \"key\"");
  assert.match(stripComments(extractFunction(APP_SOURCE, "bindChrome")), /addEventListener\("keydown", pressComputerKey\)/);
  assert.match(stripComments(extractFunction(APP_SOURCE, "startMic")), /answer\(payload\.note, "mic"\)/);
});

test("mic counts come from the attack and pitch events during a practice, as the plan says", async () => {
  const sync = await loadSync();
  const pr = { done: false, mic: sync.emptyMicStats(), score: null, index: 0 };
  const context = {
    app: { practice: pr },
    countMicAttack: sync.countMicAttack,
    countMicPitch: sync.countMicPitch,
    logStrike: () => {},
    logPitch: () => {},
    $: () => null,
    setFeedback: () => {}
  };
  const heardAttack = appFunction("heardAttack", context);
  const heardPitch = appFunction("heardPitch", context);
  heardAttack({ attack_id: 1, source: "energy" });
  heardAttack({ attack_id: 2, source: "pitch_change" });
  heardAttack({ attack_id: 3, source: "energy", clipping: true });
  heardPitch({ attack_id: 1, status: "resolved", attack_source: "energy" });
  heardPitch({ attack_id: 2, status: "timeout", attack_source: "pitch_change" });
  heardPitch({ attack_id: 3, status: "rejected", reject_reason: "clipped", attack_source: "energy" });
  heardPitch({ attack_id: 4, status: "timeout", attack_source: "energy" });
  assert.deepEqual(pr.mic, { attacks: 2, resolved: 1, unresolved: 1, clipped: 1 });
  pr.done = true;
  heardAttack({ attack_id: 5, source: "energy" });
  heardPitch({ attack_id: 5, status: "resolved" });
  assert.deepEqual(pr.mic, { attacks: 2, resolved: 1, unresolved: 1, clipped: 1 }, "nothing is counted after the practice ended");
  context.app.practice = null;
  heardAttack({ attack_id: 6, source: "energy" });
  heardPitch({ attack_id: 6, status: "resolved" });

  const start = stripComments(extractFunction(APP_SOURCE, "startMic"));
  assert.match(start, /det\.onAttack\?\.\(heardAttack\)/);
  assert.match(start, /det\.onPitch\?\.\(heardPitch\)/);
  assert.match(start, /if \(app\.practice\) app\.practice\.micUsed = true;/);
  assert.match(stripComments(extractFunction(APP_SOURCE, "startPractice")), /micUsed: app\.mic\.on/);
});

test("quitting a practice is confirmed on the screen, not with window.confirm()", () => {
  const code = stripComments(APP_SOURCE);
  assert.doesNotMatch(code, /\bconfirm\(/, "window.confirm() is auto-cancelled in the preview and floats outside the notebook");
  assert.match(stripComments(extractFunction(APP_SOURCE, "quitPractice")), /askQuit\(pr\)/);
  assert.match(stripComments(extractFunction(APP_SOURCE, "askQuit")), /pr\.paused = true/);
});

// ---------------------------------------------------------------------------
// 二度押し（WP-4b で本スレッドの依頼により範囲を広げた）: 正解の後、次の音が「いまの音」になるまでの
// 答えを受け付けない。answer・advance・setCurrent・quitPractice を、偽物の時計と譜面で動かす。
// ---------------------------------------------------------------------------

function fakeClock() {
  let now = 0;
  let timers = [];
  let ids = 0;
  return {
    now: () => now,
    setTimeout: (fn, ms) => { ids += 1; timers.push({ id: ids, at: now + ms, fn }); return ids; },
    clearTimeout: (id) => { timers = timers.filter((t) => t.id !== id); },
    pending: () => timers.length,
    /** ms だけ進め、その間に来る予約を時刻の順に走らせる。 */
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.fn();
      }
      now = end;
    }
  };
}

function fakeNote() {
  const classes = new Set();
  return {
    cx: 0,
    g: {
      classes,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
      },
      querySelectorAll: () => [],
      appendChild: () => {},
      getBBox: () => ({})
    }
  };
}

/**
 * 練習画面の小さな偽物の DOM。askQuit の欄（h で作る）と、showPage が触る要素だけを持つ。
 * `key("Escape")` は document の keydown の聞き手を呼び、`click("やめる")` は欄のボタンを押す。
 */
function fakeDom() {
  const listeners = new Set();
  const attached = [];
  const descendants = (n) => [n, ...(n.children || []).flatMap(descendants)];
  const matches = (n, sel) => sel.startsWith(".") && String(n.props?.class || "").split(/\s+/).includes(sel.slice(1));
  const dom = { focused: null, attached, listeners };
  const node = (tag, props, children) => {
    const flat = children.flat(Infinity);
    const n = {
      tag,
      props: props || {},
      children: flat.filter((c) => c && typeof c === "object"),
      text: flat.filter((c) => typeof c === "string").join(""),
      remove() {
        const i = attached.indexOf(n);
        if (i >= 0) attached.splice(i, 1);
      },
      get isConnected() { return attached.some((a) => descendants(a).includes(n)); },
      focus() { dom.focused = n; },
      querySelector(sel) { return descendants(n).slice(1).find((d) => matches(d, sel)) || null; }
    };
    return n;
  };
  const classList = { add() {}, remove() {}, toggle() {} };
  const elements = {
    "score-host": { replaceChildren() {} },
    "score-paper": { classList },
    "quit-x": { focus() { dom.focused = "quit-x"; } }
  };
  const practiceNode = { appendChild: (n) => attached.push(n) };
  dom.h = (tag, props, ...children) => node(tag, props, children);
  dom.$ = (id) => elements[id] || null;
  dom.document = {
    createTextNode: () => ({}),
    querySelector: (sel) => (sel === ".practice" ? practiceNode : attached.flatMap(descendants).find((d) => matches(d, sel)) || null),
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn)
  };
  dom.key = (key) => {
    let prevented = false;
    for (const fn of [...listeners]) fn({ key, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  dom.click = (label) => {
    const button = attached.flatMap(descendants).find((d) => d.tag === "button" && d.text === label);
    if (!button) throw new Error(`no button "${label}"`);
    button.props.onClick();
  };
  dom.box = () => dom.document.querySelector(".quit-confirm");
  return dom;
}

/**
 * 練習の流れ（answer・advance・setCurrent・showPage・quitPractice・askQuit・leavePractice）を、app.js の
 * 本物の関数のまま、偽物の時計・譜面・DOM で動かす。showPage は本物なので、めくり（0.26 秒）も本物の形。
 * `start(pages)` は、同じ画面で新しい練習を始める（startPractice と同じく app.practice を替えて showPage(true)）。
 */
async function practiceHarness(pages, { measure = pages[0].length > 1 } = {}) {
  const sync = await loadSync();
  const store = await loadStore();
  const clock = fakeClock();
  const dom = fakeDom();
  const record = { finished: [], left: 0, asked: 0, stopMic: 0, routes: 0, errors: [] };
  const newPractice = (pg, isMeasure = pg[0].length > 1) => ({
    config: { kind: "step", stepId: "doremi" }, pages: pg, measure: isMeasure, total: pg.flat().length, song: null,
    page: 0, index: 0, answered: 0, correct: 0, attempts: 0, combo: 0, bestCombo: 0,
    misses: [], comparisons: [], reactions: [], startedAt: 0, lockUntil: 0, score: null, done: false, paused: false, advancing: false,
    noteStats: {}, inputs: sync.emptyInputCounts(), mic: sync.emptyMicStats(), micUsed: false, beganAt: 0
  });
  const app = { practice: null, keyboard: null };
  const context = {
    app, Math, setTimeout: clock.setTimeout, performance: { now: clock.now },
    document: dom.document, h: dom.h, $: dom.$, reduceMotion: false,
    countInput: sync.countInput, recordAnswer: store.recordAnswer,
    redCircle: () => {}, ghostHead: () => {}, redTick: () => {}, svgEl: () => ({}),
    noteLabel: (n) => n, labelStyle: () => "abc", readingCue: () => ({ hint: "↑" }), showCombo: () => {}, setFeedback: () => {},
    praise: () => "", updateCounter: () => {},
    engraveInto: (host, items) => ({ bottomLine: 0, notes: items.map(() => fakeNote()) }),
    fitPracticeScore: () => {},
    finishPractice: (p) => record.finished.push(p),
    stopMic: () => { record.stopMic += 1; },
    route: () => { record.routes += 1; }
  };
  for (const name of ["setCurrent", "advance", "answer", "quitPractice", "showPage"]) context[name] = appFunction(name, context);
  const askQuit = appFunction("askQuit", context);
  const leavePractice = appFunction("leavePractice", context);
  context.askQuit = (p) => { record.asked += 1; return askQuit(p); };
  context.leavePractice = () => { record.left += 1; return leavePractice(); };
  const start = (pg, isMeasure) => {
    const p = newPractice(pg, isMeasure);
    app.practice = p;
    context.showPage(true);
    return p;
  };
  const pr = start(pages, measure);
  const current = () => app.practice && app.practice.score && app.practice.pages[app.practice.page][app.practice.index];
  /** 鍵を押して答える。例外は投げずに記録する（以前は、押した瞬間に例外で練習が止まった）。 */
  const press = (note, source = "screen") => {
    try { context.answer(note, source); } catch (error) { record.errors.push(error); }
  };
  /** 時計を進める。予約の中の例外は記録する（ブラウザでは window の error になり、エラー報告へ送られる）。 */
  const tick = (ms) => {
    try { clock.tick(ms); } catch (error) { record.errors.push(error); }
  };
  return { app, pr, clock, record, context, current, press, tick, dom, start };
}

test("a second press before the next note is current is ignored, inside a measure and at the end of a page", async () => {
  // 小節（1 ページ 4 音、2 ページ）。どの音も 130ms 後にもう一度押す（ロックの 120ms は過ぎている）。
  const pages = [["C4", "D4", "E4", "F4"], ["G4", "F4", "E4", "D4"]];
  const t = await practiceHarness(pages);
  const seen = [];
  for (let i = 0; i < 8; i += 1) {
    const note = t.current();
    assert.ok(note, `a note is current before answer ${i + 1}`);
    seen.push(note);
    t.press(note);
    t.clock.tick(130);
    t.press(note);
    t.clock.tick(900);
  }
  assert.deepEqual(t.record.errors, []);
  assert.deepEqual(seen, pages.flat(), "no note and no page is skipped");
  assert.equal(t.pr.answered, 8);
  assert.equal(t.pr.correct, 8);
  assert.deepEqual(t.pr.inputs, { mic: 0, screen: 8, computer: 0 }, "the ignored presses are not answers");
  for (const [note, stat] of Object.entries(t.pr.noteStats)) assert.equal(stat.ok, stat.n, `${note} is not counted as a miss`);
  assert.equal(t.record.finished.length, 1);
  assert.equal(t.record.finished[0], t.pr, "finishPractice gets this practice");

  // 一音のページ（3 枚）を 0.5 秒おきに押し続ける。最後から 2 枚目で 2 回めくれると、以前は止まっていた。
  const single = await practiceHarness([["C4"], ["D4"], ["E4"]]);
  const order = [];
  for (let i = 0; i < 12 && single.record.finished.length === 0; i += 1) {
    const note = single.current();
    if (note && order[order.length - 1] !== note) order.push(note);
    single.press(note || "C4", "computer");
    single.clock.tick(500);
  }
  single.clock.tick(2000);
  assert.deepEqual(single.record.errors, []);
  assert.deepEqual(order, ["C4", "D4", "E4"]);
  assert.equal(single.pr.answered, 3);
  assert.equal(single.pr.correct, 3);
  assert.equal(single.record.finished.length, 1);
  assert.equal(single.pr.page, 2, "the page never goes past the last one");

  // マイク（ロック 0.26 秒）でも、めくりを待つ間の 2 回目（打ち直しなどで同じ音がもう一度届く）は数えない。
  // 小節の中では次の音が 0.14 秒で「いまの音」になるので、それより後に届いた音はその音への答えになる（正しい）。
  const mic = await practiceHarness([["C4"], ["D4"], ["E4"], ["F4"]]);
  for (let i = 0; i < 4; i += 1) {
    const note = mic.current();
    mic.press(note, "mic");
    mic.clock.tick(270);
    mic.press(note, "mic");
    mic.clock.tick(900);
  }
  assert.deepEqual(mic.record.errors, []);
  assert.equal(mic.pr.correct, 4);
  assert.equal(mic.record.finished.length, 1);
});

test("advance decides the next note and page when it schedules them, and never goes past the page or the practice", async () => {
  // answer が二度呼ばなくなっても、予約が 2 つできたときに飛ばさない（守りを二重にしておく）。
  const t = await practiceHarness([["C4", "D4", "E4"], ["F4", "G4", "A4"]]);
  t.context.advance();
  t.context.advance();
  t.clock.tick(500);
  assert.equal(t.pr.index, 1, "two schedules move one note");
  t.pr.index = 2;
  t.context.advance();
  t.context.advance();
  t.clock.tick(2000);
  assert.deepEqual(t.record.errors, []);
  assert.equal(t.pr.page, 1, "two schedules turn one page");
  assert.equal(t.pr.index, 0);
  assert.equal(t.current(), "F4");
  t.pr.index = 2;
  t.context.advance();
  t.clock.tick(2000);
  assert.equal(t.pr.done, true);
  assert.equal(t.record.finished.length, 1);
});

test("a wrong note still counts while the current note waits, and the next note opens after advancing", async () => {
  const t = await practiceHarness([["C4", "D4", "E4", "F4"]]);
  t.press("G4");
  t.clock.tick(200);
  assert.equal(t.pr.misses.length, 1, "a wrong answer is taken");
  t.press("C4");
  assert.equal(t.pr.advancing, true);
  t.clock.tick(130);
  t.press("D4");
  assert.equal(t.pr.answered, 1, "nothing is taken before D4 is current");
  t.clock.tick(100);
  assert.equal(t.current(), "D4");
  assert.equal(t.pr.advancing, false);
  t.press("D4");
  assert.equal(t.pr.answered, 2);
  assert.equal(t.pr.noteStats.D4.ok, 1);
});

test("pressing × after the last answer does nothing; the result still goes out for this practice", async () => {
  const t = await practiceHarness([["C4"], ["D4"]]);
  t.press("C4");
  t.clock.tick(1000);
  t.press("D4");
  assert.equal(t.pr.done, true);
  t.clock.tick(300);
  t.context.quitPractice();
  assert.equal(t.record.left, 0, "the practice is not thrown away");
  assert.equal(t.record.asked, 0, "no confirm box either: the result screen comes at once");
  assert.equal(t.app.practice, t.pr);
  // ほかの経路で app.practice が変わっても、予約した練習の結果を送る。
  t.app.practice = null;
  t.clock.tick(500);
  assert.equal(t.record.finished.length, 1);
  assert.equal(t.record.finished[0], t.pr);
  // 練習の途中（答える前）の × は、これまでどおり手帳へ戻る。
  const fresh = await practiceHarness([["C4"]]);
  fresh.context.quitPractice();
  assert.equal(fresh.record.left, 1);
});

// ---------------------------------------------------------------------------
// めくりの最中に「やめる」（WP-4b の確認の F1）。遅れて走るページの描き直しが、もう無い練習や次の練習を
// 書き換えない。確認の欄（askQuit）の「つづける」・Escape・「やめる」。
// ---------------------------------------------------------------------------

/** 一音のページで最初の音に正しく答え、× で確かめの欄を開き、めくりの予約が発火する（0.58 秒）まで進める。 */
function quitDuringTurn(t) {
  t.press(t.current());
  t.context.quitPractice();
  assert.ok(t.dom.box(), "the confirm box is open");
  t.tick(580);
  assert.equal(t.app.practice.score, null, "the page is turning (the new page is drawn 0.26 s later)");
}

test("quitting while a page turns does not throw when the late drawing comes", async () => {
  const t = await practiceHarness([["C4"], ["D4"], ["E4"]]);
  quitDuringTurn(t);
  t.dom.click("やめる");
  assert.equal(t.app.practice, null);
  t.tick(2000);
  assert.deepEqual(t.record.errors, [], "no TypeError from setCurrent on a practice that is gone");
  assert.equal(t.record.finished.length, 0, "nothing is sent for a practice that was quit");
});

test("a practice started right after quitting is not touched by the old page's late drawing", async () => {
  // 確認の 7 章の流れ: 580ms に「やめる」、602ms に新しいレッスン、609ms に最初の音、900ms に同じ音をもう一度。
  const t = await practiceHarness([["C4"], ["D4"], ["E4"]]);
  quitDuringTurn(t);
  t.dom.click("やめる");
  t.tick(22);
  const next = t.start([["G4"], ["A4"], ["B4"]]);
  t.tick(7);
  t.press("G4");
  assert.equal(next.answered, 1);
  assert.equal(next.advancing, true);
  t.tick(291);
  assert.equal(next.advancing, true, "the old drawing does not clear the new practice's wait");
  assert.equal(next.index, 0);
  t.press("G4");
  assert.equal(next.answered, 1, "the same note is not counted twice");
  assert.equal(next.correct, 1);
  t.tick(2000);
  assert.equal(t.current(), "A4", "the new practice turns its own page");
  assert.deepEqual(t.record.errors, []);
});

test("after 'つづける' or Escape the practice takes answers again; 'やめる' stops the microphone", async () => {
  const t = await practiceHarness([["C4"], ["D4"], ["E4"]]);
  t.press("C4");
  t.tick(1000);
  t.context.quitPractice();
  assert.equal(t.pr.paused, true);
  t.press("D4");
  assert.equal(t.pr.answered, 1, "no answer while the box is open");
  t.dom.click("つづける");
  assert.equal(t.dom.box(), null);
  assert.equal(t.dom.focused, "quit-x", "the focus goes back to ×");
  assert.equal(t.pr.paused, false);
  t.press("D4");
  assert.equal(t.pr.answered, 2, "answers are taken again after つづける");
  t.tick(1000);
  t.context.quitPractice();
  assert.equal(t.dom.key("Escape"), true);
  assert.equal(t.dom.box(), null);
  assert.equal(t.pr.paused, false);
  assert.equal(t.dom.listeners.size, 0, "the Escape listener is removed");
  t.press("E4");
  assert.equal(t.pr.answered, 3, "answers are taken again after Escape");

  const q = await practiceHarness([["C4"], ["D4"]]);
  q.press("C4");
  q.context.quitPractice();
  q.dom.click("やめる");
  assert.equal(q.record.stopMic, 1, "the microphone and the AudioContext stop");
  assert.equal(q.record.routes, 1);
  assert.equal(q.app.practice, null);
  assert.equal(q.dom.listeners.size, 0);
});

test("a confirm box removed without closing (the screen changed) lets go of Escape", async () => {
  const t = await practiceHarness([["C4"], ["D4"]]);
  t.press("C4");
  t.context.quitPractice();
  t.dom.attached.splice(0); // 貼ったリンクで画面が替わった（openLink）
  assert.equal(t.dom.key("Escape"), false, "a later dialog's Escape is not taken");
  assert.equal(t.dom.listeners.size, 0);
});

test("finishPractice does not replace the copy when the server answers without a notebook (an older server)", async () => {
  const copy = freshCopy({ steps: { doremi: { stamps: 2, best: 1, sessions: 2 } }, stickers: { "quarter-rose": 1 } });
  const t = await syncHarness({ copy, oldServer: true });
  await t.finish();
  assert.equal(t.record.results[0].status, "sent");
  assert.equal(t.app.progress.steps.doremi.stamps, 3, "counted on the device, not emptied");
  assert.equal(t.app.progress.stickers["quarter-rose"], 1);
  assert.equal(t.app.progress.stickers["eighth-sky"], 1);
  assert.equal(t.record.results[0].outcome.step_cleared, true);
  assert.equal(t.savedCopy("stu_a").steps.doremi.stamps, 3);
  const sync = await loadSync();
  assert.equal(sync.isNotebookAnswer({ result: {} }), false);
  assert.equal(sync.isNotebookAnswer({ result: {}, notebook: {}, outcome: null }), false);
  assert.equal(sync.isNotebookAnswer(null), false);
  assert.equal(sync.isNotebookAnswer({ result: {}, notebook: {}, outcome: {} }), true);
});

// ---------------------------------------------------------------------------
// 4. 画面の文に .message を差し込まない
// ---------------------------------------------------------------------------

test("app.js never puts an error's message (English from the server or the browser) on the screen", () => {
  const code = stripComments(APP_SOURCE);
  const uses = [...code.matchAll(/\.message\b/g)].map((m) => code.slice(Math.max(0, m.index - 40), m.index + 20).replace(/\s+/g, " "));
  assert.deepEqual(uses, [], "app.js reads .message (an error's or the detector's text) somewhere");
  // サーバーの応答の error.message も、details の中身も、画面へ出さない。
  assert.doesNotMatch(code, /error\?*\.message|payload\?*\.error\?*\.message/);
});

test("app.js no longer uses the old sign-in: no X-Account-Id, and onkan_account is removed, never read", () => {
  // 以前の版の認証の名残り（WP-3b）。サーバーは X-Account-Id を読まないが、端末の写しを信じると
  // 書き換えるだけで別の人の名前と端末内の記録が出る。
  const code = stripComments(APP_SOURCE);
  assert.doesNotMatch(code, /X-Account-Id/i);
  assert.doesNotMatch(code, /getItem\(\s*(LEGACY_ACCOUNT_KEY|"onkan_account")/);
  assert.match(stripComments(extractFunction(APP_SOURCE, "boot")), /localStorage\.removeItem\(LEGACY_ACCOUNT_KEY\)/);
});

test("the demo entrance starts hidden and opens only when the server says demo_login", () => {
  // サーバーは staging と production でデモログインを 404 にするので、ここが外れても入れはしない。
  // それでも、押すと必ず失敗する入口を本物の先生と生徒に見せない。
  const code = stripComments(APP_SOURCE);
  assert.match(code, /h\("div", \{ class: "entry-demo", hidden: true \}/);
  const shows = [...code.matchAll(/demo\.hidden\s*=([^;]*);/g)].map((m) => m[1].trim());
  assert.deepEqual(shows, ["!f.demo_login"], "the demo entrance is shown only from features.demo_login");
});

test("the rhythm arcade doors start hidden and open only when the server says rhythm_arcade", () => {
  // βの間は音あてビートを生徒に見せない（2026-12-23 のユーザーの決定）。サーバーも staging と production では
  // /rhythm.html を 404 にするので、入口が出ても遊べはしない。それでも、押すと失敗する入口を見せない。
  const code = stripComments(APP_SOURCE);
  const doors = [...code.matchAll(/class: "arcade-door"[^}]*\}/g)].map((m) => m[0]);
  assert.equal(doors.length, 1, "the arcade door is built in one place (arcadeDoor)");
  assert.match(doors[0], /hidden: true/, "the arcade door starts hidden");
  const shows = [...code.matchAll(/door\.hidden\s*=([^;]*);/g)].map((m) => m[1].trim());
  assert.deepEqual(shows, ["!f.rhythm_arcade"], "the arcade door is shown only from features.rhythm_arcade");
  const uses = [...code.matchAll(/rhythm\.html/g)].length;
  assert.equal(uses, 1, "rhythm.html is linked only from arcadeDoor");
});

test("holding Enter or Space on a focused screen key does not repeat the answer", () => {
  // ブラウザは押し続けた Enter / Space に自動リピートの click を送る。click は detail が 0 なので答えになる。
  const source = stripComments(fs.readFileSync(path.join(ROOT, "ui", "piano.js"), "utf8"));
  const keydown = source.match(/addEventListener\("keydown", \(ev\) => \{([^}]*)\}/);
  assert.ok(keydown, "the screen key listens to keydown");
  assert.match(keydown[1], /ev\.repeat && \(ev\.key === " " \|\| ev\.key === "Enter"\)\) ev\.preventDefault\(\)/);
});

/** replayNotes を偽物の時計と音で動かす。playNote が返す値を音ごとに決める。 */
function runReplay(outcomes) {
  const timers = [];
  const toasts = [];
  const classes = () => ({ add() {}, remove() {} });
  const app = { replay: null };
  const context = {
    app,
    audioContext: () => ({ state: "running" }),
    preloadSamples: async () => {},
    playNote: (note) => {
      const o = outcomes[note];
      if (o === "throw") throw new Error("not loaded");
      return o === "ok" ? () => {} : null;
    },
    toast: (text, tone) => toasts.push([text, tone]),
    setTimeout: (fn, at) => { timers.push([at, fn]); return timers.length; },
    clearTimeout: () => {}
  };
  const replayNotes = appFunction("replayNotes", context);
  const button = { setAttribute() {} };
  const events = Object.keys(outcomes).map((note, i) => ({ note, at: i * 100, length: 0.5, node: { classList: classes() } }));
  return { toasts, app, run: async () => {
    await replayNotes(button, events, 1000);
    for (const [, fn] of timers.sort((a, b) => a[0] - b[0])) fn();
  } };
}

test("replaying a score skips a note whose sample did not load and fails only when none could play", async () => {
  const some = runReplay({ C4: "ok", D4: null, E4: "throw", F4: "ok" });
  await some.run();
  assert.deepEqual(some.toasts, [], "one missing sample must not stop the whole replay");
  assert.equal(some.app.replay, null, "the replay ends at its end");

  const none = runReplay({ C4: null, D4: "throw" });
  await none.run();
  assert.equal(none.toasts.length, 1, "nothing could play, so say so once");
  assert.equal(none.toasts[0][1], "bad");
});

test("the microphone messages are fixed sentences, whatever the browser or the detector said", async () => {
  const { micErrorText, micModeNotice } = await loadSession();
  const errors = [
    Object.assign(new Error("Permission denied"), { name: "NotAllowedError" }),
    Object.assign(new Error("Requested device not found"), { name: "NotFoundError" }),
    Object.assign(new Error("Could not start audio source"), { name: "NotReadableError" }),
    new Error("マイクの利用が許可されませんでした。ブラウザのサイト設定でマイクを許可してください。"),
    new Error("利用できるマイクが見つかりませんでした。入力デバイスの接続を確認してください。"),
    new Error("マイクを開始できませんでした。他のアプリがマイクを使用していないか確認してください。"),
    new Error("LAN上のHTTPではブラウザがマイクを許可しません。npm run dev:https で起動し、https://<このPCのLAN IP>:8443/ を開いてください。"),
    new Error("このブラウザはマイク入力に対応していません。"),
    new Error("AudioContext に対応していません。"),
    new Error("音検出エンジン (pitch-engine.js) を読み込めませんでした。"),
    new Error("The AudioContext was not allowed to start."),
    new TypeError("Cannot read properties of undefined (reading 'getUserMedia')"),
    "a string",
    null,
    undefined
  ];
  const seen = new Set();
  for (const err of errors) {
    const text = micErrorText(err);
    assert.ok(text.length > 0);
    assert.doesNotMatch(text, TECHNICAL, `${String(err?.message ?? err)} -> ${text}`);
    if (err && err.message) assert.ok(!text.includes(err.message), "the original message is not echoed");
    seen.add(text);
  }
  assert.ok(seen.size >= 4, "permission, missing device, busy device and unsupported browser get their own words");
  assert.match(micErrorText(Object.assign(new Error("x"), { name: "NotAllowedError" })), /許可/);

  // 二段階の聴き取りを始められなかった端末では、そのことを決まった言葉で出す（黙って劣化させない）。
  const legacy = micModeNotice({ mode: "legacy_pitch_only", reason: "worklet_module_failed", message: "この端末では二段階検出 (AudioWorklet + Worker) を開始できませんでした。理由: AbortError" });
  assert.ok(legacy.length > 0);
  assert.doesNotMatch(legacy, TECHNICAL);
  assert.equal(micModeNotice({ mode: "full", message: "" }), "");
  assert.equal(micModeNotice(null), "");
});

test("startMic shows those fixed sentences, not the detector's or the browser's text", () => {
  const source = stripComments(extractFunction(APP_SOURCE, "startMic"));
  assert.match(source, /state\.textContent = micErrorText\(e\)/);
  assert.match(source, /updateMicPanel\(\)/);
  assert.match(stripComments(extractFunction(APP_SOURCE, "updateMicPanel")), /micModeNotice\(cap\)/);
});

test("only the first miss per question is kept for comparing, including a repeated note", async () => {
  const t = await practiceHarness([["C4", "C4", "G4"]]);
  for (const [note, source] of [["D4", "mic"], ["A4", "screen"], ["C4", "screen"], ["C#4", "computer"], ["C4", "screen"], ["G4", "screen"]]) {
    t.press(note, source);
    t.tick(400);
  }
  assert.deepEqual(t.record.errors, []);
  assert.equal(t.pr.answered, 3);
  assert.equal(t.pr.correct, 1);
  assert.deepEqual(t.pr.misses, ["C4", "C4"]);
  assert.deepEqual(structuredClone(t.pr.comparisons), [
    { expected: "C4", played: "D4", number: 1, source: "mic" },
    { expected: "C4", played: "C#4", number: 2, source: "computer" }
  ]);
});

test("the comparison is for this result only, never a field in the saved body or notebook", async () => {
  const comparisons = [{ expected: "D4", played: "D#5", number: 1, source: "mic" }];
  const t = await syncHarness({ practice: practiceState({ comparisons }) });
  await t.finish();
  assert.deepEqual(t.record.results[0].comparisons, comparisons);
  assert.doesNotMatch(JSON.stringify(t.record.results[0].notebook), /"played"|"comparisons"/);
  assert.doesNotMatch(JSON.stringify(posted(t.calls)), /"played"|"comparisons"/);
});

test("the setup screen has a read-only username field filled from POST /auth/setup/check (WP-6)", () => {
  const source = stripComments(extractFunction(APP_SOURCE, "renderSetup"));
  // パスワード管理ソフトが、新しいパスワードをメールアドレスと結び付けられるように。
  assert.match(source, /name: "username", type: "email", autocomplete: "username", readonly: true/);
  assert.match(source, /autocomplete: "new-password"/);
  // リンクは使い切らずに確かめる（/auth/setup ではなく /auth/setup/check）。
  assert.match(source, /api\("\/auth\/setup\/check", \{ method: "POST", body: \{ token \} \}\)/);
  // username の欄はパスワードの欄より前（管理ソフトは前にある欄を username と読む）。
  assert.ok(source.indexOf('autocomplete: "username"') < source.indexOf('autocomplete: "new-password"'));
  // 使えないリンクは、パスワードを打つ前に伝える。
  assert.match(source, /INVALID_SETUP_TOKEN/);
});

test("the teacher notebook has a feedback form that posts to /feedback and warns against names (WP-6)", () => {
  const teacher = stripComments(extractFunction(APP_SOURCE, "renderTeacher"));
  assert.match(teacher, /feedbackSection\(\)/);
  const source = stripComments(extractFunction(APP_SOURCE, "feedbackSection"));
  assert.match(source, /api\("\/feedback", \{ method: "POST", body: \{ body: text \} \}\)/);
  assert.match(source, /maxlength: FEEDBACK_MAX_CHARS/);
  assert.match(source, /だれのことか分かることは書かないでください/);
  // サーバーやブラウザの英語は出さない。
  assert.doesNotMatch(source, /\.message/);
  assert.match(APP_SOURCE, /const FEEDBACK_MAX_CHARS = 2000;/);
});
