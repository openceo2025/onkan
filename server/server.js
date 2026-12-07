const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const fs = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { openDatabase } = require("./db");
const { createLegacyGameApi } = require("./legacy-game");
const { sendJson, sendError, readJson, parseBody, getDeviceId } = require("./http-helpers");

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CHART_DIR = path.join(DATA_DIR, "charts");
const CONFIG_DIR = path.join(ROOT_DIR, "config");
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");
const ONKAN_ENV = process.env.ONKAN_ENV || "development";
// 先生・生徒・宿題・練習結果・エラー報告の保存先（SQLite）。`-wal` と `-shm` も同じ場所にできる。
const DB_FILE = process.env.ONKAN_DB_PATH || path.join(RUNTIME_DIR, `onkan.${ONKAN_ENV}.local.sqlite`);
// 旧ゲーム用 API（features.legacy_game_api）だけが使う JSON ファイル。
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

// config/env.<env>.json が無いときの既定。旧ゲーム用 API は明示的に有効にした環境でだけ動かす。
let appConfig = {
  name: ONKAN_ENV,
  log_level: "info",
  features: {
    billing: false,
    leaderboard: true,
    legacy_game_api: false
  }
};

// start() で開く。API の処理はすべて store を通して保存先へ触る（SQL は server/db.js だけにある）。
let store = null;
// features.legacy_game_api が無効な環境では null のまま。旧ゲーム用の経路は登録されず 404 になる。
let legacyGame = null;

function normalizePathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

async function loadConfig() {
  try {
    appConfig = await readJson(path.join(CONFIG_DIR, `env.${ONKAN_ENV}.json`));
  } catch {
    // fallback to default config when env file is missing
  }
  appConfig.features ||= {};
}

function getAccountId(req) {
  const value = req.headers["x-account-id"];
  if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

function getCurrentAccount(req) {
  return store.findAccount(getAccountId(req));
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
  return account.role === "teacher" && store.teacherOwnsStudent(account.account_id, studentId);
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
    const account = store.firstAccountByRole(role);
    // デモの先生と生徒は development で DB が空のときだけ作る。ほかの環境では入る先が無い。
    if (!account) {
      sendError(res, 404, "NOT_FOUND", "demo account was not found", { role });
      return;
    }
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
    const students = store.listStudentsByTeacher(account.account_id);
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
    // 生徒のログイン先（account）は students の行そのものから作るので、書くのは 1 行だけ。
    store.insertStudent(student);
    sendJson(res, 201, { student });
    return;
  }

  if (method === "GET" && route === "/api/v1/assignments") {
    const account = requireAccount(req, res);
    if (!account) return;
    const assignments = account.role === "teacher"
      ? store.listAssignmentsByTeacher(account.account_id)
      : store.listAssignmentsByStudent(account.account_id);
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
    store.insertAssignment(assignment);
    sendJson(res, 201, { assignment });
    return;
  }

  if (method === "GET" && route === "/api/v1/training-results") {
    const account = requireAccount(req, res);
    if (!account) return;
    const studentId = url.searchParams.get("student_id");
    const results = account.role === "teacher"
      ? store.listTrainingResultsForTeacherNewestFirst(account.account_id, studentId || "")
      : store.listTrainingResultsForStudentNewestFirst(account.account_id);
    sendJson(res, 200, { results });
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
      const assignment = store.findAssignment(String(body.assignment_id));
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
    store.insertTrainingResult(result);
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
    const results = store.listTrainingResultsForStudentInOrder(studentId);
    sendJson(res, 200, { student_id: studentId, progress: computeProgress(results) });
    return;
  }

  // 旧ゲーム用（songs / sessions / leaderboards / me/entitlements / me/subscription）。
  if (legacyGame && await legacyGame.handle(req, res, { method, route, parts, url, deviceId })) {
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
    store.insertBillingWebhookEvent(new Date().toISOString(), body);
    sendJson(res, 202, { accepted: true });
    return;
  }

  if (method === "POST" && route === "/api/v1/client-errors") {
    const body = await parseBody(req);
    store.insertClientError(new Date().toISOString(), {
      ...body,
      device_id: deviceId
    });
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

// Ctrl+C（SIGINT）や systemd の停止（SIGTERM）で DB を閉じてから終わる。閉じると WAL の中身が
// 本体へ書き戻される。閉じずに落ちても、確定した書き込みは次に開いたときに WAL から戻る。
function installShutdown(server) {
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    server.close();
    try {
      store.close();
    } finally {
      process.exit(0);
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function start() {
  await loadConfig();
  store = openDatabase(DB_FILE);
  if (ONKAN_ENV === "development") {
    store.seedDemoIfEmpty();
  }
  if (appConfig.features.legacy_game_api) {
    legacyGame = createLegacyGameApi({ runtimeFile: RUNTIME_FILE, songsFile: SONGS_FILE, chartDir: CHART_DIR });
    await legacyGame.load();
  }
  const server = HTTPS_ENABLED
    ? https.createServer({
      cert: await fs.readFile(HTTPS_CERT_FILE),
      key: await fs.readFile(HTTPS_KEY_FILE)
    }, requestHandler)
    : http.createServer(requestHandler);
  installShutdown(server);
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
