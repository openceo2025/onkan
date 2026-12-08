"use strict";

// ログインまわりの画面の小道具（ui/session.js）と、エラー報告（monitoring.js）の検査（WP-3b）。
// - 参加リンク（#j=）と設定用リンク（#setup=）を読み分けること
// - エラー報告の href に # 以降（コードやトークン）を載せないこと
// - サーバーの英語の message を画面に出さず、code から 3 章 6 の言葉づかいの文にすること
// - 送れなかった練習結果を端末の置き場へ入れること（計画書 D5 の受け口）

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const loadSession = () => import(pathToFileURL(path.join(ROOT, "ui", "session.js")).href);
const loadStore = () => import(pathToFileURL(path.join(ROOT, "ui", "store.js")).href);

// 画面に出してはならない言葉。英語の message、技術用語。
const TECHNICAL = /[A-Za-z]{4,}|セッション|トークン|エラーコード|サーバー|HTTP|\d{3}\b/;

test("readLinkHash reads join and setup links and nothing else", async () => {
  const { readLinkHash } = await loadSession();
  assert.deepEqual(readLinkHash("#j=ABCDEFGHJK"), { kind: "join", value: "ABCDEFGHJK" });
  assert.deepEqual(readLinkHash("j=abcde-fghjk"), { kind: "join", value: "abcde-fghjk" });
  assert.deepEqual(readLinkHash("#setup=abc_DEF-123"), { kind: "setup", value: "abc_DEF-123" });
  assert.deepEqual(readLinkHash("#j=ABCDE%20FGHJK"), { kind: "join", value: "ABCDE FGHJK" });
  // 壊れた %エスケープでも落ちない。
  assert.deepEqual(readLinkHash("#j=AB%E0CD"), { kind: "join", value: "AB%E0CD" });
  for (const hash of ["", "#", "#view", "#j=", "#j=   ", "#setup=", "#join=ABC", "#x=1", "#jj=ABC", null, undefined]) {
    assert.equal(readLinkHash(hash), null, JSON.stringify(hash));
  }
});

test("joinLink puts the code after #", async () => {
  const { joinLink, formatJoinCode } = await loadSession();
  assert.equal(joinLink("https://onkan.example.com", "ABCDEFGHJK"), "https://onkan.example.com/#j=ABCDEFGHJK");
  assert.equal(joinLink("http://localhost:8080/", "ABCDEFGHJK"), "http://localhost:8080/#j=ABCDEFGHJK");
  assert.equal(formatJoinCode("ABCDEFGHJK"), "ABCDE-FGHJK");
  assert.equal(formatJoinCode("SHORT"), "SHORT");
});

test("errorText never shows the server's English message and follows the wording rules", async () => {
  const { ApiError, errorText, limitMessage } = await loadSession();
  const cases = [
    [401, "INVALID_JOIN_CODE", {}, 0],
    [401, "INVALID_CREDENTIALS", {}, 0],
    [400, "INVALID_SETUP_TOKEN", {}, 0],
    [400, "INVALID_PASSWORD", { min_length: 10, max_length: 1024 }, 0],
    [403, "STUDENT_LIMIT_REACHED", { plan: "free", limit: 3 }, 0],
    [429, "TOO_MANY_REQUESTS", { retry_after_seconds: 30 }, 30],
    [429, "TOO_MANY_REQUESTS", { retry_after_seconds: 900 }, 900],
    [401, "UNAUTHORIZED", {}, 0],
    [403, "FORBIDDEN_ORIGIN", {}, 0],
    [415, "UNSUPPORTED_MEDIA_TYPE", {}, 0],
    [500, "INTERNAL_ERROR", {}, 0],
    [404, "NOT_FOUND", {}, 0],
    [502, "", {}, 0]
  ];
  for (const [status, code, details, retryAfter] of cases) {
    const err = new ApiError({ status, code, details, retryAfter });
    for (const who of ["student", "teacher"]) {
      const text = errorText(err, { who });
      assert.ok(text.length > 0, `${code} ${who}`);
      assert.doesNotMatch(text, TECHNICAL, `${code} ${who}: ${text}`);
    }
  }
  // つながらなかった（fetch の例外）も言葉にする。
  assert.doesNotMatch(errorText(new TypeError("Failed to fetch"), { who: "student" }), TECHNICAL);
  assert.match(errorText(new TypeError("Failed to fetch"), { who: "teacher" }), /つながりませんでした/);

  // 上限の案内は /me の plan と student_limit を使う。
  const limit = errorText(new ApiError({ status: 403, code: "STUDENT_LIMIT_REACHED", details: { plan: "free", limit: 3 } }), { plan: "beta", limit: 30 });
  assert.match(limit, /30 人/);
  assert.match(limitMessage("free", 3), /無料のプラン.*3 人/);
  // 429 は Retry-After から待つ時間を言う。
  assert.match(errorText(new ApiError({ status: 429, code: "TOO_MANY_REQUESTS", retryAfter: 900 }), { who: "teacher" }), /15 分ほど/);
  assert.match(errorText(new ApiError({ status: 429, code: "TOO_MANY_REQUESTS", retryAfter: 20 }), { who: "teacher" }), /1 分ほど/);
  // 生徒の言葉はひらがな多め。あいことばの失敗は先生にたしかめるよう伝える。
  assert.match(errorText(new ApiError({ status: 401, code: "INVALID_JOIN_CODE" }), { who: "student" }), /あいことば/);
});

test("shouldKeepUnsent keeps results that can be sent again later", async () => {
  const { ApiError, shouldKeepUnsent } = await loadSession();
  assert.equal(shouldKeepUnsent(new TypeError("Failed to fetch")), true);
  assert.equal(shouldKeepUnsent(new ApiError({ status: 401, code: "UNAUTHORIZED" })), true);
  assert.equal(shouldKeepUnsent(new ApiError({ status: 503 })), true);
  assert.equal(shouldKeepUnsent(new ApiError({ status: 429, code: "TOO_MANY_REQUESTS" })), true);
  assert.equal(shouldKeepUnsent(new ApiError({ status: 400, code: "INVALID_REQUEST" })), false);
  assert.equal(shouldKeepUnsent(new ApiError({ status: 403, code: "FORBIDDEN" })), false);
});

test("keepUnsentResult stores results per account and keeps the newest 50", async () => {
  const memory = new Map();
  global.localStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
    removeItem: (k) => memory.delete(k)
  };
  try {
    const { keepUnsentResult, unsentResults } = await loadStore();
    assert.deepEqual(unsentResults("stu_a"), []);
    assert.equal(keepUnsentResult("stu_a", { accuracy: 0.5 }, "2026-12-08T00:00:00.000Z"), true);
    assert.deepEqual(unsentResults("stu_a"), [{ at: "2026-12-08T00:00:00.000Z", body: { accuracy: 0.5 } }]);
    assert.deepEqual(unsentResults("stu_b"), []);
    for (let i = 0; i < 60; i += 1) keepUnsentResult("stu_a", { i });
    const list = unsentResults("stu_a");
    assert.equal(list.length, 50);
    assert.equal(list.at(-1).body.i, 59);
    // 壊れた中身でも落ちない。
    memory.set("onkan.unsent.stu_c", "{oops");
    assert.deepEqual(unsentResults("stu_c"), []);
  } finally {
    delete global.localStorage;
  }
});

// monitoring.js はブラウザ用の IIFE。最小の window を作って読み込み、エラーを起こして送る中身を見る。
function loadMonitoring(href) {
  const listeners = {};
  const sent = [];
  const context = {
    window: {
      location: { href },
      addEventListener: (type, fn) => { listeners[type] = fn; }
    },
    navigator: {
      userAgent: "test",
      sendBeacon: (url, blob) => { sent.push({ url, blob }); return true; }
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    Blob: class { constructor(parts, opts) { this.text = parts.join(""); this.type = opts.type; } },
    fetch: () => Promise.resolve(),
    JSON,
    String
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "monitoring.js"), "utf8"), context);
  return { listeners, sent, context };
}

test("monitoring.js never sends the part after # (join codes and setup tokens)", () => {
  for (const href of [
    "https://onkan.example.com/#j=ABCDEFGHJK",
    "https://onkan.example.com/?x=1#setup=secret-token-value",
    "http://localhost:8080/#j=ABCDEFGHJK&setup=zz"
  ]) {
    const { listeners, sent } = loadMonitoring(href);
    listeners.error({ message: "boom", filename: href, lineno: 1, colno: 2 });
    listeners.unhandledrejection({ reason: "nope" });
    assert.equal(sent.length, 2);
    for (const { url, blob } of sent) {
      assert.equal(url, "/api/v1/client-errors");
      assert.equal(blob.type, "application/json");
      const body = JSON.parse(blob.text);
      assert.equal(body.href, href.slice(0, href.indexOf("#")));
      assert.doesNotMatch(body.href, /#|ABCDEFGHJK|secret/);
    }
  }
  // fetch で送る経路（sendBeacon の無いブラウザ）も同じ href を使う。
  const { listeners, context } = loadMonitoring("https://onkan.example.com/#j=ABCDEFGHJK");
  let fetched = null;
  context.navigator.sendBeacon = undefined;
  context.fetch = (url, init) => { fetched = JSON.parse(init.body); return Promise.resolve(); };
  listeners.error({ message: "boom" });
  assert.equal(fetched.href, "https://onkan.example.com/");
});
