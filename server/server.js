const http = require("node:http");
const https = require("node:https");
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

function parseBoolean(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());
}

const HTTPS_ENABLED = parseBoolean(process.env.ONKAN_HTTPS);
const HTTPS_CERT_FILE = process.env.ONKAN_CERT_FILE || path.join(ROOT_DIR, ".certs", "onkan-dev-cert.pem");
const HTTPS_KEY_FILE = process.env.ONKAN_KEY_FILE || path.join(ROOT_DIR, ".certs", "onkan-dev-key.pem");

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

const ROOT_PUBLIC_FILES = new Set([
  "/index.html",
  "/styles.css",
  "/app.js",
  "/pitch-engine.js",
  "/detector.js",
  "/monitoring.js",
  // 読譜手帳の画面部品（ES module）。
  "/ui/notation.js",
  "/ui/marks.js",
  "/ui/curriculum.js",
  "/ui/piano.js",
  "/ui/store.js",
  "/ui/songs.js",
  // T-605 の二段階検出資産。通常画面でも使うので lab フラグの内側へは置かない。
  "/audio/onset-worklet.js",
  "/audio/pitch-worker.js",
  "/terms.html",
  "/privacy.html"
]);

const LEGACY_PUBLIC_FILES = new Set([
  "/legacy/original/index.html",
  "/legacy/original/styles.css",
  "/legacy/original/score.js",
  "/legacy/original/pitch-engine.js",
  "/legacy/original/eq.js",
  "/legacy/original/piano.js",
  "/legacy/original/training.js"
]);

// 検出専用 lab（T-603）。開発環境で明示的に有効化したときだけ配信する。
// production ではフラグ値にかかわらず /pitch-lab 系をすべて 404 にする。
const PITCH_LAB_ENABLED = ONKAN_ENV !== "production" && parseBoolean(process.env.ONKAN_ENABLE_PITCH_LAB);

const PITCH_LAB_FILES = new Set([
  "/pitch-lab/index.html",
  "/pitch-lab/styles.css",
  "/pitch-lab/core.js",
  "/pitch-lab/app.js",
  // T-608 の環境キャリブレーション。いま読み込むのは lab だけなので lab 側の allowlist に置く。
  // 通常画面が使い始めたら ROOT_PUBLIC_FILES へ移す。
  "/pitch-calibration.js"
]);

// ディレクトリ形式の URL は末尾スラッシュへ寄せてから index.html を返す。
// 末尾なしのまま index.html を返すと、ページ内の相対パス（./styles.css, ./core.js）が
// 一つ上の階層に解決され、別ファイルを掴むか 404 になる。
const DIRECTORY_INDEX_PATHS = new Set(["/pitch-lab", "/legacy/original"]);

const PUBLIC_WAV_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*\.wav$/i;

let runtimeState = {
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
      entitlements: {},
      accounts: [],
      students: [],
      assignments: [],
      training_results: []
    };
    await writeJson(RUNTIME_FILE, runtimeState);
  }
  ensureRuntimeShape();
}

function ensureRuntimeShape() {
  runtimeState.sessions ||= {};
  runtimeState.events ||= [];
  runtimeState.results ||= [];
  runtimeState.client_errors ||= [];
  runtimeState.webhook_events ||= [];
  runtimeState.entitlements ||= {};
  runtimeState.accounts ||= [];
  runtimeState.students ||= [];
  runtimeState.assignments ||= [];
  runtimeState.training_results ||= [];

  if (runtimeState.accounts.length === 0) {
    runtimeState.accounts.push(
      {
        account_id: "teacher_demo",
        role: "teacher",
        name: "デモ先生",
        email: "teacher@example.com",
        created_at: new Date().toISOString()
      },
      {
        account_id: "student_demo",
        role: "student",
        name: "デモ生徒",
        email: "student@example.com",
        teacher_id: "teacher_demo",
        created_at: new Date().toISOString()
      }
    );
  }

  if (runtimeState.students.length === 0) {
    runtimeState.students.push({
      student_id: "student_demo",
      teacher_id: "teacher_demo",
      name: "デモ生徒",
      email: "student@example.com",
      level: "初級",
      created_at: new Date().toISOString()
    });
  }
}

function getAccountId(req) {
  const value = req.headers["x-account-id"];
  if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

function getCurrentAccount(req) {
  const accountId = getAccountId(req);
  return runtimeState.accounts.find((account) => account.account_id === accountId) || null;
}

function requireAccount(req, res) {
  const account = getCurrentAccount(req);
  if (!account) {
    sendError(res, 401, "UNAUTHORIZED", "account is required");
    return null;
  }
  return account;
}

function teacherOwnsStudent(account, studentId) {
  return account.role === "teacher"
    && runtimeState.students.some((student) => student.teacher_id === account.account_id && student.student_id === studentId);
}

function canAccessStudent(account, studentId) {
  if (account.role === "student") return account.account_id === studentId;
  return teacherOwnsStudent(account, studentId);
}

function computeProgress(results) {
  const total = results.length;
  if (total === 0) {
    return {
      sessions: 0,
      average_accuracy: 0,
      average_reaction_ms: 0,
      streak_days: 0,
      weak_notes: []
    };
  }
  const accuracy = results.reduce((sum, item) => sum + Number(item.accuracy || 0), 0) / total;
  const reaction = results.reduce((sum, item) => sum + Number(item.average_reaction_ms || 0), 0) / total;
  const misses = new Map();
  for (const result of results) {
    for (const note of result.missed_notes || []) {
      misses.set(note, (misses.get(note) || 0) + 1);
    }
  }
  const days = [...new Set(results.map((item) => String(item.created_at).slice(0, 10)))].sort().reverse();
  let streak = 0;
  let cursor = new Date();
  cursor.setUTCHours(0, 0, 0, 0);
  for (const day of days) {
    const expected = cursor.toISOString().slice(0, 10);
    if (day !== expected) break;
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return {
    sessions: total,
    average_accuracy: Number(accuracy.toFixed(3)),
    average_reaction_ms: Math.round(reaction),
    streak_days: streak,
    weak_notes: [...misses.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([note, count]) => ({ note, count }))
  };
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

  if (method === "POST" && route === "/api/v1/auth/demo-login") {
    const body = await parseBody(req);
    if (body.role !== "teacher" && body.role !== "student") {
      sendError(res, 400, "INVALID_REQUEST", "role must be teacher or student");
      return;
    }
    const role = body.role;
    const account = runtimeState.accounts.find((item) => item.role === role);
    sendJson(res, 200, { account });
    return;
  }

  if (method === "GET" && route === "/api/v1/me") {
    const account = requireAccount(req, res);
    if (!account) return;
    sendJson(res, 200, { account });
    return;
  }

  if (method === "GET" && route === "/api/v1/students") {
    const account = requireAccount(req, res);
    if (!account) return;
    if (account.role !== "teacher") {
      sendError(res, 403, "FORBIDDEN", "teacher account is required");
      return;
    }
    const students = runtimeState.students.filter((student) => student.teacher_id === account.account_id);
    sendJson(res, 200, { students });
    return;
  }

  if (method === "POST" && route === "/api/v1/students") {
    const account = requireAccount(req, res);
    if (!account) return;
    if (account.role !== "teacher") {
      sendError(res, 403, "FORBIDDEN", "teacher account is required");
      return;
    }
    const body = await parseBody(req);
    if (!body.name) {
      sendError(res, 400, "INVALID_REQUEST", "student name is required");
      return;
    }
    const studentId = `stu_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const student = {
      student_id: studentId,
      teacher_id: account.account_id,
      name: String(body.name),
      email: String(body.email || ""),
      level: String(body.level || "初級"),
      created_at: new Date().toISOString()
    };
    runtimeState.students.push(student);
    runtimeState.accounts.push({
      account_id: studentId,
      role: "student",
      name: student.name,
      email: student.email,
      teacher_id: account.account_id,
      created_at: student.created_at
    });
    await saveRuntime();
    sendJson(res, 201, { student });
    return;
  }

  if (method === "GET" && route === "/api/v1/assignments") {
    const account = requireAccount(req, res);
    if (!account) return;
    let assignments = runtimeState.assignments;
    if (account.role === "teacher") {
      assignments = assignments.filter((item) => item.teacher_id === account.account_id);
    } else {
      assignments = assignments.filter((item) => item.student_id === account.account_id);
    }
    sendJson(res, 200, { assignments });
    return;
  }

  if (method === "POST" && route === "/api/v1/assignments") {
    const account = requireAccount(req, res);
    if (!account) return;
    if (account.role !== "teacher") {
      sendError(res, 403, "FORBIDDEN", "teacher account is required");
      return;
    }
    const body = await parseBody(req);
    if (!body.student_id || !body.title) {
      sendError(res, 400, "INVALID_REQUEST", "student_id and title are required");
      return;
    }
    if (!teacherOwnsStudent(account, String(body.student_id))) {
      sendError(res, 403, "FORBIDDEN", "student does not belong to this teacher");
      return;
    }
    const assignment = {
      assignment_id: `asn_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      teacher_id: account.account_id,
      student_id: String(body.student_id),
      title: String(body.title),
      mode: String(body.mode || "random_notes"),
      note_range: String(body.note_range || "C4-E5"),
      target_sessions: Number(body.target_sessions || 3),
      due_date: String(body.due_date || ""),
      status: "active",
      created_at: new Date().toISOString()
    };
    runtimeState.assignments.push(assignment);
    await saveRuntime();
    sendJson(res, 201, { assignment });
    return;
  }

  if (method === "GET" && route === "/api/v1/training-results") {
    const account = requireAccount(req, res);
    if (!account) return;
    const studentId = url.searchParams.get("student_id");
    let results = runtimeState.training_results;
    if (account.role === "teacher") {
      const teacherStudentIds = new Set(runtimeState.students.filter((item) => item.teacher_id === account.account_id).map((item) => item.student_id));
      results = results.filter((item) => teacherStudentIds.has(item.student_id));
      if (studentId) results = results.filter((item) => item.student_id === studentId);
    } else {
      results = results.filter((item) => item.student_id === account.account_id);
    }
    sendJson(res, 200, { results: results.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))) });
    return;
  }

  if (method === "POST" && route === "/api/v1/training-results") {
    const account = requireAccount(req, res);
    if (!account) return;
    const body = await parseBody(req);
    const studentId = account.role === "student" ? account.account_id : String(body.student_id || "");
    if (!studentId || typeof body.accuracy !== "number" || !Number.isFinite(body.accuracy) || body.accuracy < 0 || body.accuracy > 1) {
      sendError(res, 400, "INVALID_REQUEST", "student_id and accuracy are required");
      return;
    }
    if (!canAccessStudent(account, studentId)) {
      sendError(res, 403, "FORBIDDEN", "student is not accessible");
      return;
    }
    if (body.assignment_id) {
      const assignment = runtimeState.assignments.find((item) => item.assignment_id === String(body.assignment_id));
      if (!assignment || assignment.student_id !== studentId) {
        sendError(res, 403, "FORBIDDEN", "assignment does not belong to this student");
        return;
      }
    }
    const result = {
      training_result_id: `trn_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      student_id: studentId,
      assignment_id: String(body.assignment_id || ""),
      mode: String(body.mode || "random_notes"),
      total_questions: Number(body.total_questions || 0),
      correct_count: Number(body.correct_count || 0),
      accuracy: Number(body.accuracy),
      average_reaction_ms: Number(body.average_reaction_ms || 0),
      weak_notes: Array.isArray(body.weak_notes) ? body.weak_notes : [],
      missed_notes: Array.isArray(body.missed_notes) ? body.missed_notes : [],
      created_at: new Date().toISOString()
    };
    runtimeState.training_results.push(result);
    await saveRuntime();
    sendJson(res, 201, { result });
    return;
  }

  if (method === "GET" && route === "/api/v1/progress") {
    const account = requireAccount(req, res);
    if (!account) return;
    const studentId = account.role === "student" ? account.account_id : url.searchParams.get("student_id");
    if (!studentId) {
      sendError(res, 400, "INVALID_REQUEST", "student_id is required");
      return;
    }
    if (!canAccessStudent(account, studentId)) {
      sendError(res, 403, "FORBIDDEN", "student is not accessible");
      return;
    }
    const results = runtimeState.training_results.filter((item) => item.student_id === studentId);
    sendJson(res, 200, { student_id: studentId, progress: computeProgress(results) });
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

function publicFilePathFromUrl(urlPath) {
  const normalizedPath = normalizePathname(urlPath);
  let publicPath = normalizedPath;

  if (publicPath === "/") {
    publicPath = "/index.html";
  } else if (publicPath === "/legacy/original" || publicPath === "/legacy/original/") {
    publicPath = "/legacy/original/index.html";
  }

  // lab が無効なら、正規化前の生パスも含めて /pitch-lab 系を一律で拒否する。
  const looksLikeLab = publicPath === "/pitch-lab" || publicPath.startsWith("/pitch-lab/");
  if (looksLikeLab && !PITCH_LAB_ENABLED) {
    return null;
  }
  if (publicPath === "/pitch-lab" || publicPath === "/pitch-lab/") {
    publicPath = "/pitch-lab/index.html";
  }

  const rootWavName = publicPath.startsWith("/wav/") ? publicPath.slice("/wav/".length) : "";
  const legacyWavName = publicPath.startsWith("/legacy/original/wav/")
    ? publicPath.slice("/legacy/original/wav/".length)
    : "";
  const isAllowed = ROOT_PUBLIC_FILES.has(publicPath)
    || LEGACY_PUBLIC_FILES.has(publicPath)
    || (PITCH_LAB_ENABLED && PITCH_LAB_FILES.has(publicPath))
    || PUBLIC_WAV_NAME_PATTERN.test(rootWavName)
    || PUBLIC_WAV_NAME_PATTERN.test(legacyWavName);

  if (!isAllowed) {
    return null;
  }

  const filePath = path.resolve(ROOT_DIR, publicPath.slice(1));
  const relative = path.relative(ROOT_DIR, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return null;
  }
  return filePath;
}

async function handleStatic(req, res, url) {
  const normalizedPath = normalizePathname(url.pathname);
  if (DIRECTORY_INDEX_PATHS.has(normalizedPath)) {
    // 配信対象外（lab 無効など）のときはリダイレクトせず、存在を伏せたまま 404 にする。
    if (!publicFilePathFromUrl(`${normalizedPath}/`)) {
      sendError(res, 404, "FILE_NOT_FOUND", "static file not found");
      return;
    }
    res.writeHead(308, { Location: `${normalizedPath}/${url.search}` });
    res.end();
    return;
  }

  const filePath = publicFilePathFromUrl(url.pathname);
  if (!filePath) {
    sendError(res, 404, "FILE_NOT_FOUND", "static file not found");
    return;
  }
  try {
    const data = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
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
  const protocol = HTTPS_ENABLED ? "https" : "http";
  const url = new URL(req.url || "/", `${protocol}://${host}`);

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
  const server = HTTPS_ENABLED
    ? https.createServer({
      cert: await fs.readFile(HTTPS_CERT_FILE),
      key: await fs.readFile(HTTPS_KEY_FILE)
    }, requestHandler)
    : http.createServer(requestHandler);
  const protocol = HTTPS_ENABLED ? "https" : "http";
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`Onkan server listening on ${protocol}://0.0.0.0:${PORT} (${ONKAN_ENV})`);
    if (HTTPS_ENABLED) {
      console.log(`Using certificate: ${HTTPS_CERT_FILE}`);
    }
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
