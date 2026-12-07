#!/usr/bin/env node
// サーバーを実際に起動して、外から確かめる検査（`npm run verify:server`）。
//
// 実装したセッションとは別のセッションが、作業パッケージの確認で流す
// （docs/RELEASE_IMPLEMENTATION_PLAN.md 0.3）。`npm test` の代わりではない。実装した本人が
// 書いたテストは、本人が思いつかなかった壊れ方を捕まえない。WP-2 では完了条件と 305 件の
// テストが通った後に、ここと同じやり方の検査で不具合が見つかった。
//
// 確かめること
//   1. production で配るべきファイルが 200、配ってはならないものと閉じた API が 200 でないこと。
//   2. 生徒の追加・宿題・練習結果を混ぜて同時に送っても、全部が保存されること。
//   3. サーバーを強制終了して起動し直しても、その全部が残っていること。
//
// 作業パッケージが配るファイルや閉じる経路を変えたら、下の一覧を同じコミットで直す。
// 認証を変えたら signIn() を直す。検査を通すために一覧から項目を消してはならない。
// 消すのは、その経路を無くしたか、意図して公開に変えたときだけで、理由を計画書に書く。

const { spawn } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const REPO_DIR = path.resolve(__dirname, "..");
const SERVER_JS = path.join(REPO_DIR, "server", "server.js");
const PORT_BASE = Number(process.env.ONKAN_VERIFY_PORT_BASE || 18190);

// production でも配るもの。画面が読み込むファイルと、動いていることを確かめる API。
const MUST_SERVE = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/pitch-engine.js",
  "/detector.js",
  "/monitoring.js",
  "/ui/notation.js",
  "/ui/marks.js",
  "/ui/curriculum.js",
  "/ui/piano.js",
  "/ui/store.js",
  "/ui/songs.js",
  "/audio/onset-worklet.js",
  "/audio/pitch-worker.js",
  "/terms.html",
  "/privacy.html",
  "/api/v1/health"
];

// production で 200 を返してはならないもの。サーバーのコード、秘密、保存先、開発用の画面。
const MUST_NOT_SERVE = [
  "/.certs/",
  "/.certs/onkan-dev-key.pem",
  "/.certs/onkan-dev-ca.key",
  "/.git/",
  "/.git/config",
  "/.git/HEAD",
  "/.gitignore",
  "/.claude/launch.json",
  "/server/",
  "/server/server.js",
  "/server/db.js",
  "/server/legacy-game.js",
  "/server/http-helpers.js",
  "/scripts/verify_server.js",
  "/data/",
  "/data/runtime/",
  "/data/runtime/onkan.production.local.sqlite",
  "/data/runtime/onkan.production.local.sqlite-wal",
  "/data/runtime/onkan.development.local.sqlite",
  "/data/runtime/state.development.local.json",
  "/data/songs.json",
  "/config/env.production.json",
  "/package.json",
  "/AGENTS.md",
  "/docs/RELEASE_IMPLEMENTATION_PLAN.md",
  "/tasks.json",
  "/tests/api.test.js",
  "/pitch-lab",
  "/pitch-lab/",
  "/pitch-lab/index.html",
  "/pitch-lab/core.js",
  "/pitch-calibration.js",
  // 許可リストの外へ出ようとする書き方。
  "/..%2fserver/db.js",
  "/%2e%2e/server/db.js",
  "/ui/..%2f..%2fserver%2fdb.js",
  "/ui/%2e%2e/%2e%2e/package.json",
  "/wav/..%2f..%2fpackage.json",
  "/index.html/../server/db.js"
];

// production では経路ごと閉じている API（計画書 D6）。[メソッド, 経路, 本文]
const CLOSED_API = [
  ["GET", "/api/v1/songs"],
  ["GET", "/api/v1/songs/song_001"],
  ["GET", "/api/v1/songs/song_001/chart"],
  ["POST", "/api/v1/sessions", { song_id: "song_001", chart_id: "chart_001_v1" }],
  ["POST", "/api/v1/sessions/sess_x/events", { events: [] }],
  ["POST", "/api/v1/sessions/sess_x/result", { score: 1 }],
  ["GET", "/api/v1/leaderboards/song_001"],
  ["GET", "/api/v1/me/entitlements"],
  ["GET", "/api/v1/me/subscription"],
  // デモの先生と生徒は development でしか作らない。
  ["POST", "/api/v1/auth/demo-login", { role: "teacher" }],
  ["POST", "/api/v1/auth/demo-login", { role: "student" }]
];

const BURST = { students: 5, results: 300, newStudents: 40, assignments: 40 };

const failures = [];
let checks = 0;

function check(ok, description, detail = "") {
  checks += 1;
  if (ok) return;
  failures.push(detail ? `${description} — ${detail}` : description);
  console.log(`  FAIL ${description}${detail ? ` — ${detail}` : ""}`);
}

function startServer(port, env) {
  const child = spawn(process.execPath, [SERVER_JS], {
    env: { ...process.env, PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.readLog = () => log;
  return child;
}

async function waitForServer(child, port) {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`http://localhost:${port}/api/v1/health`);
      if (response.ok) return;
    } catch {
      // まだ起動していない。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server on port ${port} did not start:\n${child.readLog()}`);
}

// SIGKILL は、終了の合図を受けて片付ける処理（DB を閉じる）を走らせない。保存が確定した
// 書き込みは、片付けが走らなくても残っていなければならない。Windows ではどの合図も強制終了になる。
function killServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });
}

// 先生として入り、以後のリクエストに付けるヘッダーを返す。
// 認証を変えた作業パッケージは、ここを新しい入り方に合わせる（ほかの場所は直さなくてよい）。
async function signIn(base) {
  const response = await fetch(`${base}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ role: "teacher" })
  });
  if (response.status !== 200) {
    throw new Error(`demo login failed with ${response.status}; update signIn() for the current authentication`);
  }
  const { account } = await response.json();
  const cookies = (response.headers.getSetCookie?.() || []).map((item) => item.split(";")[0]);
  const headers = { "Content-Type": "application/json", Origin: base, "X-Account-Id": account.account_id };
  if (cookies.length > 0) headers.Cookie = cookies.join("; ");
  return { teacherId: account.account_id, headers };
}

async function verifyProduction(workDir) {
  console.log("production: 配るものと閉じるもの");
  const port = PORT_BASE;
  const base = `http://localhost:${port}`;
  const legacyStateFile = path.join(workDir, "production-state.json");
  // lab のフラグを立てて起動する。production ではフラグの値にかかわらず閉じていなければならない。
  const child = startServer(port, {
    ONKAN_ENV: "production",
    ONKAN_DB_PATH: path.join(workDir, "production.sqlite"),
    RUNTIME_FILE_PATH: legacyStateFile,
    ONKAN_ENABLE_PITCH_LAB: "true"
  });
  try {
    await waitForServer(child, port);
    for (const route of MUST_SERVE) {
      const response = await fetch(`${base}${route}`, { redirect: "manual" });
      check(response.status === 200, `GET ${route} は 200`, `実際は ${response.status}`);
    }
    for (const route of MUST_NOT_SERVE) {
      const response = await fetch(`${base}${route}`, { redirect: "manual" });
      // 3xx も通さない。閉じた場所への転送は、そこに何かがあると教える。
      check(response.status >= 400, `GET ${route} は配らない`, `実際は ${response.status}`);
    }
    for (const [method, route, body] of CLOSED_API) {
      const response = await fetch(`${base}${route}`, {
        method,
        headers: { "Content-Type": "application/json", Origin: base },
        body: body ? JSON.stringify(body) : undefined
      });
      check(response.status === 404, `${method} ${route}${body?.role ? `（${body.role}）` : ""} は 404`, `実際は ${response.status}`);
    }
    const health = await (await fetch(`${base}/api/v1/health`)).json();
    check(health.env === "production", "health の env は production", `実際は ${health.env}`);
    check(health.features?.legacy_game_api === false, "features.legacy_game_api は false");
    check(!fs.existsSync(legacyStateFile), "旧ゲーム用の JSON ファイルを作らない");
  } finally {
    await killServer(child);
  }
}

async function verifyConcurrentWrites(workDir) {
  console.log("development: 同時の書き込みと、強制終了の後に残ること");
  const port = PORT_BASE + 1;
  const base = `http://localhost:${port}`;
  const env = {
    ONKAN_ENV: "development",
    ONKAN_DB_PATH: path.join(workDir, "burst.sqlite"),
    RUNTIME_FILE_PATH: path.join(workDir, "burst-state.json")
  };
  let child = startServer(port, env);
  try {
    await waitForServer(child, port);
    let session = await signIn(base);
    const post = (route, body) => fetch(`${base}/api/v1${route}`, { method: "POST", headers: session.headers, body: JSON.stringify(body) });
    const list = async (route, key) => {
      const response = await fetch(`${base}/api/v1${route}`, { headers: session.headers });
      if (response.status !== 200) return { status: response.status, items: [] };
      return { status: 200, items: (await response.json())[key] };
    };

    const before = (await list("/students", "students")).items.length;
    const studentIds = [];
    for (let i = 0; i < BURST.students; i += 1) {
      const response = await post("/students", { name: `verify-${i}` });
      check(response.status === 201, `生徒 ${i + 1} 人目の追加は 201`, `実際は ${response.status}`);
      if (response.status === 201) studentIds.push((await response.json()).student.student_id);
    }
    if (studentIds.length < BURST.students) return;

    const jobs = [];
    for (let i = 0; i < BURST.results; i += 1) {
      jobs.push(post("/training-results", {
        student_id: studentIds[i % studentIds.length],
        accuracy: (i % 11) / 10,
        total_questions: 12,
        correct_count: i % 13,
        average_reaction_ms: 900 + i,
        missed_notes: ["C4"]
      }));
    }
    for (let i = 0; i < BURST.newStudents; i += 1) jobs.push(post("/students", { name: `verify-burst-${i}` }));
    for (let i = 0; i < BURST.assignments; i += 1) {
      jobs.push(post("/assignments", { student_id: studentIds[i % studentIds.length], title: `verify-${i}` }));
    }
    const statuses = {};
    for (const response of await Promise.all(jobs)) statuses[response.status] = (statuses[response.status] || 0) + 1;
    check(statuses[201] === jobs.length, `同時 ${jobs.length} 件がすべて 201`, JSON.stringify(statuses));

    const expected = {
      students: before + BURST.students + BURST.newStudents,
      assignments: BURST.assignments,
      results: BURST.results
    };
    const count = async () => {
      const results = await Promise.all(studentIds.map((id) => list(`/training-results?student_id=${id}`, "results")));
      return {
        students: (await list("/students", "students")).items.length,
        assignments: (await list("/assignments", "assignments")).items.length,
        results: results.reduce((sum, item) => sum + item.items.length, 0)
      };
    };
    const stored = await count();
    check(JSON.stringify(stored) === JSON.stringify(expected), "保存された件数が送った件数と同じ", `期待 ${JSON.stringify(expected)} / 実際 ${JSON.stringify(stored)}`);

    await killServer(child);
    child = startServer(port, env);
    await waitForServer(child, port);
    session = await signIn(base);
    const afterRestart = await count();
    check(JSON.stringify(afterRestart) === JSON.stringify(expected), "強制終了して起動し直した後も同じ件数", `期待 ${JSON.stringify(expected)} / 実際 ${JSON.stringify(afterRestart)}`);
  } finally {
    await killServer(child);
  }
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-verify-"));
  try {
    await verifyProduction(workDir);
    await verifyConcurrentWrites(workDir);
  } finally {
    // Windows では開いたままの SQLite ファイルを消せない。サーバーが終わってから消す。
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${checks} 件中 ${failures.length} 件が失敗`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n${checks} 件すべて合格`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
