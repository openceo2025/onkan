const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const fs = require("node:fs/promises");

const TEST_PORT = 18080;
const BASE_URL = `http://localhost:${TEST_PORT}`;
const DEVICE_ID = "test-device-001";
const SERVER_PATH = path.join(__dirname, "..", "server", "server.js");
const TEST_RUNTIME_FILE = path.join(__dirname, "..", "data", "runtime", "state.test.json");

let serverProcess;

async function waitForServer() {
  const maxRetry = 30;
  for (let i = 0; i < maxRetry; i += 1) {
    try {
      const res = await fetch(`${BASE_URL}/api/v1/health`);
      if (res.ok) {
        return;
      }
    } catch {
      // server startup polling
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("server did not start in time");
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
        entitlements: {}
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

test.after(async () => {
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
  await fs.rm(TEST_RUNTIME_FILE, { force: true });
});

test("GET /api/v1/health returns ok", async () => {
  const response = await fetch(`${BASE_URL}/api/v1/health`);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.status, "ok");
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
