const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const net = require("node:net");
const fs = require("node:fs/promises");
const { pathToFileURL } = require("node:url");
const { randomUUID, createHash } = require("node:crypto");
const { assertNotMidRestore, openDatabase } = require("./db");
const { createLegacyGameApi } = require("./legacy-game");
const { HttpError, sendJson, sendError, readJson, parseBody, getDeviceId } = require("./http-helpers");
const { loadSettings, parseBoolean } = require("./settings");
const auth = require("./auth");
const { studentLimit } = require("./plans");
const { createWindowLimiter, createBackoff } = require("./rate-limit");
const notebooks = require("./notebook");

const ROOT_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT_DIR, "data");
const CHART_DIR = path.join(DATA_DIR, "charts");
const CONFIG_DIR = path.join(ROOT_DIR, "config");
const RUNTIME_DIR = path.join(DATA_DIR, "runtime");

let settings;
try {
  settings = loadSettings();
} catch (err) {
  console.error(`Failed to start server: ${err.message}`);
  process.exit(1);
}

const ONKAN_ENV = settings.env;
const IS_DEVELOPMENT = ONKAN_ENV === "development";
// 先生・生徒・宿題・練習結果・エラー報告・セッションの保存先（SQLite）。`-wal` と `-shm` も同じ場所にできる。
const DB_FILE = settings.dbPath;
// 旧ゲーム用 API（features.legacy_game_api）だけが使う JSON ファイル。
const RUNTIME_FILE = process.env.RUNTIME_FILE_PATH || path.join(RUNTIME_DIR, `state.${ONKAN_ENV}.local.json`);
const SONGS_FILE = path.join(DATA_DIR, "songs.json");
const PORT = settings.port;
// 状態を変えるリクエストの Origin と完全一致で比べる値（計画書 D3）。staging と production では必須。
const PUBLIC_ORIGIN = settings.publicOrigin;
const TRUST_PROXY = settings.trustProxy;
// 待ち受けるアドレス（ONKAN_BIND）。staging と production の既定は 127.0.0.1（手前の nginx だけがつなぐ）。
const BIND = settings.bind;
const CSP_REPORT_ONLY = settings.cspReportOnly;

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
  ".txt": "text/plain; charset=utf-8",
  ".ttf": "font/ttf"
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
  "/ui/session.js",
  "/ui/sync.js",
  // T-605 の二段階検出資産。通常画面でも使うので lab フラグの内側へは置かない。
  "/audio/onset-worklet.js",
  "/audio/pitch-worker.js",
  "/terms.html",
  "/privacy.html",
  // 規約とプライバシーポリシーの見た目（WP-5）。インラインの <style> は CSP で止めるので外へ出した。
  "/legal.css",
  // お問い合わせフォーム。ログインしなくても使える。
  "/contact.html",
  "/ui/contact.js",
  "/ui/contact-rules.js",
  // 譜面の記号のフォント（計画書 D8、WP-5）。Google Fonts が遮られる学校や家庭でも譜面が崩れないよう、
  // 自前で配る。SIL OFL なので、ライセンス文を一緒に配る。
  "/fonts/NotoMusic-Regular.ttf",
  "/fonts/OFL.txt"
]);

// 教室データから分離した音ゲー（音あてビート）。新しい API は配らない。βの間は生徒に見せないので
// （2026-12-23 のユーザーの決定）、features.rhythm_arcade が true の環境（development）でだけ配る。
// staging と production では 404。ようこそ画面と生徒の手帳の入口も、同じフラグで隠す（app.js）。
const RHYTHM_PUBLIC_FILES = new Set([
  "/rhythm.html",
  "/rhythm.css",
  "/ui/rhythm.js",
  "/ui/rhythm-audio.js",
  "/ui/rhythm-score.js",
  "/ui/rhythm-library.js",
  "/ui/rhythm-catalog.js"
]);

function rhythmArcadeEnabled() {
  return appConfig.features.rhythm_arcade === true;
}

const LEGACY_PUBLIC_FILES = new Set([
  "/legacy/original/index.html",
  "/legacy/original/styles.css",
  "/legacy/original/score.js",
  "/legacy/original/pitch-engine.js",
  "/legacy/original/eq.js",
  "/legacy/original/piano.js",
  "/legacy/original/training.js"
]);

// 旧版（/legacy/original/）は開発者が参照するためのもので、features.legacy_app が有効な環境（development）でだけ
// 配る（計画書 D6、WP-5）。production では 404。ルート画面の鍵盤の音は /wav/ にあり、旧版と無関係に配る。
function legacyAppEnabled() {
  return appConfig.features.legacy_app === true;
}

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

// config/env.<env>.json が無いときの既定。旧ゲーム用 API とデモログインは、明示的に有効にした環境でだけ動かす。
let appConfig = {
  name: ONKAN_ENV,
  log_level: "info",
  features: {
    billing: false,
    leaderboard: true,
    legacy_game_api: false,
    demo_login: false,
    legacy_app: false,
    rhythm_arcade: false,
    noindex: true
  }
};

// start() で開く。API の処理はすべて store を通して保存先へ触る（SQL は server/db.js だけにある）。
let store = null;
// features.legacy_game_api が無効な環境では null のまま。旧ゲーム用の経路は登録されず 404 になる。
let legacyGame = null;
// 手帳の判定の基準（段階・曲・音名・シール、スタンプの基準）。start() で ui/ のモジュールから読む。
// 読めなければサーバーは起動しない（server/notebook.js の loadRules）。
let rules = null;
// お問い合わせフォームの入力の決まり（ui/contact-rules.js）。画面と同じものを start() で読む。
let contactRules = null;

// ---------------------------------------------------------------------------
// 認証（計画書 D3）
// ---------------------------------------------------------------------------

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

// クッキーには 32 バイトの乱数（base64url）だけを入れ、DB にはその SHA-256 を持つ。
// Secure を付ける環境（staging・production と、development の HTTPS）では、名前に `__Host-` を付ける（WP-5、
// 2026-12-10 決定）。ブラウザは `__Host-` の付いたクッキーを、Secure・Path=/・Domain なしでしか受け取らない。
// そのため、同じ登録ドメインのサブドメインや、HTTP の通信へ割り込んだ相手が、同じ名前のクッキーを押し込んで
// 締め出したり、自分のセッションを掴ませたりできない。Secure の付かない development の HTTP ではブラウザが
// `__Host-` を受け取らないので、`onkan_sid` のままにする。どちらの環境でも、読むのはその環境の名前だけ
// （production で接頭辞なしの名前も読むと、守りが外れる）。
const SESSION_COOKIE = "onkan_sid";
const SECURE_SESSION_COOKIE = "__Host-onkan_sid";
// 最後の利用からの有効期間。子どもが練習のたびに入り直すことにならないよう、生徒は長くする。
const SESSION_TTL_MS = { teacher: 30 * DAY, student: 180 * DAY };
// 使われたセッションの期限を延ばす間隔。リクエストのたびに書くと、ページを開くたびに何本も書き込む。
// 延ばしたときはクッキーの Max-Age も出し直す（出し直さないと、サーバーでは有効なのにブラウザが捨てる）。
const SESSION_REFRESH_MS = 60 * MINUTE;
// 1 人あたりのセッションの数の上限（WP-6）。成功した参加には回数制限が無く、生徒の期限は 180 日なので、同じ
// あいことばで入り続けると行が増え続けた。上限を超えたら、最近使っていないものから消す（その端末はログインが
// 切れる）。家の端末をいくつか使い分けても届かない数にしてある。
const MAX_SESSIONS_PER_ACCOUNT = 10;

// 試行回数の制限（プロセス内のメモリ）。どれも「失敗」と「処理中」を数え、成功した分は戻す。
const limits = {
  // ログインの失敗。IP ごと。
  loginByIp: createWindowLimiter({ limit: 20, windowMs: 15 * MINUTE }),
  // ログインの失敗。メールアドレスごと。5 回続けて失敗したら 30 秒、その後は 1 回ごとに倍、最大 15 分待たせる。
  loginByEmail: createBackoff({ freeFailures: 5, baseMs: 30 * SECOND, maxMs: 15 * MINUTE }),
  // 参加コードの失敗。教室や家の Wi-Fi から何台も入れるので、成功は数えない。
  joinByIp: createWindowLimiter({ limit: 30, windowMs: 15 * MINUTE }),
  // 設定用リンクの失敗。
  setupByIp: createWindowLimiter({ limit: 10, windowMs: 15 * MINUTE }),
  // エラー報告。壊れたページが同じ例外を出し続けても、DB を埋めない。成功も数える。
  clientErrorsByIp: createWindowLimiter({ limit: 30, windowMs: 10 * MINUTE }),
  // 意見（WP-6）。先生ごとに 1 時間 10 件まで。成功も数える（送り間違いの連打で DB を埋めない）。
  feedbackByAccount: createWindowLimiter({ limit: 10, windowMs: 60 * MINUTE }),
  // お問い合わせ。ログインが要らないので、送り主（IP）ごとと、全体の両方で数える。どちらも成功を数える。
  // 全体の枠は、IP を変えながら送られても DB を埋めないため。1 日の枠にすると、使い切られた日は窓口が一日
  // 閉まるので、1 時間で戻る形にする。
  contactBySender: createWindowLimiter({ limit: 5, windowMs: 60 * MINUTE }),
  contactOverall: createWindowLimiter({ limit: 30, windowMs: 60 * MINUTE })
};

// 意見の本文の長さの上限（計画書 WP-6）。文字（コードポイント）で数える。
const FEEDBACK_MAX_CHARS = 2000;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// 本文の上限。API は http-helpers の MAX_BODY_BYTES（64KB）。エラー報告は 1 件 8KB、webhook は以前と同じ 2MB。
const CLIENT_ERROR_MAX_BYTES = 8 * 1024;
const WEBHOOK_MAX_BODY_BYTES = 2_000_000;

function iso(date) {
  return date.toISOString();
}

// 回数制限に使う相手の IP。ONKAN_TRUST_PROXY が有効なときだけ X-Forwarded-For を見る。
// 見るのは一番右（手前のリバースプロキシが付け足した、プロキシから見た相手）。左側は相手が自由に書ける。
function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const hops = forwarded.split(",").map((item) => item.trim()).filter(Boolean);
      if (hops.length > 0) return hops[hops.length - 1];
    }
  }
  return req.socket.remoteAddress || "unknown";
}

// お問い合わせの回数制限の鍵。IPv6 は 1 つの契約に /64（2^64 個）が割り当てられ、1 本ごとにアドレスを変えられる
// ので、前半の 64 ビットだけで数える。IPv4 はそのまま（::ffff: の付いた形は外す）。
function senderKey(ip) {
  const address = String(ip).split("%")[0];
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (!net.isIPv6(address)) return address;
  const [head, tail] = address.toLowerCase().split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

function isHttpsRequest(req) {
  if (HTTPS_ENABLED || req.socket.encrypted) return true;
  if (!TRUST_PROXY) return false;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim().toLowerCase();
  return proto === "https";
}

// Secure は development の HTTP 以外では必ず付ける。リバースプロキシの後ろではアプリから見ると
// HTTP なので、staging と production は通信の見え方に依らず付ける。
function isSecureCookie(req) {
  return !IS_DEVELOPMENT || isHttpsRequest(req);
}

function sessionCookieName(req) {
  return isSecureCookie(req) ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

function cookieAttributes(req, maxAgeSeconds) {
  const attributes = ["Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAgeSeconds}`];
  if (isSecureCookie(req)) attributes.push("Secure");
  return attributes.join("; ");
}

function sessionCookie(req, token, ttlMs) {
  return `${sessionCookieName(req)}=${token}; ${cookieAttributes(req, Math.floor(ttlMs / 1000))}`;
}

function clearedSessionCookie(req) {
  return `${sessionCookieName(req)}=; ${cookieAttributes(req, 0)}`;
}

// その環境の名前のセッションのクッキーを、届いた順にすべて返す。形の合わない値は DB を引かずに捨てる。
// 同じ名前が複数届くことがある（ブラウザは Path の違う同じ名前を両方送る）。以前は最初の 1 つだけを見たので、
// 形の合わない値や古い値が先に来ると、ログインしていても 401 になった（WP-3a の確認で見つかった）。
function readSessionCookies(req) {
  const header = req.headers.cookie;
  if (typeof header !== "string" || !header) return [];
  const name = sessionCookieName(req);
  const values = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    if (auth.isSecretTokenShaped(value) && !values.includes(value)) values.push(value);
  }
  return values;
}

// 新しいセッションを作り、Set-Cookie の値を返す。ログインのたびに新しい値を作り、ログインの前から
// 持っていたクッキーの値は使い回さずに消す（他人が仕込んだ値のまま本人が入ると、その他人も入れてしまう）。
// 呼び出し側は store.transaction の中で呼び、コミットした後で Set-Cookie を付ける。
function issueSession(req, accountType, accountId, now) {
  for (const previous of readSessionCookies(req)) store.deleteSession(auth.hashToken(previous));
  store.deleteExpiredSessions(iso(now));
  const token = auth.newSecretToken();
  const tokenHash = auth.hashToken(token);
  const ttlMs = SESSION_TTL_MS[accountType];
  store.createSession({
    tokenHash,
    accountType,
    accountId,
    now: iso(now),
    expiresAt: iso(new Date(now.getTime() + ttlMs))
  });
  store.trimSessionsFor(accountType, accountId, MAX_SESSIONS_PER_ACCOUNT, tokenHash);
  return sessionCookie(req, token, ttlMs);
}

// クッキーのセッションが指す本人。X-Account-Id は読まない（受け取っても無視する）。
// 同じ名前のクッキーが複数あれば、届いた順に試し、生きているセッションの最初の 1 つを使う。
function liveSessionFrom(req, now) {
  for (const token of readSessionCookies(req)) {
    const tokenHash = auth.hashToken(token);
    const session = store.findLiveSession(tokenHash, iso(now));
    if (!session) continue;
    const account = store.accountFor(session.account_type, session.account_id);
    if (account) return { token, tokenHash, session, account };
  }
  return null;
}

function authenticate(req, res) {
  const now = new Date();
  const live = liveSessionFrom(req, now);
  if (!live) return null;
  const { token, tokenHash, session, account } = live;
  if (now.getTime() - Date.parse(session.last_seen_at) >= SESSION_REFRESH_MS) {
    const ttlMs = SESSION_TTL_MS[session.account_type];
    store.touchSession(tokenHash, iso(now), iso(new Date(now.getTime() + ttlMs)));
    res.setHeader("Set-Cookie", sessionCookie(req, token, ttlMs));
  }
  return account;
}

// 画面のタブが「自分は誰のつもりか」を書くヘッダー（WP-4b の F5）。認証ではない: 本人はクッキーだけで決める。
// このヘッダーは、同じブラウザの別のタブでほかの人が入り、クッキーが替わったことに気づくためだけに使う。
// 書いてあってクッキーの本人と違えば、何もせずに 409 で断る。書いていなければ今までどおり（古いタブ、ほかの道具）。
const TAB_ACCOUNT_HEADER = "x-onkan-account";

function tabAccountMismatch(req, account) {
  const claimed = req.headers[TAB_ACCOUNT_HEADER];
  if (claimed === undefined) return false;
  const value = String(claimed).trim();
  return value !== "" && value !== account.account_id;
}

// ログインが要る経路は全部ここを通る。`/me` だけは `tabCheck: false` で呼ぶ（いま誰が入っているかを知るための
// 経路なので、タブの思っている人と違っても答える）。
function requireAccount(req, res, { tabCheck = true } = {}) {
  const account = authenticate(req, res);
  if (!account) {
    sendError(res, 401, "UNAUTHORIZED", "account is required");
    return null;
  }
  if (tabCheck && tabAccountMismatch(req, account)) {
    sendError(res, 409, "ACCOUNT_MISMATCH", "this tab was signed in as someone else");
    return null;
  }
  return account;
}

function requireTeacher(req, res) {
  const account = requireAccount(req, res);
  if (!account) return null;
  if (account.role !== "teacher") {
    sendError(res, 403, "FORBIDDEN", "teacher account is required");
    return null;
  }
  return account;
}

function sendTooManyRequests(res, retryAfterMs) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  res.setHeader("Retry-After", String(seconds));
  sendError(res, 429, "TOO_MANY_REQUESTS", "too many attempts; try again later", { retry_after_seconds: seconds });
}

// 他サイトからの操作を防ぐ（計画書 D3）。状態を変えるリクエストは、Origin が ONKAN_PUBLIC_ORIGIN と
// 文字列として完全に一致するときだけ受ける。前方一致にすると https://onkan.example.com.evil.test を通す。
// Origin が無いときは Sec-Fetch-Site: same-origin なら受ける。`Origin: null` は通さない。
// ONKAN_PUBLIC_ORIGIN の無い development では、Origin のホストとポートが Host ヘッダーと同じことを
// 条件にする（LAN の別端末から https://<LAN IP>:8443/ で開く使い方を壊さないため）。
function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin === "string") {
    if (PUBLIC_ORIGIN) return origin === PUBLIC_ORIGIN;
    if (!IS_DEVELOPMENT) return false;
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.origin !== origin) return false;
    return parsed.host === String(req.headers.host || "").toLowerCase();
  }
  return req.headers["sec-fetch-site"] === "same-origin";
}

function hasRequestBody(req) {
  if (req.headers["transfer-encoding"]) return true;
  const length = Number(req.headers["content-length"] || 0);
  return Number.isFinite(length) && length > 0;
}

function isJsonContentType(req) {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  return type === "application/json";
}

// 本文は JSON のオブジェクトでなければならない（null や配列や文字列で 500 にしない）。
async function readObjectBody(req, options) {
  const body = await parseBody(req, options);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_REQUEST", "request body must be a JSON object");
  }
  return body;
}

// エラー報告に参加リンクや設定用リンクの URL が入っていたら、コードとトークンを伏せてから残す。
// 画面（monitoring.js）が送る前に # 以降を落とすのは WP-3b だが、サーバーでも受け取った時点で消す。
const LINK_SECRET_PATTERN = /(#(?:j|setup)=)[^\s"'&#\\]+/g;

function redactLinkSecrets(payload) {
  return JSON.parse(JSON.stringify(payload).replace(LINK_SECRET_PATTERN, "$1[redacted]"));
}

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

function teacherOwnsStudent(account, studentId) {
  return account.role === "teacher" && store.teacherOwnsStudent(account.account_id, studentId);
}

// 生徒のセッションの読み出しに、別の生徒を指す student_id の指定（問い合わせ）があれば、本人の分を黙って返さずに
// 409 ACCOUNT_MISMATCH で断り、何も返さない（WP-4b の F4）。先生のノートを開いたまま、別のタブで生徒として入ると、
// そのタブのクッキーは生徒のものになる。以前はここで本人（入った生徒）の記録を返したので、先生のタブに、入った
// 生徒の記録が別の生徒の名前の下に出た。本人を指す指定と、指定の無い（空の）ときは今までどおり本人の分を返す。
// 断ったら true。
function rejectOtherStudent(res, account, requested) {
  if (account.role !== "student" || requested === null || requested === undefined || requested === "") return false;
  if (String(requested) === account.account_id) return false;
  sendError(res, 409, "ACCOUNT_MISMATCH", "student_id does not match the signed-in student");
  return true;
}

function canAccessStudent(account, studentId) {
  if (account.role === "student") return account.account_id === studentId;
  return teacherOwnsStudent(account, studentId);
}

// 進み具合（GET /api/v1/progress）の集計は server/notebook.js の computeProgress。連続日数は
// 端末の日付（local_day）で数える（計画書 D5、WP-4a）。

// 手帳の読み出し（GET /api/v1/notebook と GET /api/v1/students/{id}/notebook）。まだ練習が無ければ空の手帳。
// 誰の手帳を返してよいかは呼ぶ側が確かめる。
function sendNotebook(res, studentId) {
  const saved = store.notebookFor(studentId);
  const notebook = notebooks.normalizeNotebook(saved && saved.data);
  sendJson(res, 200, {
    student_id: studentId,
    notebook,
    summary: notebooks.summarize(rules, notebook),
    updated_at: saved ? saved.updated_at : null
  });
}

// D5 の結果への答え。新しく保存したら 201、同じ client_result_id の再送なら 200 で、保存済みの結果・
// そのときの outcome・いまの手帳を返す。
function sendNotebookResult(res, saved) {
  const notebook = notebooks.normalizeNotebook(saved.notebook);
  sendJson(res, saved.duplicate ? 200 : 201, {
    result: saved.result,
    notebook,
    summary: notebooks.summarize(rules, notebook),
    outcome: saved.outcome,
    duplicate: saved.duplicate
  });
}

// ---------------------------------------------------------------------------
// 認証の経路
// ---------------------------------------------------------------------------

async function handleLogin(req, res) {
  const body = await readObjectBody(req);
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || !password || email.length > auth.EMAIL_MAX_LENGTH || password.length > auth.PASSWORD_MAX_LENGTH) {
    sendError(res, 400, "INVALID_REQUEST", "email and password are required");
    return;
  }
  const ip = clientIp(req);
  const emailKey = email.toLowerCase();
  const byIp = limits.loginByIp.take(ip);
  if (!byIp.ok) {
    sendTooManyRequests(res, byIp.retryAfterMs);
    return;
  }
  const byEmail = limits.loginByEmail.take(emailKey);
  if (!byEmail.ok) {
    limits.loginByIp.refund(ip);
    sendTooManyRequests(res, byEmail.retryAfterMs);
    return;
  }

  // 失敗の応答は、メールアドレスが無い・パスワードが違う・パスワードをまだ決めていない・無効にされた、
  // のどれでも同じにする。存在しないメールアドレスでも verifyPassword が同じだけ計算する。
  const teacher = store.findTeacherByEmail(email);
  const verified = await auth.verifyPassword(password, teacher ? teacher.password_hash : null);
  const refuse = () => sendError(res, 401, "INVALID_CREDENTIALS", "email or password is incorrect");
  if (!teacher || !verified.ok || teacher.disabled_at) {
    refuse();
    return;
  }

  const now = new Date();
  const result = store.transaction(() => {
    // 照合している間に再設定・無効化されていたら、古いパスワードでは入れない。
    const current = store.findTeacherById(teacher.id);
    if (!current || current.disabled_at || current.password_hash !== teacher.password_hash) return null;
    store.recordTeacherLogin(teacher.id, iso(now));
    return {
      cookie: issueSession(req, "teacher", teacher.id, now),
      account: store.accountFor("teacher", teacher.id)
    };
  });
  if (!result) {
    refuse();
    return;
  }
  limits.loginByIp.refund(ip);
  limits.loginByEmail.succeed(emailKey);
  if (verified.needsRehash) {
    // ハッシュのパラメータを強くしたあと、古いハッシュの先生が入ったときに掛け直す。
    store.replaceTeacherPassword(teacher.id, teacher.password_hash, await auth.hashPassword(password));
  }
  res.setHeader("Set-Cookie", result.cookie);
  sendJson(res, 200, { account: result.account });
}

async function handleSetup(req, res) {
  const body = await readObjectBody(req);
  const token = typeof body.token === "string" ? body.token : "";
  const password = body.password;
  if (!token || typeof password !== "string") {
    sendError(res, 400, "INVALID_REQUEST", "token and password are required");
    return;
  }
  // パスワードの長さはリンクの正しさと関係なく先に見る（リンクを消費しない）。文字種の規則は課さない。
  if (!auth.isAcceptablePassword(password)) {
    sendError(res, 400, "INVALID_PASSWORD", `password must be ${auth.PASSWORD_MIN_LENGTH} to ${auth.PASSWORD_MAX_LENGTH} characters`, {
      min_length: auth.PASSWORD_MIN_LENGTH,
      max_length: auth.PASSWORD_MAX_LENGTH
    });
    return;
  }
  const ip = clientIp(req);
  const ticket = limits.setupByIp.take(ip);
  if (!ticket.ok) {
    sendTooManyRequests(res, ticket.retryAfterMs);
    return;
  }
  // 無い・使用済み・期限切れ・無効にされた先生のリンクは、どれも同じ応答にする。
  const refuse = () => sendError(res, 400, "INVALID_SETUP_TOKEN", "setup link is not valid");
  const tokenHash = auth.isSecretTokenShaped(token) ? auth.hashToken(token) : "";
  // 使えないリンクに scrypt を計算させない（先に安い確認で断る）。
  const pending = tokenHash ? store.findUsableSetupToken(tokenHash, iso(new Date())) : null;
  if (!pending) {
    refuse();
    return;
  }
  const passwordHash = await auth.hashPassword(password);
  const now = new Date();
  // ハッシュを計算している間に同じリンクがもう一度使われても、通るのは used_at を先に書けた 1 回だけ。
  const result = store.transaction(() => {
    if (!store.consumeSetupToken(tokenHash, iso(now))) return null;
    const teacher = store.findTeacherById(pending.teacher_id);
    if (!teacher || teacher.disabled_at) return null;
    store.setTeacherPassword(teacher.id, passwordHash);
    // パスワードを決め直したら、その先生のセッションをすべて消してから、このリンクの分だけ作る。
    store.deleteSessionsFor("teacher", teacher.id);
    store.recordTeacherLogin(teacher.id, iso(now));
    return {
      cookie: issueSession(req, "teacher", teacher.id, now),
      account: store.accountFor("teacher", teacher.id)
    };
  });
  if (!result) {
    refuse();
    return;
  }
  limits.setupByIp.refund(ip);
  res.setHeader("Set-Cookie", result.cookie);
  sendJson(res, 200, { account: result.account });
}

// 設定用リンクを使い切らずに確かめ、その先生のメールアドレスを返す（WP-6）。設定の画面が、パスワード管理ソフトの
// ために読み取り専用の username の欄へ入れる。使えないリンクは POST /auth/setup と同じ 400 で、同じ回数制限
// （IP ごとの失敗）で数える。リンクを持っている人はその先生本人なので、メールアドレスと名前を返してよい。
async function handleSetupCheck(req, res) {
  const body = await readObjectBody(req);
  const token = typeof body.token === "string" ? body.token : "";
  if (!token) {
    sendError(res, 400, "INVALID_REQUEST", "token is required");
    return;
  }
  const ip = clientIp(req);
  const ticket = limits.setupByIp.take(ip);
  if (!ticket.ok) {
    sendTooManyRequests(res, ticket.retryAfterMs);
    return;
  }
  const tokenHash = auth.isSecretTokenShaped(token) ? auth.hashToken(token) : "";
  const pending = tokenHash ? store.findUsableSetupToken(tokenHash, iso(new Date())) : null;
  const teacher = pending ? store.findTeacherById(pending.teacher_id) : null;
  if (!teacher || teacher.disabled_at) {
    sendError(res, 400, "INVALID_SETUP_TOKEN", "setup link is not valid");
    return;
  }
  limits.setupByIp.refund(ip);
  sendJson(res, 200, { email: teacher.email, name: teacher.name, purpose: pending.purpose });
}

async function handleJoin(req, res) {
  const body = await readObjectBody(req);
  const ip = clientIp(req);
  const ticket = limits.joinByIp.take(ip);
  if (!ticket.ok) {
    sendTooManyRequests(res, ticket.retryAfterMs);
    return;
  }
  // 無いコードとアーカイブした生徒のコードは、同じ応答にする。
  const code = auth.normalizeJoinCode(body.code);
  const student = code ? store.findActiveStudentByJoinCode(code) : null;
  if (!student) {
    sendError(res, 401, "INVALID_JOIN_CODE", "join code is not valid");
    return;
  }
  limits.joinByIp.refund(ip);
  const cookie = store.transaction(() => issueSession(req, "student", student.account_id, new Date()));
  res.setHeader("Set-Cookie", cookie);
  sendJson(res, 200, { account: student });
}

function handleLogout(req, res) {
  for (const token of readSessionCookies(req)) store.deleteSession(auth.hashToken(token));
  res.setHeader("Set-Cookie", clearedSessionCookie(req));
  sendJson(res, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// お問い合わせ（ログイン不要）
// ---------------------------------------------------------------------------

// 先生も保護者も、ログインせずに送れる窓口（規約とプライバシーポリシーの連絡先。2026-12-23 のユーザーの決定）。
// クッキーは見ない（だれとして入っている端末から来たかを結び付けない）。返信先と本文は、応答にもログにも出さない。
async function handleContact(req, res) {
  const body = await readObjectBody(req);
  // 人には見えない欄（contact.html の leave_empty）が埋まっていたら、自動の書き込みとみて断る。「送れた」とは
  // 答えない。ブラウザの自動入力などで本物の人の欄が埋まったとき、記録を消してほしいという依頼が黙って消えるため。
  if (body.leave_empty !== undefined && body.leave_empty !== "") {
    sendError(res, 400, "CONTACT_REJECTED", "message looks automated");
    return;
  }
  const checked = contactRules.checkContact(body);
  if (!checked.ok) {
    sendError(res, 400, "INVALID_REQUEST", `${checked.field} is not valid`, {
      field: checked.field,
      reason: checked.reason,
      ...(checked.reason === "too_long" ? { max_length: contactRules.CONTACT_BODY_MAX } : {})
    });
    return;
  }
  const sender = senderKey(clientIp(req));
  const bySender = limits.contactBySender.take(sender);
  if (!bySender.ok) {
    sendTooManyRequests(res, bySender.retryAfterMs);
    return;
  }
  const overall = limits.contactOverall.take("all");
  if (!overall.ok) {
    limits.contactBySender.refund(sender);
    sendTooManyRequests(res, overall.retryAfterMs);
    return;
  }
  const { topic, email, body: text } = checked.value;
  const saved = store.insertContact({
    topic,
    replyTo: email,
    // 参加リンクや設定用リンクを貼られても、#j= と #setup= の後ろは残さない（意見・エラー報告と同じ）。
    body: redactLinkSecrets({ text }).text,
    createdAt: new Date().toISOString()
  });
  sendJson(res, 201, { contact: saved });
}

// 対応が終わって 1 年たったお問い合わせを消す（プライバシーポリシー 8 章）。起動したときと 1 日ごとに走る。
// 失敗してもサーバーは止めない（次の日にまた試す）。
function purgeOldContacts() {
  try {
    const count = store.purgeHandledContacts(new Date());
    if (count > 0) console.log(`[onkan] 対応が終わって期間の過ぎたお問い合わせを ${count} 件消しました`);
  } catch (err) {
    console.error("[onkan] お問い合わせの整理に失敗しました:", err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// 生徒の追加・変更（先生）
// ---------------------------------------------------------------------------

function limitError(res, teacher) {
  sendError(res, 403, "STUDENT_LIMIT_REACHED", "student limit reached for this plan", {
    plan: teacher.plan,
    limit: studentLimit(teacher.plan)
  });
}

async function handleAddStudent(req, res, account) {
  const body = await readObjectBody(req);
  if (!body.name) {
    sendError(res, 400, "INVALID_REQUEST", "student name is required");
    return;
  }
  // email は受け取らない（生徒のメールアドレスは持たない。計画書 3 章 5）。送られてきても捨てる。
  const draft = {
    student_id: `stu_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
    teacher_id: account.account_id,
    name: String(body.name),
    level: String(body.level || "初級"),
    created_at: new Date().toISOString()
  };
  // 数えて足すまでを 1 つのトランザクションにする（同時に追加されても上限を超えない）。
  const outcome = store.transaction(() => {
    const teacher = store.findTeacherById(account.account_id);
    if (store.countActiveStudents(teacher.id) >= studentLimit(teacher.plan)) return { limited: teacher };
    // 生徒のログイン先（account）は students の行そのものから作るので、書くのは 1 行だけ。
    return { student: store.insertStudent(draft) };
  });
  if (outcome.limited) {
    limitError(res, outcome.limited);
    return;
  }
  sendJson(res, 201, { student: outcome.student });
}

async function handleUpdateStudent(req, res, account, studentId) {
  if (!teacherOwnsStudent(account, studentId)) {
    sendError(res, 403, "FORBIDDEN", "student does not belong to this teacher");
    return;
  }
  const body = await readObjectBody(req);
  const changes = {};
  if ("name" in body) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      sendError(res, 400, "INVALID_REQUEST", "name must be a non-empty string");
      return;
    }
    changes.name = body.name.trim();
  }
  if ("level" in body) {
    if (typeof body.level !== "string" || !body.level.trim()) {
      sendError(res, 400, "INVALID_REQUEST", "level must be a non-empty string");
      return;
    }
    changes.level = body.level.trim();
  }
  if ("archived" in body) {
    if (typeof body.archived !== "boolean") {
      sendError(res, 400, "INVALID_REQUEST", "archived must be true or false");
      return;
    }
    changes.archived = body.archived;
  }
  if (Object.keys(changes).length === 0) {
    sendError(res, 400, "INVALID_REQUEST", "name, level or archived is required");
    return;
  }
  const now = new Date().toISOString();
  const outcome = store.transaction(() => {
    const current = store.findStudent(studentId);
    let archivedAt = current.archived_at;
    if (changes.archived === true && !archivedAt) {
      // アーカイブした生徒は入れない。入っていたセッションも切る（計画書 D3・D4）。記録は消さない。
      archivedAt = now;
      store.deleteSessionsFor("student", studentId);
    } else if (changes.archived === false && archivedAt) {
      // 戻すと上限を超えるなら断る（アーカイブを繰り返して上限を外せないように）。
      const teacher = store.findTeacherById(account.account_id);
      if (store.countActiveStudents(teacher.id) >= studentLimit(teacher.plan)) return { limited: teacher };
      archivedAt = null;
    }
    return {
      student: store.updateStudent(studentId, {
        name: changes.name ?? current.name,
        level: changes.level ?? current.level,
        archived_at: archivedAt
      })
    };
  });
  if (outcome.limited) {
    limitError(res, outcome.limited);
    return;
  }
  sendJson(res, 200, { student: outcome.student });
}

function handleRegenerateJoinCode(req, res, account, studentId) {
  if (!teacherOwnsStudent(account, studentId)) {
    sendError(res, 403, "FORBIDDEN", "student does not belong to this teacher");
    return;
  }
  // 古いコードと、古いコードで入っていたセッションは使えなくなる。
  const student = store.regenerateJoinCode(studentId);
  sendJson(res, 200, { student });
}

async function handleApi(req, res, url) {
  const method = req.method || "GET";
  const pathname = normalizePathname(url.pathname);
  const parts = pathname.split("/").filter(Boolean);
  const route = `/${parts.join("/")}`;

  // 本人の情報を返す応答を、ブラウザや途中の機器に残させない。
  res.setHeader("Cache-Control", "no-store");

  // 死活監視の道具には HEAD で見るものがある。本文は Node が落とす。
  if ((method === "GET" || method === "HEAD") && route === "/api/v1/health") {
    // DB へ届くかも確かめる（WP-5）。届かなければ 503 にして、外からの見張りと scripts/smoke.js が気づけるようにする。
    let dbOk = false;
    try {
      dbOk = store.ping();
    } catch (err) {
      console.error("[onkan] health: database is not reachable:", err instanceof Error ? err.message : err);
    }
    sendJson(res, dbOk ? 200 : 503, {
      status: dbOk ? "ok" : "unavailable",
      db: dbOk ? "ok" : "unreachable",
      time: new Date().toISOString(),
      version: "0.1.0",
      env: ONKAN_ENV,
      features: appConfig.features
    });
    return;
  }

  // 状態を変えるリクエストは、経路を見る前に、他サイトからでないこと（Origin）と、本文が JSON で
  // あることを確かめる。ログイン・ログアウト・参加・設定・エラー報告・デモログイン・旧ゲーム用も含む。
  // webhook も外さない: 計画書 D3 が外すのは署名で認証する Stripe の webhook で、いまの受け口は
  // 署名を検証しない（WP-7 で署名の検証と一緒に外す）。
  if (!SAFE_METHODS.has(method)) {
    if (!isAllowedOrigin(req)) {
      sendError(res, 403, "FORBIDDEN_ORIGIN", "cross-site request was rejected");
      return;
    }
    if (hasRequestBody(req) && !isJsonContentType(req)) {
      sendError(res, 415, "UNSUPPORTED_MEDIA_TYPE", "request body must be application/json");
      return;
    }
  }

  if (method === "POST" && route === "/api/v1/auth/demo-login") {
    // development だけ（features.demo_login）。ほかの環境では未知の経路と同じ 404。
    if (!appConfig.features.demo_login) {
      sendError(res, 404, "NOT_FOUND", "route not found", { route });
      return;
    }
    const body = await readObjectBody(req);
    if (body.role !== "teacher" && body.role !== "student") {
      sendError(res, 400, "INVALID_REQUEST", "role must be teacher or student");
      return;
    }
    const role = body.role;
    // デモの先生と生徒（teacher_demo / student_demo）の本人だけ。development で DB が空のときだけ作るので、
    // 先に本物の先生がいた DB には無く、そのときは 404。ほかの先生や生徒の代わりには入らない。
    const account = store.demoAccount(role);
    if (!account) {
      sendError(res, 404, "NOT_FOUND", "demo account was not found", { role });
      return;
    }
    // ほかのログインと同じクッキーを渡す。
    const cookie = store.transaction(() => issueSession(req, role, account.account_id, new Date()));
    res.setHeader("Set-Cookie", cookie);
    sendJson(res, 200, { account });
    return;
  }

  if (method === "POST" && route === "/api/v1/auth/login") {
    await handleLogin(req, res);
    return;
  }

  if (method === "POST" && route === "/api/v1/auth/setup") {
    await handleSetup(req, res);
    return;
  }

  if (method === "POST" && route === "/api/v1/auth/setup/check") {
    await handleSetupCheck(req, res);
    return;
  }

  if (method === "POST" && route === "/api/v1/auth/join") {
    await handleJoin(req, res);
    return;
  }

  if (method === "POST" && route === "/api/v1/auth/logout") {
    handleLogout(req, res);
    return;
  }

  if (method === "GET" && route === "/api/v1/me") {
    const account = requireAccount(req, res, { tabCheck: false });
    if (!account) return;
    sendJson(res, 200, { account });
    return;
  }

  if (method === "GET" && route === "/api/v1/students") {
    const account = requireTeacher(req, res);
    if (!account) return;
    // アーカイブした生徒も返す（archived_at が入っている）。先生が戻せるように。
    const students = store.listStudentsByTeacher(account.account_id);
    sendJson(res, 200, { students });
    return;
  }

  if (method === "POST" && route === "/api/v1/students") {
    const account = requireTeacher(req, res);
    if (!account) return;
    await handleAddStudent(req, res, account);
    return;
  }

  if (method === "PATCH" && parts.length === 4 && route.startsWith("/api/v1/students/")) {
    const account = requireTeacher(req, res);
    if (!account) return;
    await handleUpdateStudent(req, res, account, parts[3]);
    return;
  }

  if (method === "POST" && parts.length === 5 && route.startsWith("/api/v1/students/") && parts[4] === "join-code") {
    const account = requireTeacher(req, res);
    if (!account) return;
    handleRegenerateJoinCode(req, res, account, parts[3]);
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
    const account = requireTeacher(req, res);
    if (!account) return;
    const body = await readObjectBody(req);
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
    if (rejectOtherStudent(res, account, studentId)) return;
    const results = account.role === "teacher"
      ? store.listTrainingResultsForTeacherNewestFirst(account.account_id, studentId || "")
      : store.listTrainingResultsForStudentNewestFirst(account.account_id);
    sendJson(res, 200, { results });
    return;
  }

  if (method === "POST" && route === "/api/v1/training-results") {
    const account = requireAccount(req, res);
    if (!account) return;
    const body = await readObjectBody(req);
    // 手帳を更新する結果（D5）は、練習した生徒本人のセッションでだけ受ける（WP-4b）。それ以外は入れ替わりとして
    // 409 で断り、保存せず何も返さない。先生が送ると、生徒の練習と見分けられずに手帳とβの数字へ入る。
    // 再送の照会より前に断るので、先生は保存済みの D5 の結果も読み出せない。
    // 403 ではなく 409 にするのは（WP-4b の F3、2026-12-10）、先生のセッションに D5 が届くのは、同じブラウザで
    // 先生が入って生徒のタブのクッキーが替わったときだけだから。403 だと生徒の画面は「送り直しても通らない」と
    // 読んでその結果を置き場から捨てた。409 なら置き場に残し、生徒がまた入ったときに届く。
    // いまの画面の形の結果（D5 の項目が無い）は、先生も今までどおり送れる。
    if (account.role !== "student" && notebooks.hasNotebookFields(body)) {
      sendError(res, 409, "ACCOUNT_MISMATCH", "a notebook result is only accepted from the student who practised");
      return;
    }
    const studentId = account.role === "student" ? account.account_id : String(body.student_id || "");
    // 練習した生徒（本文の student_id）とセッションの生徒が違えば、保存せずに 409 で断る（WP-4b の F2）。
    // 結果を送っている間に、同じタブの参加リンクや別のタブの参加でクッキーが別の生徒に替わると、
    // A の練習が B の分として保存されていた。D5 と従来の形のどちらでも、再送の照会より前に断る（A の保存済みの
    // 結果も B には返さない）。再送の照会は、これまでどおりセッションの生徒で引く（二重の守り）。
    if (account.role === "student" && body.student_id !== undefined && body.student_id !== null
      && String(body.student_id) !== account.account_id) {
      sendError(res, 409, "ACCOUNT_MISMATCH", "student_id does not match the signed-in student");
      return;
    }
    if (!studentId) {
      sendError(res, 400, "INVALID_REQUEST", "student_id and accuracy are required");
      return;
    }
    if (!canAccessStudent(account, studentId)) {
      sendError(res, 403, "FORBIDDEN", "student is not accessible");
      return;
    }
    // 再送（計画書 D5）。その生徒が既に送った client_result_id なら、本文の検査と宿題の持ち主の確認より
    // 前に、保存済みの結果を 200 で返す。置き場の結果は遅れて届くので、その間に段階・曲・音名の一覧が
    // 変わっていても、保存済みの結果の再送が 400 にならないようにする。
    if (notebooks.isClientResultId(body.client_result_id)) {
      const saved = store.findSavedResult(studentId, body.client_result_id);
      if (saved) {
        sendNotebookResult(res, saved);
        return;
      }
    }
    if (typeof body.accuracy !== "number" || !Number.isFinite(body.accuracy) || body.accuracy < 0 || body.accuracy > 1) {
      sendError(res, 400, "INVALID_REQUEST", "student_id and accuracy are required");
      return;
    }
    let isNotebookResult;
    try {
      isNotebookResult = notebooks.isNotebookResult(body);
      // D5 の結果の assignment_id は文字列だけ。0 や false が次の持ち主の確認をすり抜けないように、先に断る。
      if (isNotebookResult) notebooks.checkAssignmentIdType(body);
    } catch (err) {
      if (!(err instanceof notebooks.ResultError)) throw err;
      sendError(res, 400, "INVALID_REQUEST", err.message, { field: err.field });
      return;
    }
    if (body.assignment_id) {
      const assignment = store.findAssignment(String(body.assignment_id));
      if (!assignment || assignment.student_id !== studentId) {
        sendError(res, 403, "FORBIDDEN", "assignment does not belong to this student");
        return;
      }
    }
    const trainingResultId = `trn_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    const createdAt = new Date().toISOString();

    // 手帳を更新する結果（計画書 D5。client_result_id がある）。値を検査し、結果の保存と手帳の更新を
    // 1 つのトランザクションで行い、更新後の手帳を返す。同じ client_result_id の再送は 200 で、
    // 保存済みの結果・そのときの outcome・いまの手帳をそのまま返す。
    let notebookResult;
    try {
      notebookResult = isNotebookResult
        ? notebooks.validateResult(rules, body, new Date(createdAt), store.findStudent(studentId).created_at)
        : null;
    } catch (err) {
      if (!(err instanceof notebooks.ResultError)) throw err;
      sendError(res, 400, "INVALID_REQUEST", err.message, { field: err.field });
      return;
    }
    if (notebookResult) {
      const result = { training_result_id: trainingResultId, student_id: studentId, created_at: createdAt, ...notebookResult };
      const saved = store.recordTrainingResult(result, (current) => notebooks.applyResult(rules, current, result));
      sendNotebookResult(res, saved);
      return;
    }

    // いまの画面が送る形（D5 の項目が無い）。今までどおり保存し、手帳は触らない。
    const result = {
      training_result_id: trainingResultId,
      student_id: studentId,
      assignment_id: String(body.assignment_id || ""),
      mode: String(body.mode || "random_notes"),
      total_questions: Number(body.total_questions || 0),
      correct_count: Number(body.correct_count || 0),
      accuracy: Number(body.accuracy),
      average_reaction_ms: Number(body.average_reaction_ms || 0),
      weak_notes: Array.isArray(body.weak_notes) ? body.weak_notes : [],
      missed_notes: Array.isArray(body.missed_notes) ? body.missed_notes : [],
      created_at: createdAt
    };
    const saved = store.recordTrainingResult(result);
    sendJson(res, 201, { result: saved.result });
    return;
  }

  if (method === "GET" && route === "/api/v1/notebook") {
    const account = requireAccount(req, res);
    if (!account) return;
    if (account.role !== "student") {
      sendError(res, 403, "FORBIDDEN", "only students have a notebook; teachers read /api/v1/students/{id}/notebook");
      return;
    }
    sendNotebook(res, account.account_id);
    return;
  }

  if (method === "GET" && parts.length === 5 && route.startsWith("/api/v1/students/") && parts[4] === "notebook") {
    const account = requireTeacher(req, res);
    if (!account) return;
    if (!teacherOwnsStudent(account, parts[3])) {
      sendError(res, 403, "FORBIDDEN", "student does not belong to this teacher");
      return;
    }
    sendNotebook(res, parts[3]);
    return;
  }

  if (method === "GET" && route === "/api/v1/progress") {
    const account = requireAccount(req, res);
    if (!account) return;
    if (rejectOtherStudent(res, account, url.searchParams.get("student_id"))) return;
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
    // 先生のノートに、生徒ごとの「いまのステップ」とスタンプの数を出すための手帳の要約（WP-4b）。
    // 生徒 30 人ぶん /students/{id}/notebook を並べて呼ばずに済むよう、進み具合と一緒に返す。
    const saved = store.notebookFor(studentId);
    sendJson(res, 200, {
      student_id: studentId,
      progress: notebooks.computeProgress(results, new Date()),
      summary: notebooks.summarize(rules, notebooks.normalizeNotebook(saved && saved.data)),
      notebook_updated_at: saved ? saved.updated_at : null
    });
    return;
  }

  // 旧ゲーム用（songs / sessions / leaderboards / me/entitlements / me/subscription）。
  if (legacyGame && await legacyGame.handle(req, res, { method, route, parts, url, deviceId: getDeviceId(req) })) {
    return;
  }

  // 課金（WP-7）。いまの webhook は署名を検証しないので、開けておくと、ログインしていない誰でも DB を
  // 好きなだけ太らせられる（WP-5 の確認の C1。1.9MB を 60 回送ると 1.5 秒で 114MB）。署名の検証を入れる
  // WP-7 まで、features.billing はどの環境でも false で、経路ごと無い（未知の経路と同じ 404）。
  if (appConfig.features.billing && method === "POST" && route === "/api/v1/billing/checkout-session") {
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

  if (appConfig.features.billing && method === "POST" && route === "/api/v1/billing/webhook") {
    // webhook だけは API の本文の上限（64KB）の外に置く（呼ぶ側の大きさを決められないため）。
    const body = await parseBody(req, { maxBytes: WEBHOOK_MAX_BODY_BYTES });
    store.insertBillingWebhookEvent(new Date().toISOString(), body);
    sendJson(res, 202, { accepted: true });
    return;
  }

  // 画面からの意見（WP-6）。いまは先生のノートからだけ受ける（子どもの自由記述は受けない）。
  if (method === "POST" && route === "/api/v1/feedback") {
    const account = requireTeacher(req, res);
    if (!account) return;
    const body = await readObjectBody(req);
    const text = typeof body.body === "string" ? body.body.replace(/\r\n?/g, "\n").trim() : "";
    if (!text) {
      sendError(res, 400, "INVALID_REQUEST", "body is required", { field: "body" });
      return;
    }
    if ([...text].length > FEEDBACK_MAX_CHARS) {
      sendError(res, 400, "INVALID_REQUEST", `body must be at most ${FEEDBACK_MAX_CHARS} characters`, { field: "body", max_length: FEEDBACK_MAX_CHARS });
      return;
    }
    const ticket = limits.feedbackByAccount.take(`teacher:${account.account_id}`);
    if (!ticket.ok) {
      sendTooManyRequests(res, ticket.retryAfterMs);
      return;
    }
    const saved = store.insertFeedback({
      accountType: "teacher",
      accountId: account.account_id,
      // 生徒の参加リンクや設定用リンクを貼られても、#j= と #setup= の後ろは残さない（エラー報告と同じ）。
      body: redactLinkSecrets({ text }).text,
      createdAt: new Date().toISOString()
    });
    sendJson(res, 201, { feedback: saved });
    return;
  }

  if (method === "POST" && route === "/api/v1/contact") {
    await handleContact(req, res);
    return;
  }

  if (method === "POST" && route === "/api/v1/client-errors") {
    const ticket = limits.clientErrorsByIp.take(clientIp(req));
    if (!ticket.ok) {
      sendTooManyRequests(res, ticket.retryAfterMs);
      return;
    }
    // 1 件 8KB まで（WP-5）。超えたら 413 で、接続を切る。
    const body = await readObjectBody(req, { maxBytes: CLIENT_ERROR_MAX_BYTES });
    // 端末を見分ける ID は保存しない（プライバシーポリシー 1 章）。以前の monitoring.js が端末に残っていて
    // 送ってきても捨てる。
    const { device_id: _ignored, ...report } = body;
    store.insertClientError(new Date().toISOString(), redactLinkSecrets(report));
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
    || (rhythmArcadeEnabled() && RHYTHM_PUBLIC_FILES.has(publicPath))
    || (legacyAppEnabled() && LEGACY_PUBLIC_FILES.has(publicPath))
    || (PITCH_LAB_ENABLED && PITCH_LAB_FILES.has(publicPath))
    || PUBLIC_WAV_NAME_PATTERN.test(rootWavName)
    || (legacyAppEnabled() && PUBLIC_WAV_NAME_PATTERN.test(legacyWavName));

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

// 静的ファイルの持たせ方（WP-5）。HTML・JS・CSS などは毎回サーバーに確かめさせる（no-cache。変わっていなければ
// ETag で 304 になり、本文は送らない）。直したコードが利用者の端末に古いまま残ると、画面とサーバーの約束が
// 食い違うため。鍵盤の音（WAV）とフォントは変わらないので 30 日持たせる。
const LONG_CACHE_EXTENSIONS = new Set([".wav", ".ttf"]);
const LONG_CACHE_CONTROL = "public, max-age=2592000";

function cacheControlFor(filePath) {
  return LONG_CACHE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ? LONG_CACHE_CONTROL : "no-cache";
}

// ETag は中身の SHA-256 から作る。更新（git archive の展開）で時刻だけ変わっても、中身が同じなら同じ値になる。
// 計算はファイルの大きさと更新時刻が変わったときだけやり直す。
const etagCache = new Map();

async function readStaticFile(filePath) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error("not a file");
  const cached = etagCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;
  const data = await fs.readFile(filePath);
  const etag = `"${createHash("sha256").update(data).digest("base64url").slice(0, 27)}"`;
  const entry = { size: stat.size, mtimeMs: stat.mtimeMs, data, etag };
  etagCache.set(filePath, entry);
  return entry;
}

function etagMatches(req, etag) {
  const header = req.headers["if-none-match"];
  if (typeof header !== "string" || !header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").map((item) => item.trim().replace(/^W\//, "")).includes(etag);
}

async function handleStatic(req, res, url) {
  const method = req.method || "GET";
  if (method !== "GET" && method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    sendError(res, 405, "METHOD_NOT_ALLOWED", "only GET and HEAD are allowed for files");
    return;
  }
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
  let file;
  try {
    file = await readStaticFile(filePath);
  } catch {
    sendError(res, 404, "FILE_NOT_FOUND", "static file not found", { path: url.pathname });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    "Cache-Control": cacheControlFor(filePath),
    ETag: file.etag
  };
  if (etagMatches(req, file.etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, {
    ...headers,
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Content-Length": file.data.length
  });
  res.end(method === "HEAD" ? undefined : file.data);
}

// ---------------------------------------------------------------------------
// 応答ヘッダー（WP-5）。すべての応答（API も静的ファイルも 404 も）に付ける。
// ---------------------------------------------------------------------------

// Content-Security-Policy。読み込んでよいのは自分のサーバーのものと、和文フォントの Google Fonts だけ（計画書 D8）。
// - インラインの <script> と <style>、style 属性の文字列は許さない（画面は JS の element.style で書くので、
//   CSSOM の書き換えは CSP の対象外で動く。ui/notation.js の svg.style.width も同じ）。
// - AudioWorklet（audio/onset-worklet.js）は script-src、Worker（audio/pitch-worker.js）は worker-src で許す。
//   Worker の中の importScripts（pitch-engine.js）は、Worker 自身の応答の CSP（同じ値）で許す。
// - 鍵盤の音の WAV は fetch で読むので connect-src。
// - 旧版（/legacy/original/、development だけ）は VexFlow を jsDelivr から読むので、そこだけ script-src に足す。
const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'"
];
const CONTENT_SECURITY_POLICY = CSP_DIRECTIVES.join("; ");
// 音ゲーの通信・マイクは不要。アプリの画面で許しているものも、このページだけは許さない。
const RHYTHM_CONTENT_SECURITY_POLICY = CSP_DIRECTIVES
  .map((directive) => directive.startsWith("connect-src ") ? "connect-src 'none'" : directive)
  .join("; ");
// 旧版の画面（development だけで配る。features.legacy_app）は、VexFlow を CDN から読み、VexFlow が SVG に
// style 属性を書くので、この画面だけ CDN と 'unsafe-inline' の style を許す（2026-12-10 にブラウザで確かめた）。
// 背景の動画と画像は第三者のデモサイトから HTTP で読む作りなので、許さずに遮ったままにする（img-src・media-src）。
const LEGACY_CONTENT_SECURITY_POLICY = CSP_DIRECTIVES
  .map((directive) => {
    if (directive === "script-src 'self'") return "script-src 'self' https://cdn.jsdelivr.net";
    if (directive.startsWith("style-src ")) return directive.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
    return directive;
  })
  .join("; ");

function applySecurityHeaders(req, res, pathname) {
  const legacy = pathname === "/legacy/original" || pathname.startsWith("/legacy/original/");
  const rhythm = pathname === "/rhythm.html";
  res.setHeader(
    CSP_REPORT_ONLY ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy",
    rhythm ? RHYTHM_CONTENT_SECURITY_POLICY : legacy ? LEGACY_CONTENT_SECURITY_POLICY : CONTENT_SECURITY_POLICY
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  // マイクはこのサイトの画面だけが使える。カメラと位置情報は使わない。
  res.setHeader("Permissions-Policy", rhythm ? "microphone=(), camera=(), geolocation=()" : "microphone=(self), camera=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  // βの間は検索に載せない（features.noindex）。
  if (appConfig.features.noindex) res.setHeader("X-Robots-Tag", "noindex, nofollow");
  // staging と production は HTTPS だけで使う（nginx が HTTP を HTTPS へ送る）。ブラウザは HTTP の応答に付いた
  // この値を無視するので、手元で production を HTTP で起動しても害は無い。
  if (!IS_DEVELOPMENT) res.setHeader("Strict-Transport-Security", "max-age=31536000");
}

// リクエストの URL。使うのはパスと問い合わせだけなので、基準は固定にする。以前は Host ヘッダーを基準に
// していて、`Host: a b` のような値 1 本で new URL が例外を投げ、try の外だったのでプロセスごと落ちた
// （WP-3a の確認の F2）。回数制限はプロセスのメモリにあるので、落として起動し直させれば制限を外せる。
// Host を読むところ（development の Origin の判定）は req.headers.host を直接見る。
function requestUrl(req) {
  try {
    return new URL(req.url || "/", "http://localhost");
  } catch {
    throw new HttpError(400, "INVALID_REQUEST", "request URL is invalid");
  }
}

async function requestHandler(req, res) {
  let url = null;
  try {
    // URL を読めないときの 400 にも付くように、先に共通のものを付ける（旧版の画面だけは下で付け直す）。
    applySecurityHeaders(req, res, "/");
    url = requestUrl(req);
    applySecurityHeaders(req, res, normalizePathname(url.pathname));
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    await handleStatic(req, res, url);
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof HttpError) {
      if (err.closeConnection) {
        // 読み残した本文を受け取らずに、答えた後で接続を切る（大きすぎる本文。WP-5）。
        res.setHeader("Connection", "close");
        res.once("finish", () => req.destroy());
      }
      sendError(res, err.status, err.code, err.message);
      return;
    }
    // 相手が送っている途中で切っただけ。答える相手はもういないし、サーバーの不具合でもない。
    if (err && err.code === "ECONNRESET" && req.destroyed) {
      res.destroy();
      return;
    }
    // 例外のメッセージには、サーバーのファイルの場所や SQL の表の名前が入る。development 以外では
    // 応答に出さず、サーバーのログにだけ残す（ログにはリクエストの中身もクッキーも書かない）。
    console.error(`[onkan] ${req.method} ${url ? url.pathname : "(invalid URL)"} failed:`, err instanceof Error ? err.stack : err);
    sendError(res, 500, "INTERNAL_ERROR", "unexpected server error", IS_DEVELOPMENT
      ? { message: err instanceof Error ? err.message : "unknown" }
      : {});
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
  // staging と production では、他サイトからの操作を防ぐ検査の基準が無いまま動かさない。
  // 黙って検査を外すと、クッキー認証の書き込みを他サイトから送れてしまう（計画書 D3）。
  if (!IS_DEVELOPMENT && !PUBLIC_ORIGIN) {
    throw new Error(`ONKAN_PUBLIC_ORIGIN must be set when ONKAN_ENV is ${ONKAN_ENV} (for example https://onkan.example.com)`);
  }
  await loadConfig();
  // スタンプの基準などを画面のモジュールから読む。読めなければ、ここで起動をやめる（黙って判定を飛ばさない）。
  rules = await notebooks.loadRules();
  contactRules = await import(pathToFileURL(path.join(ROOT_DIR, "ui", "contact-rules.js")).href);
  // 復元の入れ替えの途中で落ちた DB の代わりに、空の DB を作って動き出さない。
  if (!IS_DEVELOPMENT) assertNotMidRestore(DB_FILE);
  store = openDatabase(DB_FILE);
  if (IS_DEVELOPMENT) {
    store.seedDemoIfEmpty();
  }
  purgeOldContacts();
  setInterval(purgeOldContacts, DAY).unref();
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
  server.listen(PORT, BIND, () => {
    console.log(`Onkan server listening on ${protocol}://${BIND}:${PORT} (${ONKAN_ENV})`);
    if (HTTPS_ENABLED) {
      console.log(`Using certificate: ${HTTPS_CERT_FILE}`);
    }
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
