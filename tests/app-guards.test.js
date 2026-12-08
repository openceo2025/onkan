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

async function runApi({ status, payload = {}, account = { account_id: "stu_a", role: "student" }, path: route, options }) {
  const { ApiError, shouldEndSession } = await loadSession();
  const requests = [];
  const lost = [];
  const app = { account };
  const api = appFunction("api", {
    app,
    ApiError,
    shouldEndSession,
    sessionLost: (err) => lost.push(err),
    fetch: async (url, init) => {
      requests.push({ url, init });
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
        headers: { get: (name) => (name === "Retry-After" ? "30" : null) }
      };
    },
    JSON,
    Number
  });
  let error = null;
  let value = null;
  try {
    value = await api(route, options);
  } catch (err) {
    error = err;
  }
  return { requests, lost, error, value, ApiError };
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

  assert.deepEqual(sendFailurePlan(new ApiError({ status: 401, code: "UNAUTHORIZED" })), { keep: true, toWelcome: true });
  assert.deepEqual(sendFailurePlan(new TypeError("Failed to fetch")), { keep: true, toWelcome: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 503 })), { keep: true, toWelcome: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 429, code: "TOO_MANY_REQUESTS" })), { keep: true, toWelcome: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 400, code: "INVALID_REQUEST" })), { keep: false, toWelcome: false });
  assert.deepEqual(sendFailurePlan(new ApiError({ status: 403, code: "FORBIDDEN" })), { keep: false, toWelcome: false });

  assert.match(unsentNotice(true), /のこっています/);
  assert.doesNotMatch(unsentNotice(false), /のこっています/);
  for (const text of [unsentNotice(true), unsentNotice(false)]) assert.doesNotMatch(text, TECHNICAL);
});

// finishPractice を、送信の結果を変えながら動かす。送っている間に別の生徒へ入れ替わる場合も作る。
async function runFinish({ fail, keepWorks = true, switchAccountWhileSending = false }) {
  const session = await loadSession();
  const { ApiError } = session;
  const app = {
    account: { account_id: "stu_a", role: "student", name: "A" },
    progress: { days: {}, steps: {}, songs: {}, stickers: [], noteStats: {} },
    practice: {
      config: { kind: "step", stepId: "doremi" },
      total: 12, correct: 11, reactions: [900, 1100], misses: ["C4"], bestCombo: 6,
      song: null, measure: false, pages: [], page: 0, index: 0
    }
  };
  const record = { sent: [], kept: [], lost: [], results: [] };
  const finishPractice = appFunction("finishPractice", {
    app,
    ApiError,
    unsentOwnerId: session.unsentOwnerId,
    sendFailurePlan: session.sendFailurePlan,
    unsentNotice: session.unsentNotice,
    shouldKeepUnsent: session.shouldKeepUnsent,
    STAMPS_TO_CLEAR: 3,
    STAMP_ACCURACY: 0.85,
    stopMic: () => {},
    saveLocal: () => {},
    todayKey: () => "2026-12-08",
    drawSticker: () => ({ id: "quarter-rose" }),
    api: async (route, options) => {
      record.sent.push({ route, options });
      if (switchAccountWhileSending) app.account = { account_id: "stu_b", role: "student", name: "B" };
      if (fail) throw fail(ApiError);
      return { result: {} };
    },
    keepUnsentResult: (owner, body) => {
      record.kept.push({ owner, body });
      return keepWorks;
    },
    sessionLost: (err, notice) => record.lost.push({ err, notice }),
    renderResult: (r) => record.results.push(r)
  });
  await finishPractice();
  return { ...record, session };
}

test("finishPractice keeps an unsent result for the student who practised, and returns to welcome only on 401", async () => {
  // 送れた: 置き場へは入れず、結果画面へ。
  const sent = await runFinish({ fail: null });
  assert.equal(sent.sent.length, 1);
  assert.equal(sent.sent[0].route, "/training-results");
  assert.equal(sent.sent[0].options.method, "POST");
  assert.equal(sent.sent[0].options.keepOn401, true, "the 401 is handled here, after the result is kept");
  assert.equal(sent.kept.length, 0);
  assert.equal(sent.lost.length, 0);
  assert.equal(sent.results.length, 1);
  assert.equal(sent.results[0].saved, true);

  // ログインが切れた（401）。送っている間に別の生徒（B）へ入れ替わっても、置き場は練習した A のもの。
  const expired = await runFinish({
    fail: (ApiError) => new ApiError({ status: 401, code: "UNAUTHORIZED" }),
    switchAccountWhileSending: true
  });
  assert.equal(expired.kept.length, 1);
  assert.equal(expired.kept[0].owner, "stu_a", "the result goes to the place of the student who practised, taken before sending");
  assert.deepEqual(expired.kept[0].body, expired.sent[0].options.body, "the very body that could not be sent is kept");
  assert.equal(expired.lost.length, 1, "returns to the welcome screen");
  assert.equal(expired.lost[0].notice, expired.session.unsentNotice(true));
  assert.equal(expired.results.length, 0, "no result screen after the session ended");

  // 置き場へ入れられなかった（保存できない端末）なら、そう言わない。
  const full = await runFinish({ fail: (ApiError) => new ApiError({ status: 401, code: "UNAUTHORIZED" }), keepWorks: false });
  assert.equal(full.lost[0].notice, full.session.unsentNotice(false));

  // つながらない・混んでいる・サーバーの不調: 置いて、結果画面へ（ようこそ画面へは戻さない）。
  for (const fail of [
    () => new TypeError("Failed to fetch"),
    (ApiError) => new ApiError({ status: 429, code: "TOO_MANY_REQUESTS" }),
    (ApiError) => new ApiError({ status: 503 })
  ]) {
    const result = await runFinish({ fail });
    assert.equal(result.kept.length, 1);
    assert.equal(result.kept[0].owner, "stu_a");
    assert.equal(result.lost.length, 0);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].saved, false);
  }

  // 値が不正（400）: 送り直しても通らないので置かない。
  const invalid = await runFinish({ fail: (ApiError) => new ApiError({ status: 400, code: "INVALID_REQUEST" }) });
  assert.equal(invalid.kept.length, 0);
  assert.equal(invalid.lost.length, 0);
  assert.equal(invalid.results[0].saved, false);
});

test("app.js captures the owner of an unsent result before it sends anything", () => {
  const source = stripComments(extractFunction(APP_SOURCE, "finishPractice"));
  const ownerAt = source.search(/const ownerId = unsentOwnerId\(app\.account\);/);
  const sendAt = source.indexOf("await api(\"/training-results\"");
  assert.ok(ownerAt >= 0, "finishPractice takes the owner with unsentOwnerId(app.account)");
  assert.ok(sendAt > ownerAt, "the owner is taken before the result is sent");
  assert.match(source, /keepUnsentResult\(ownerId, body\)/, "the result is kept under that owner");
  assert.doesNotMatch(source.slice(sendAt), /app\.account/, "nothing after sending reads app.account (it may be someone else by then)");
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
  assert.match(source, /micModeNotice\(cap\)/);
});
