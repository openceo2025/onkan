const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs/promises");

const TEST_PORT = 18080;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const DEVICE_ID = "test-device-001";
const SERVER_PATH = path.join(__dirname, "..", "server", "server.js");
const RUNTIME_DIR = path.join(__dirname, "..", "data", "runtime");
const TEST_RUNTIME_FILE = path.join(RUNTIME_DIR, "state.test.json");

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

async function startServer(port, env) {
  const runtimeFile = path.join(RUNTIME_DIR, `state.port-${port}.local.json`);
  await fs.writeFile(runtimeFile, JSON.stringify({}), "utf8");
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: String(port), RUNTIME_FILE_PATH: runtimeFile, ...env },
    stdio: "pipe"
  });
  extraServers.push({ child, runtimeFile });
  await waitForServer(`http://localhost:${port}`);
  return `http://localhost:${port}`;
}

test.before(async () => {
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
      RUNTIME_FILE_PATH: TEST_RUNTIME_FILE
    },
    stdio: "pipe"
  });
  await waitForServer();
});

test("demo accounts can manage students, assignments, and training progress", async () => {
  const loginRes = await fetch(`${BASE_URL}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "teacher" })
  });
  assert.equal(loginRes.status, 200);
  const { account } = await loginRes.json();
  assert.equal(account.role, "teacher");

  const studentRes = await fetch(`${BASE_URL}/api/v1/students`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Account-Id": account.account_id
    },
    body: JSON.stringify({ name: "Test Student", level: "初級" })
  });
  assert.equal(studentRes.status, 201);
  const { student } = await studentRes.json();

  const assignmentRes = await fetch(`${BASE_URL}/api/v1/assignments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Account-Id": account.account_id
    },
    body: JSON.stringify({
      student_id: student.student_id,
      title: "C4-G4 reading",
      note_range: "C4-G4"
    })
  });
  assert.equal(assignmentRes.status, 201);
  const { assignment } = await assignmentRes.json();

  const resultRes = await fetch(`${BASE_URL}/api/v1/training-results`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Account-Id": student.student_id
    },
    body: JSON.stringify({
      assignment_id: assignment.assignment_id,
      total_questions: 12,
      correct_count: 10,
      accuracy: 0.833,
      average_reaction_ms: 1420,
      missed_notes: ["F4", "B4"]
    })
  });
  assert.equal(resultRes.status, 201);

  const progressRes = await fetch(`${BASE_URL}/api/v1/progress?student_id=${student.student_id}`, {
    headers: { "X-Account-Id": account.account_id }
  });
  assert.equal(progressRes.status, 200);
  const progress = await progressRes.json();
  assert.equal(progress.progress.sessions, 1);
  assert.equal(progress.progress.average_reaction_ms, 1420);
});

test("student ownership is enforced for teacher operations", async () => {
  const loginRes = await fetch(`${BASE_URL}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "teacher" })
  });
  const { account } = await loginRes.json();
  const headers = {
    "Content-Type": "application/json",
    "X-Account-Id": account.account_id
  };

  const assignmentRes = await fetch(`${BASE_URL}/api/v1/assignments`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      student_id: "student_not_owned",
      title: "Unauthorized assignment"
    })
  });
  assert.equal(assignmentRes.status, 403);

  const resultRes = await fetch(`${BASE_URL}/api/v1/training-results`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      student_id: "student_not_owned",
      total_questions: 12,
      correct_count: 12,
      accuracy: 1
    })
  });
  assert.equal(resultRes.status, 403);

  const progressRes = await fetch(`${BASE_URL}/api/v1/progress?student_id=student_not_owned`, {
    headers: { "X-Account-Id": account.account_id }
  });
  assert.equal(progressRes.status, 403);
});

test("demo login rejects unknown roles", async () => {
  const response = await fetch(`${BASE_URL}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "admin" })
  });
  assert.equal(response.status, 400);
});

test.after(async () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
  for (const { child, runtimeFile } of extraServers) {
    if (!child.killed) child.kill();
    await fs.rm(runtimeFile, { force: true });
  }
  await fs.rm(TEST_RUNTIME_FILE, { force: true });
});

test("GET /api/v1/health returns ok", async () => {
  const response = await fetch(`${BASE_URL}/api/v1/health`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "ok");
});

test("only intended frontend static assets are served", async () => {
  const allowedPaths = [
    "/",
    "/index.html",
    "/styles.css",
    "/app.js",
    "/pitch-engine.js",
    "/detector.js",
    "/monitoring.js",
    "/audio/onset-worklet.js",
    "/audio/pitch-worker.js",
    "/terms.html",
    "/privacy.html",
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
      "X-Device-Id": DEVICE_ID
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
      "X-Device-Id": DEVICE_ID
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
