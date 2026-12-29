const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");
const { createHttpSession } = require("./helpers/http-session");
const { runAdmin } = require("./helpers/onkan-server");

const TEST_PORT = 18080;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const DEVICE_ID = "test-device-001";
const SERVER_PATH = path.join(__dirname, "..", "server", "server.js");
const RUNTIME_DIR = path.join(__dirname, "..", "data", "runtime");
const TEST_RUNTIME_FILE = path.join(RUNTIME_DIR, "state.test.json");
// 先生・生徒・練習結果の保存先（SQLite）。サーバーのプロセスごとに別のファイルを渡す。
// Windows では開いたままの SQLite ファイルを消せないので、片付けはプロセスが終わってから行う。
const TEST_DB_DIR = path.join(os.tmpdir(), `onkan-api-test-${process.pid}`);
const TEST_DB_FILE = path.join(TEST_DB_DIR, "main.sqlite");

// pitch-lab の配信は環境変数で切り替わるので、条件ごとに別プロセスで検証する。
const LAB_ENABLED_PORT = 18081;
const LAB_DISABLED_PORT = 18082;
const LAB_PRODUCTION_PORT = 18083;
const LAB_URLS = [
  "/pitch-lab",
  "/pitch-lab/",
  "/pitch-lab/index.html",
  "/pitch-lab/styles.css",
  "/pitch-lab/core.js",
  "/pitch-lab/app.js",
  // T-608: lab の環境キャリブレーションだけが読み込む。通常画面はまだ使わない。
  "/pitch-calibration.js"
];

let serverProcess;
const extraServers = [];

async function waitForServer(baseUrl = BASE_URL) {
  const maxRetry = 30;
  for (let i = 0; i < maxRetry; i += 1) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // server startup polling
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start in time: ${baseUrl}`);
}

async function startServer(port, env, { dbFile = path.join(TEST_DB_DIR, `port-${port}.sqlite`) } = {}) {
  const runtimeFile = path.join(RUNTIME_DIR, `state.port-${port}.local.json`);
  await fs.writeFile(runtimeFile, JSON.stringify({}), "utf8");
  // staging と production は ONKAN_PUBLIC_ORIGIN が無いと起動しない（WP-3a）。手元のシェルの値は効かせない。
  const publicOrigin = env.ONKAN_ENV && env.ONKAN_ENV !== "development" ? `http://localhost:${port}` : "";
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: String(port), RUNTIME_FILE_PATH: runtimeFile, ONKAN_DB_PATH: dbFile, ONKAN_PUBLIC_ORIGIN: publicOrigin, ONKAN_TRUST_PROXY: "false", ...env },
    stdio: "pipe"
  });
  extraServers.push({ child, runtimeFile });
  await waitForServer(`http://localhost:${port}`);
  return `http://localhost:${port}`;
}

async function stopServer(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill();
  await exited;
}

test.before(async () => {
  await fs.mkdir(TEST_DB_DIR, { recursive: true });
  await fs.writeFile(
    TEST_RUNTIME_FILE,
    JSON.stringify(
      {
        sessions: {},
        events: [],
        results: [],
        client_errors: [],
        webhook_events: [],
        entitlements: {},
        accounts: [],
        students: [],
        assignments: [],
        training_results: []
      },
      null,
      2
    )
  );
  serverProcess = spawn(process.execPath, [SERVER_PATH], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      ONKAN_ENV: "development",
      RUNTIME_FILE_PATH: TEST_RUNTIME_FILE,
      ONKAN_DB_PATH: TEST_DB_FILE,
      ONKAN_PUBLIC_ORIGIN: "",
      ONKAN_TRUST_PROXY: "false"
    },
    stdio: "pipe"
  });
  await waitForServer();
  // デモの先生は free（生徒 3 人まで。計画書 D4）。このファイルのテストはデモの先生に生徒を足していくので、
  // 上限に当たらないよう beta にしておく。上限そのものは tests/auth.test.js が確かめる。
  const plan = await runAdmin(["set-plan", "--email", "teacher@example.com", "--plan", "beta"], {
    ONKAN_ENV: "development",
    ONKAN_DB_PATH: TEST_DB_FILE
  });
  assert.equal(plan.code, 0, plan.stderr);
});

// WP-3a から、認証はクッキーのセッション（tests/helpers/http-session.js が持ち回る）。以前は
// X-Account-Id ヘッダーに ID を書いていた。生徒は先生が追加したときの参加コードで入る。
test("demo accounts can manage students, assignments, and training progress", async () => {
  const teacher = createHttpSession(BASE_URL);
  const loginRes = await teacher.post("/api/v1/auth/demo-login", { role: "teacher" });
  assert.equal(loginRes.status, 200);
  const { account } = loginRes.body;
  assert.equal(account.role, "teacher");

  const studentRes = await teacher.post("/api/v1/students", { name: "Test Student", level: "初級" });
  assert.equal(studentRes.status, 201);
  const { student } = studentRes.body;

  const assignmentRes = await teacher.post("/api/v1/assignments", {
    student_id: student.student_id,
    title: "C4-G4 reading",
    note_range: "C4-G4"
  });
  assert.equal(assignmentRes.status, 201);
  const { assignment } = assignmentRes.body;

  const studentSession = createHttpSession(BASE_URL);
  assert.equal((await studentSession.post("/api/v1/auth/join", { code: student.join_code })).status, 200);
  const resultRes = await studentSession.post("/api/v1/training-results", {
    assignment_id: assignment.assignment_id,
    total_questions: 12,
    correct_count: 10,
    accuracy: 0.833,
    average_reaction_ms: 1420,
    missed_notes: ["F4", "B4"]
  });
  assert.equal(resultRes.status, 201);

  const progressRes = await teacher.get(`/api/v1/progress?student_id=${student.student_id}`);
  assert.equal(progressRes.status, 200);
  const progress = progressRes.body;
  assert.equal(progress.progress.sessions, 1);
  assert.equal(progress.progress.average_reaction_ms, 1420);
});

test("student ownership is enforced for teacher operations", async () => {
  const teacher = createHttpSession(BASE_URL);
  assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);

  const assignmentRes = await teacher.post("/api/v1/assignments", {
    student_id: "student_not_owned",
    title: "Unauthorized assignment"
  });
  assert.equal(assignmentRes.status, 403);

  const resultRes = await teacher.post("/api/v1/training-results", {
    student_id: "student_not_owned",
    total_questions: 12,
    correct_count: 12,
    accuracy: 1
  });
  assert.equal(resultRes.status, 403);

  const progressRes = await teacher.get("/api/v1/progress?student_id=student_not_owned");
  assert.equal(progressRes.status, 403);

  // 生徒の変更（WP-3a で増えた経路）も、自分の生徒でなければ断る。
  assert.equal((await teacher.patch("/api/v1/students/student_not_owned", { archived: true })).status, 403);
  assert.equal((await teacher.post("/api/v1/students/student_not_owned/join-code")).status, 403);
});

test("demo login rejects unknown roles", async () => {
  const response = await createHttpSession(BASE_URL).post("/api/v1/auth/demo-login", { role: "admin" });
  assert.equal(response.status, 400);
});

test.after(async () => {
  if (serverProcess) {
    await stopServer(serverProcess);
  }
  for (const { child, runtimeFile } of extraServers) {
    await stopServer(child);
    await fs.rm(runtimeFile, { force: true });
  }
  await fs.rm(TEST_RUNTIME_FILE, { force: true });
  // -wal と -shm も含めて、プロセスが全部終わってから消す。
  await fs.rm(TEST_DB_DIR, { recursive: true, force: true });
});

test("GET /api/v1/health returns ok", async () => {
  const response = await fetch(`${BASE_URL}/api/v1/health`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "ok");
});

test("rhythm page has no microphone permission or connection to the classroom API", async () => {
  const response = await fetch(BASE_URL + "/rhythm.html");
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Permissions-Policy"), /microphone=\(\)/);
  assert.match(response.headers.get("Content-Security-Policy"), /connect-src 'none'/);
  assert.equal(response.headers.get("Set-Cookie"), null);
  const notebook = await fetch(BASE_URL + "/");
  assert.match(notebook.headers.get("Permissions-Policy"), /microphone=\(self\)/);
  assert.match(notebook.headers.get("Content-Security-Policy"), /connect-src 'self'/);
});

test("only intended frontend static assets are served", async () => {
  const allowedPaths = [
    "/",
    "/index.html",
    "/rhythm.html",
    "/rhythm.css",
    "/ui/rhythm.js",
    "/ui/rhythm-audio.js",
    "/ui/rhythm-score.js",
    "/ui/rhythm-library.js",
    "/ui/rhythm-catalog.js",
    "/styles.css",
    "/app.js",
    "/pitch-engine.js",
    "/detector.js",
    "/monitoring.js",
    "/ui/session.js",
    "/ui/sync.js",
    "/ui/store.js",
    "/audio/onset-worklet.js",
    "/audio/pitch-worker.js",
    "/terms.html",
    "/privacy.html",
    "/contact.html",
    "/ui/contact.js",
    "/ui/contact-rules.js",
    "/wav/040.wav",
    "/legacy/original/",
    "/legacy/original/index.html",
    "/legacy/original/styles.css",
    "/legacy/original/score.js",
    "/legacy/original/pitch-engine.js",
    "/legacy/original/eq.js",
    "/legacy/original/piano.js",
    "/legacy/original/training.js",
    "/legacy/original/wav/040.wav"
  ];

  for (const assetPath of allowedPaths) {
    const response = await fetch(`${BASE_URL}${assetPath}`);
    assert.equal(response.status, 200, `${assetPath} should be publicly readable`);
  }

  // 末尾スラッシュ無しで index.html を返すと、ページ内の相対パスが一つ上の階層に解決される。
  const legacyRedirect = await fetch(`${BASE_URL}/legacy/original`, { redirect: "manual" });
  assert.equal(legacyRedirect.status, 308, "/legacy/original should redirect to the trailing slash");
  assert.equal(legacyRedirect.headers.get("location"), "/legacy/original/");
});

test("repository internals and local secrets are not served", async () => {
  const blockedPaths = [
    "/.certs/onkan-dev-ca-key.pem",
    "/.git/config",
    "/server/server.js",
    "/server/auth.js",
    "/server/rate-limit.js",
    "/server/settings.js",
    "/server/plans.js",
    "/server/notebook.js",
    "/ui/package.json",
    "/scripts/admin.js",
    "/data/runtime/state.test.json",
    "/data/runtime/state.development.local.json",
    "/package.json"
  ];

  for (const blockedPath of blockedPaths) {
    const response = await fetch(`${BASE_URL}${blockedPath}`);
    assert.equal(response.status, 404, `${blockedPath} must not be publicly readable`);
    const body = await response.json();
    assert.equal(body.error.code, "FILE_NOT_FOUND");
  }
});

test("the pitch lab is served only when development explicitly enables it", async () => {
  const base = await startServer(LAB_ENABLED_PORT, {
    ONKAN_ENV: "development",
    ONKAN_ENABLE_PITCH_LAB: "true"
  });

  const expectedTypes = {
    "/pitch-lab": "text/html; charset=utf-8",
    "/pitch-lab/": "text/html; charset=utf-8",
    "/pitch-lab/index.html": "text/html; charset=utf-8",
    "/pitch-lab/styles.css": "text/css; charset=utf-8",
    "/pitch-lab/core.js": "text/javascript; charset=utf-8",
    "/pitch-lab/app.js": "text/javascript; charset=utf-8",
    "/pitch-calibration.js": "text/javascript; charset=utf-8"
  };

  for (const labPath of LAB_URLS) {
    const response = await fetch(`${base}${labPath}`);
    assert.equal(response.status, 200, `${labPath} should be served when the lab is enabled`);
    assert.equal(response.headers.get("content-type"), expectedTypes[labPath], `${labPath} content-type`);
  }

  // 末尾スラッシュ無しの URL は index.html を直接返さず、必ず /pitch-lab/ へ寄せる。
  // ここを 200 で返すと ./styles.css と ./core.js がルート側に解決され、
  // スタイル無し・スクリプト 404 の壊れた画面になる。
  const labRedirect = await fetch(`${base}/pitch-lab`, { redirect: "manual" });
  assert.equal(labRedirect.status, 308, "/pitch-lab should redirect to the trailing slash");
  assert.equal(labRedirect.headers.get("location"), "/pitch-lab/");

  const labRedirectWithQuery = await fetch(`${base}/pitch-lab?mode=sweep`, { redirect: "manual" });
  assert.equal(labRedirectWithQuery.headers.get("location"), "/pitch-lab/?mode=sweep", "query must survive");

  // lab を有効にしても、allowlist の外は増やさない。
  const notWidened = [
    "/pitch-lab/%2e%2e/server/server.js",
    "/pitch-lab/%2e%2e%2fserver/server.js",
    "/pitch-lab/core.js.map",
    "/pitch-lab/README.md",
    "/pitch-labx",
    "/pitch-lab/sub/index.html",
    "/server/server.js",
    "/package.json"
  ];
  for (const blockedPath of notWidened) {
    const response = await fetch(`${base}${blockedPath}`);
    assert.notEqual(response.status, 200, `${blockedPath} must not be served`);
  }

  // 通常検出に必要な資産は lab とは無関係に配信され続ける。
  // 二段階検出の worklet / worker も lab フラグの内側には置かない。
  for (const assetPath of ["/", "/pitch-engine.js", "/detector.js", "/audio/onset-worklet.js", "/audio/pitch-worker.js"]) {
    const response = await fetch(`${base}${assetPath}`);
    assert.equal(response.status, 200, `${assetPath} must stay available`);
  }
});

test("the pitch lab is 404 when the development flag is absent", async () => {
  const base = await startServer(LAB_DISABLED_PORT, { ONKAN_ENV: "development" });

  for (const labPath of LAB_URLS) {
    const response = await fetch(`${base}${labPath}`);
    assert.equal(response.status, 404, `${labPath} must be 404 without the flag`);
    const body = await response.json();
    assert.equal(body.error.code, "FILE_NOT_FOUND");
  }

  const response = await fetch(`${base}/detector.js`);
  assert.equal(response.status, 200, "the normal detector asset must stay available");
});

test("production returns 404 for every pitch lab URL even when the flag is on", async () => {
  const base = await startServer(LAB_PRODUCTION_PORT, {
    ONKAN_ENV: "production",
    ONKAN_ENABLE_PITCH_LAB: "true"
  });

  for (const labPath of LAB_URLS) {
    const response = await fetch(`${base}${labPath}`);
    assert.equal(response.status, 404, `${labPath} must be 404 in production`);
  }

  // 本番でも通常の音程検出に必要な資産は 200 のままにする。
  for (const assetPath of [
    "/", "/index.html", "/pitch-engine.js", "/detector.js", "/app.js",
    "/audio/onset-worklet.js", "/audio/pitch-worker.js"
  ]) {
    const response = await fetch(`${base}${assetPath}`);
    assert.equal(response.status, 200, `${assetPath} must stay available in production`);
  }
});

test("GET /api/v1/songs returns seed songs", async () => {
  const response = await fetch(`${BASE_URL}/api/v1/songs`, {
    headers: {
      "X-Device-Id": DEVICE_ID
    }
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(Array.isArray(data.songs));
  assert.ok(data.songs.length >= 3);
});

test("session lifecycle and leaderboard", async () => {
  const createSessionRes = await fetch(`${BASE_URL}/api/v1/sessions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Id": DEVICE_ID,
      Origin: BASE_URL
    },
    body: JSON.stringify({
      song_id: "song_001",
      chart_id: "chart_001_v1",
      client: { platform: "test" },
      calibration: { latency_ms: 0 }
    })
  });
  assert.equal(createSessionRes.status, 201);
  const sessionPayload = await createSessionRes.json();
  assert.ok(sessionPayload.session_id);

  const resultRes = await fetch(`${BASE_URL}/api/v1/sessions/${sessionPayload.session_id}/result`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Id": DEVICE_ID,
      Origin: BASE_URL
    },
    body: JSON.stringify({
      score: 950000,
      max_combo: 88,
      counts: { perfect: 80, great: 8, good: 1, miss: 0 },
      accuracy: 0.95,
      clear: true
    })
  });
  assert.equal(resultRes.status, 201);
  const resultPayload = await resultRes.json();
  assert.equal(resultPayload.rank, "S");

  const leaderboardRes = await fetch(`${BASE_URL}/api/v1/leaderboards/song_001?period=all`, {
    headers: {
      "X-Device-Id": DEVICE_ID
    }
  });
  assert.equal(leaderboardRes.status, 200);
  const leaderboard = await leaderboardRes.json();
  assert.ok(Array.isArray(leaderboard.entries));
  assert.ok(leaderboard.entries.length >= 1);
});

// ---------------------------------------------------------------------------
// WP-2（T-703）: 保存先を SQLite へ移した後の振る舞い
// ---------------------------------------------------------------------------

const RESTART_PORT = 18084;
const LEGACY_PRODUCTION_PORT = 18085;
const RHYTHM_STAGING_PORT = 18086;
const RHYTHM_PRODUCTION_PORT = 18087;

// 旧ゲーム用 API（計画書 D6）。features.legacy_game_api が無効な環境では 1 つも登録しない。
const LEGACY_GAME_REQUESTS = [
  ["GET", "/api/v1/songs"],
  ["GET", "/api/v1/songs/song_001"],
  ["GET", "/api/v1/songs/song_001/chart"],
  ["POST", "/api/v1/sessions", { song_id: "song_001", chart_id: "chart_001_v1" }],
  ["POST", "/api/v1/sessions/sess_x/events", { events: [] }],
  ["POST", "/api/v1/sessions/sess_x/result", { score: 1 }],
  ["GET", "/api/v1/leaderboards/song_001"],
  ["GET", "/api/v1/me/entitlements"],
  ["GET", "/api/v1/me/subscription"]
];

// デモの先生として入ったセッション（クッキーを持ち回る）を返す。
async function demoTeacher(base) {
  const session = createHttpSession(base);
  const res = await session.post("/api/v1/auth/demo-login", { role: "teacher" });
  assert.equal(res.status, 200);
  return session;
}

// 先生が追加した生徒の参加コードで入ったセッションを返す。
async function joinAs(base, student) {
  const session = createHttpSession(base);
  const res = await session.post("/api/v1/auth/join", { code: student.join_code });
  assert.equal(res.status, 200);
  return session;
}

async function getJson(session, route) {
  const res = await session.get(route);
  assert.equal(res.status, 200, `${route} should be readable`);
  return res.body;
}

test("50 training results posted at the same time are all stored", async () => {
  const teacher = await demoTeacher(BASE_URL);
  const studentRes = await teacher.post("/api/v1/students", { name: "Concurrent Student" });
  assert.equal(studentRes.status, 201);
  const { student } = studentRes.body;
  const studentSession = await joinAs(BASE_URL, student);

  // JSON 1 ファイルのころは、同時の書き込みが固定名の一時ファイルを奪い合っていた（計画書 2.2）。
  const responses = await Promise.all(Array.from({ length: 50 }, (_, i) => studentSession.post(
    "/api/v1/training-results",
    { total_questions: 12, correct_count: i % 13, accuracy: (i % 13) / 12, average_reaction_ms: 1000 + i, missed_notes: [`C${4 + (i % 2)}`] }
  )));
  for (const res of responses) {
    assert.equal(res.status, 201);
  }
  const posted = responses.map((res) => res.body);
  const postedIds = new Set(posted.map(({ result }) => result.training_result_id));
  assert.equal(postedIds.size, 50, "every response carries its own result id");

  const { results } = await getJson(teacher, `/api/v1/training-results?student_id=${student.student_id}`);
  assert.equal(results.length, 50);
  assert.deepEqual(new Set(results.map((item) => item.training_result_id)), postedIds);

  const { progress } = await getJson(teacher, `/api/v1/progress?student_id=${student.student_id}`);
  assert.equal(progress.sessions, 50);
  assert.equal(progress.average_reaction_ms, Math.round(1000 + 49 / 2));
});

test("students, assignments and results survive a server restart", async () => {
  const dbFile = path.join(TEST_DB_DIR, "restart.sqlite");
  const base = await startServer(RESTART_PORT, { ONKAN_ENV: "development" }, { dbFile });
  const teacher = await demoTeacher(base);

  const studentRes = await teacher.post("/api/v1/students", { name: "Restart Student", email: "", level: "中級" });
  assert.equal(studentRes.status, 201);
  const { student } = studentRes.body;
  const studentSession = await joinAs(base, student);
  const assignmentRes = await teacher.post("/api/v1/assignments", {
    student_id: student.student_id,
    title: "線の音",
    mode: "single",
    note_range: "E4-F5",
    target_sessions: 4,
    due_date: "2026-12-14"
  });
  assert.equal(assignmentRes.status, 201);
  const { assignment } = assignmentRes.body;
  const resultRes = await studentSession.post("/api/v1/training-results", {
    assignment_id: assignment.assignment_id,
    mode: "single_notes",
    total_questions: 16,
    correct_count: 15,
    accuracy: 0.938,
    average_reaction_ms: 1312,
    weak_notes: [{ note: "F5", count: 1 }],
    missed_notes: ["F5"]
  });
  assert.equal(resultRes.status, 201);
  const { result } = resultRes.body;

  const before = {
    me: await getJson(studentSession, "/api/v1/me"),
    students: await getJson(teacher, "/api/v1/students"),
    teacherAssignments: await getJson(teacher, "/api/v1/assignments"),
    studentAssignments: await getJson(studentSession, "/api/v1/assignments"),
    results: await getJson(studentSession, "/api/v1/training-results"),
    progress: await getJson(teacher, `/api/v1/progress?student_id=${student.student_id}`)
  };
  assert.deepEqual(before.results.results, [result]);
  assert.deepEqual(before.studentAssignments.assignments, [assignment]);
  assert.ok(before.students.students.some((item) => item.student_id === student.student_id));

  const first = extraServers[extraServers.length - 1].child;
  await stopServer(first);
  // 同じ DB ファイルで起動し直す。マイグレーションは起動のたびに流れるので、2 回目の起動が
  // 「適用済みのマイグレーションをもう一度流しても壊れない」ことの確かめにもなる。
  const again = await startServer(RESTART_PORT, { ONKAN_ENV: "development" }, { dbFile });
  assert.equal(again, base);

  // セッションも DB にあるので、同じクッキーのまま読み直せる（入り直さない）。
  const after = {
    me: await getJson(studentSession, "/api/v1/me"),
    students: await getJson(teacher, "/api/v1/students"),
    teacherAssignments: await getJson(teacher, "/api/v1/assignments"),
    studentAssignments: await getJson(studentSession, "/api/v1/assignments"),
    results: await getJson(studentSession, "/api/v1/training-results"),
    progress: await getJson(teacher, `/api/v1/progress?student_id=${student.student_id}`)
  };
  assert.deepEqual(after.me, before.me);
  assert.deepEqual(after.students, before.students);
  assert.deepEqual(after.teacherAssignments, before.teacherAssignments);
  assert.deepEqual(after.studentAssignments, before.studentAssignments);
  assert.deepEqual(after.results, before.results);
  assert.deepEqual(after.progress, before.progress);

  // デモの先生と生徒は DB が空のときだけ作る。起動し直しても増えない。
  const demoStudents = after.students.students.filter((item) => item.student_id === "student_demo");
  assert.equal(demoStudents.length, 1);
});

test("staging and production hide the rhythm arcade: its files are 404 and health says rhythm_arcade false", async () => {
  // βの間は音あてビートを生徒に見せない（2026-12-23 のユーザーの決定。features.rhythm_arcade）。
  const { RHYTHM_ARCADE_FILES } = require("../scripts/server-checklist");
  for (const [port, env] of [[RHYTHM_STAGING_PORT, "staging"], [RHYTHM_PRODUCTION_PORT, "production"]]) {
    const base = await startServer(port, { ONKAN_ENV: env });
    const health = await (await fetch(`${base}/api/v1/health`)).json();
    assert.equal(health.features.rhythm_arcade, false, `${env} health must say rhythm_arcade false`);
    for (const route of RHYTHM_ARCADE_FILES) {
      const response = await fetch(`${base}${route}`);
      assert.equal(response.status, 404, `${route} must be 404 in ${env}`);
    }
    const notebook = await fetch(`${base}/app.js`);
    assert.equal(notebook.status, 200, `the notebook must stay available in ${env}`);
  }
});

test("development serves the rhythm arcade and says rhythm_arcade true", async () => {
  const health = await (await fetch(`${BASE_URL}/api/v1/health`)).json();
  assert.equal(health.features.rhythm_arcade, true);
});

test("production returns 404 for the legacy game API and creates no demo accounts", async () => {
  const base = await startServer(LEGACY_PRODUCTION_PORT, { ONKAN_ENV: "production" });

  for (const [method, route, body] of LEGACY_GAME_REQUESTS) {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "Content-Type": "application/json", "X-Device-Id": DEVICE_ID, Origin: base },
      body: body ? JSON.stringify(body) : undefined
    });
    assert.equal(response.status, 404, `${method} ${route} must be 404 in production`);
    const payload = await response.json();
    // 未知の経路と同じ応答にして、旧い機能があることを伏せる。
    assert.equal(payload.error.code, "NOT_FOUND", `${method} ${route} error code`);
  }

  const health = await fetch(`${base}/api/v1/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).features.legacy_game_api, false);

  // デモの先生と生徒は development でだけ作る。production ではデモログインの経路そのものが無い（WP-3a）。
  const demo = await createHttpSession(base).post("/api/v1/auth/demo-login", { role: "teacher" });
  assert.equal(demo.status, 404);
  assert.equal(demo.body.error.code, "NOT_FOUND");
  const me = await fetch(`${base}/api/v1/me`, { headers: { "X-Account-Id": "teacher_demo" } });
  assert.equal(me.status, 401);

  // 旧ゲームと関係のない書き込み口は production でも動く。
  const clientError = await fetch(`${base}/api/v1/client-errors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ type: "window_error", message: "test" })
  });
  assert.equal(clientError.status, 202);
});

test("the SQLite files under data/runtime are not served", async () => {
  for (const blockedPath of [
    "/data/runtime/onkan.development.local.sqlite",
    "/data/runtime/onkan.development.local.sqlite-wal",
    "/data/runtime/onkan.development.local.sqlite-shm",
    "/data/runtime/onkan.production.local.sqlite"
  ]) {
    const response = await fetch(`${BASE_URL}${blockedPath}`);
    assert.equal(response.status, 404, `${blockedPath} must not be publicly readable`);
  }
});
