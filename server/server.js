const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CHART_DIR = path.join(DATA_DIR, "charts");
const CONFIG_DIR = path.join(ROOT_DIR, "config");
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
const ONKAN_ENV = process.env.ONKAN_ENV || "development";
const RUNTIME_FILE = process.env.RUNTIME_FILE_PATH || path.join(RUNTIME_DIR, `state.${ONKAN_ENV}.local.json`);
const SONGS_FILE = path.join(DATA_DIR, "songs.json");
const PORT = Number(process.env.PORT || 8080);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wav": "audio/wav",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

let runtimeState = {
  sessions: {},
  events: [],
  results: [],
  client_errors: [],
  webhook_events: [],
  entitlements: {}
};

let appConfig = {
  name: ONKAN_ENV,
  log_level: "info",
  features: {
    billing: false,
    leaderboard: true
  }
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendError(res, statusCode, code, message, details = {}) {
  sendJson(res, statusCode, {
    error: {
      code,
      message,
      details
    }
  });
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf-8");
  return JSON.parse(raw);
}

async function writeJson(filePath, obj) {
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(obj, null, 2), "utf-8");
  await fs.rename(tmpPath, filePath);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 2_000_000) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function getDeviceId(req) {
  const value = req.headers["x-device-id"];
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return "anonymous";
}

function normalizePathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function rankFromScore(score) {
  if (score >= 980000) return "SS";
  if (score >= 930000) return "S";
  if (score >= 850000) return "A";
  if (score >= 700000) return "B";
  return "C";
}

function maskDeviceName(deviceId) {
  return `Device-${deviceId.slice(0, 6)}`;
}

function getPeriodStart(period) {
  const now = new Date();
  const start = new Date(now);
  if (period === "daily") {
    start.setUTCHours(0, 0, 0, 0);
    return start;
  }
  if (period === "weekly") {
    const day = start.getUTCDay();
    const diff = (day + 6) % 7;
    start.setUTCDate(start.getUTCDate() - diff);
    start.setUTCHours(0, 0, 0, 0);
    return start;
  }
  return null;
}

function applyPeriod(results, period) {
  const periodStart = getPeriodStart(period);
  if (!periodStart) return results;
  return results.filter((result) => new Date(result.created_at) >= periodStart);
}

async function ensureRuntimeLoaded() {
  await fs.mkdir(RUNTIME_DIR, { recursive: true });
  try {
    appConfig = await readJson(path.join(CONFIG_DIR, `env.${ONKAN_ENV}.json`));
  } catch {
    // fallback to default config when env file is missing
  }
  try {
    runtimeState = await readJson(RUNTIME_FILE);
  } catch {
    runtimeState = {
      sessions: {},
      events: [],
      results: [],
      client_errors: [],
      webhook_events: [],
      entitlements: {}
    };
    await writeJson(RUNTIME_FILE, runtimeState);
  }
}

async function saveRuntime() {
  await writeJson(RUNTIME_FILE, runtimeState);
}

function getEntitlementsForDevice(deviceId) {
  if (!runtimeState.entitlements[deviceId]) {
    runtimeState.entitlements[deviceId] = {
      subscription: {
        status: "inactive",
        plan: null,
        valid_until: null
      },
      contents: []
    };
  }
  return runtimeState.entitlements[deviceId];
}

function hasContentAccess(song, entitlements) {
  if (song.is_free) return true;
  if (entitlements.subscription.status === "active") return true;
  return entitlements.contents.some((item) => item.content_id === song.song_id);
}

async function getSongsWithAccess(deviceId) {
  const { songs } = await readJson(SONGS_FILE);
  const entitlements = getEntitlementsForDevice(deviceId);
  return songs.map((song) => {
    const isLocked = !hasContentAccess(song, entitlements);
    return {
      ...song,
      is_locked: isLocked
    };
  });
}

async function getChart(chartId) {
  const filePath = path.join(CHART_DIR, `${chartId}.json`);
  return readJson(filePath);
}

async function handleApi(req, res, url) {
  const method = req.method || "GET";
  const deviceId = getDeviceId(req);
  const pathname = normalizePathname(url.pathname);
  const parts = pathname.split("/").filter(Boolean);
  const route = `/${parts.join("/")}`;

  if (method === "GET" && route === "/api/v1/health") {
    sendJson(res, 200, {
      status: "ok",
      time: new Date().toISOString(),
      version: "0.1.0",
      env: ONKAN_ENV,
      features: appConfig.features
    });
    return;
  }

  if (method === "GET" && route === "/api/v1/songs") {
    const difficulty = url.searchParams.get("difficulty");
    const freeOnly = url.searchParams.get("free_only");
    let songs = await getSongsWithAccess(deviceId);
    if (difficulty) {
      songs = songs.filter((song) => song.difficulty === difficulty);
    }
    if (freeOnly === "true") {
      songs = songs.filter((song) => song.is_free);
    }
    sendJson(res, 200, { songs });
    return;
  }

  if (method === "GET" && parts.length === 4 && parts[0] === "api" && parts[1] === "v1" && parts[2] === "songs") {
    const songId = parts[3];
    const songs = await getSongsWithAccess(deviceId);
    const song = songs.find((item) => item.song_id === songId);
    if (!song) {
      sendError(res, 404, "SONG_NOT_FOUND", "song was not found", { song_id: songId });
      return;
    }
    sendJson(res, 200, song);
    return;
  }

  if (
    method === "GET" &&
    parts.length === 5 &&
    parts[0] === "api" &&
    parts[1] === "v1" &&
    parts[2] === "songs" &&
    parts[4] === "chart"
  ) {
    const songId = parts[3];
    const songs = await getSongsWithAccess(deviceId);
    const song = songs.find((item) => item.song_id === songId);
    if (!song) {
      sendError(res, 404, "SONG_NOT_FOUND", "song was not found", { song_id: songId });
      return;
    }
    if (song.is_locked) {
      sendError(res, 403, "CONTENT_LOCKED", "song is locked", { song_id: songId });
      return;
    }
    const chart = await getChart(song.chart_id);
    sendJson(res, 200, chart);
    return;
  }

  if (method === "POST" && route === "/api/v1/sessions") {
    const body = await parseBody(req);
    if (!body.song_id || !body.chart_id) {
      sendError(res, 400, "INVALID_REQUEST", "song_id and chart_id are required", {
        song_id: body.song_id,
        chart_id: body.chart_id
      });
      return;
    }
    const sessionId = `sess_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    runtimeState.sessions[sessionId] = {
      session_id: sessionId,
      song_id: body.song_id,
      chart_id: body.chart_id,
      client: body.client || {},
      calibration: body.calibration || {},
      started_at: new Date().toISOString(),
      status: "active",
      device_id: deviceId
    };
    await saveRuntime();
    sendJson(res, 201, {
      session_id: sessionId,
      started_at: runtimeState.sessions[sessionId].started_at
    });
    return;
  }

  if (
    method === "POST" &&
    parts.length === 5 &&
    parts[0] === "api" &&
    parts[1] === "v1" &&
    parts[2] === "sessions" &&
    parts[4] === "events"
  ) {
    const sessionId = parts[3];
    const session = runtimeState.sessions[sessionId];
    if (!session) {
      sendError(res, 404, "SESSION_NOT_FOUND", "session was not found", { session_id: sessionId });
      return;
    }
    const body = await parseBody(req);
    const events = Array.isArray(body.events) ? body.events : [];
    const now = new Date().toISOString();
    for (const event of events) {
      runtimeState.events.push({
        ...event,
        session_id: sessionId,
        song_id: session.song_id,
        device_id: session.device_id,
        created_at: now
      });
    }
    await saveRuntime();
    sendJson(res, 202, { accepted: events.length });
    return;
  }

  if (
    method === "POST" &&
    parts.length === 5 &&
    parts[0] === "api" &&
    parts[1] === "v1" &&
    parts[2] === "sessions" &&
    parts[4] === "result"
  ) {
    const sessionId = parts[3];
    const session = runtimeState.sessions[sessionId];
    if (!session) {
      sendError(res, 404, "SESSION_NOT_FOUND", "session was not found", { session_id: sessionId });
      return;
    }
    const body = await parseBody(req);
    if (typeof body.score !== "number") {
      sendError(res, 400, "INVALID_REQUEST", "score is required", { field: "score" });
      return;
    }
    const resultId = `res_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const rank = rankFromScore(body.score);
    const currentResult = {
      result_id: resultId,
      session_id: sessionId,
      song_id: session.song_id,
      chart_id: session.chart_id,
      score: body.score,
      max_combo: Number(body.max_combo || 0),
      counts: body.counts || {},
      accuracy: Number(body.accuracy || 0),
      clear: Boolean(body.clear),
      rank,
      device_id: session.device_id,
      created_at: new Date().toISOString()
    };
    const previousBest = runtimeState.results
      .filter((item) => item.song_id === session.song_id && item.device_id === session.device_id)
      .reduce((max, item) => Math.max(max, item.score), 0);
    runtimeState.results.push(currentResult);
    runtimeState.sessions[sessionId].status = "finished";
    await saveRuntime();
    sendJson(res, 201, {
      result_id: resultId,
      rank,
      best_score_updated: body.score > previousBest
    });
    return;
  }

  if (
    method === "GET" &&
    parts.length === 4 &&
    parts[0] === "api" &&
    parts[1] === "v1" &&
    parts[2] === "leaderboards"
  ) {
    const songId = parts[3];
    const period = url.searchParams.get("period") || "all";
    const filtered = applyPeriod(runtimeState.results.filter((item) => item.song_id === songId), period);
    const sorted = filtered.sort((a, b) => b.score - a.score).slice(0, 50);
    const entries = sorted.map((item, index) => ({
      rank: index + 1,
      user_name: maskDeviceName(item.device_id),
      score: item.score,
      accuracy: item.accuracy,
      played_at: item.created_at
    }));
    sendJson(res, 200, {
      song_id: songId,
      period,
      entries
    });
    return;
  }

  if (method === "GET" && route === "/api/v1/me/entitlements") {
    const entitlements = getEntitlementsForDevice(deviceId);
    sendJson(res, 200, {
      device_id: deviceId,
      subscription: entitlements.subscription,
      contents: entitlements.contents
    });
    return;
  }

  if (method === "GET" && route === "/api/v1/me/subscription") {
    const entitlements = getEntitlementsForDevice(deviceId);
    sendJson(res, 200, {
      device_id: deviceId,
      subscription: entitlements.subscription
    });
    return;
  }

  if (method === "POST" && route === "/api/v1/billing/checkout-session") {
    if (!appConfig.features.billing) {
      sendError(
        res,
        403,
        "FORBIDDEN",
        "billing feature disabled in this environment",
        { env: ONKAN_ENV }
      );
      return;
    }
    sendError(
      res,
      501,
      "BILLING_NOT_CONFIGURED",
      "Stripe checkout is not configured in this environment",
      {
        required: [
          "STRIPE_SECRET_KEY",
          "STRIPE_WEBHOOK_SECRET"
        ]
      }
    );
    return;
  }

  if (method === "POST" && route === "/api/v1/billing/webhook") {
    const body = await parseBody(req);
    runtimeState.webhook_events.push({
      body,
      received_at: new Date().toISOString()
    });
    await saveRuntime();
    sendJson(res, 202, { accepted: true });
    return;
  }

  if (method === "POST" && route === "/api/v1/client-errors") {
    const body = await parseBody(req);
    runtimeState.client_errors.push({
      ...body,
      device_id: deviceId,
      created_at: new Date().toISOString()
    });
    await saveRuntime();
    sendJson(res, 202, { accepted: true });
    return;
  }

  sendError(res, 404, "NOT_FOUND", "route not found", { route });
}

function safeFilePathFromUrl(urlPath) {
  const normalizedPath = normalizePathname(urlPath);
  const candidate = normalizedPath === "/" ? "/index.html" : normalizedPath;
  const filePath = path.normalize(path.join(ROOT_DIR, candidate));
  if (!filePath.startsWith(ROOT_DIR)) {
    return null;
  }
  return filePath;
}

async function handleStatic(req, res, url) {
  const filePath = safeFilePathFromUrl(url.pathname);
  if (!filePath) {
    sendError(res, 403, "FORBIDDEN", "invalid path");
    return;
  }
  try {
    const stat = await fs.stat(filePath);
    const finalPath = stat.isDirectory() ? path.join(filePath, "index.html") : filePath;
    const data = await fs.readFile(finalPath);
    const ext = path.extname(finalPath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": data.length
    });
    res.end(data);
  } catch {
    sendError(res, 404, "FILE_NOT_FOUND", "static file not found", { path: url.pathname });
  }
}

async function requestHandler(req, res) {
  const host = req.headers.host || `localhost:${PORT}`;
  const url = new URL(req.url || "/", `http://${host}`);

  try {
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    await handleStatic(req, res, url);
  } catch (err) {
    sendError(res, 500, "INTERNAL_ERROR", "unexpected server error", {
      message: err instanceof Error ? err.message : "unknown"
    });
  }
}

async function start() {
  await ensureRuntimeLoaded();
  const server = http.createServer(requestHandler);
  server.listen(PORT, () => {
    console.log(`Onkan server listening on http://localhost:${PORT} (${ONKAN_ENV})`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
