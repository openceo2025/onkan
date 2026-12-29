// 本番で動かす準備（WP-5、`T-706`）の守り。
//
// - production の応答のヘッダー（CSP・nosniff・Referrer-Policy・Permissions-Policy・COOP・HSTS・noindex）
// - 静的ファイルの ETag・304・Cache-Control、静的ファイルへの POST は 405
// - production で旧版の画面（/legacy/original/）を閉じても、ルート画面の鍵盤の音とフォントは配る
// - 本文の大きさの上限（API 64KB・エラー報告 8KB）、Content-Length だけで断って接続を切る
// - health が DB に届かないと 503
// - エラー報告の件数の上限
// - バックアップ（server/db.js の backupDatabase / inspectDatabase と scripts/backup.js）
// - ONKAN_BIND の読み方、配る・配らないの一覧（scripts/server-checklist.js）と scripts/smoke.js

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { openDatabase, backupDatabase, inspectDatabase, CLIENT_ERRORS_KEEP } = require("../server/db");
const { parseBind, loadSettings } = require("../server/settings");
const { startOnkanServer, sendRawRequest, baseEnv, REPO_DIR } = require("./helpers/onkan-server");
const { createHttpSession } = require("./helpers/http-session");
const checklist = require("../scripts/server-checklist");
const { runSmoke } = require("../scripts/smoke");

const PORTS = { production: 18400, development: 18401, reportOnly: 18402, broken: 18403, restored: 18404 };
const BACKUP_SCRIPT = path.join(REPO_DIR, "scripts", "backup.js");

let tmpDir;
let production;
let development;
const servers = [];

async function start(name, env = {}, options = {}) {
  const server = await startOnkanServer({
    port: PORTS[name],
    dbFile: options.dbFile || path.join(tmpDir, `${name}.sqlite`),
    env
  });
  servers.push(server);
  return server;
}

function runBackup(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BACKUP_SCRIPT, ...args], { env: baseEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-release-test-"));
  production = await start("production", { ONKAN_ENV: "production" });
  development = await start("development");
});

test.after(async () => {
  for (const server of servers) await server.stop();
  // Windows では開いたままの SQLite ファイルを消せないので、プロセスが全部終わってから消す。
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("production sends the security headers on pages, API answers and 404s", async () => {
  for (const route of checklist.HEADER_ROUTES) {
    const response = await fetch(`${production.base}${route}`);
    for (const [name, expected] of checklist.REQUIRED_HEADERS) {
      assert.ok((response.headers.get(name) || "").includes(expected), `${route}: ${name} includes ${expected}`);
    }
    assert.ok(response.headers.get(checklist.NOINDEX_HEADER[0]).includes(checklist.NOINDEX_HEADER[1]), `${route}: noindex`);
    assert.equal(response.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(response.headers.get("content-security-policy-report-only"), null, `${route}: enforced, not report-only`);
    await response.arrayBuffer();
  }
  // 画面が使う外のものは Google Fonts の CSS と文字だけ。script は自分のサイトからだけ。
  const csp = (await fetch(`${production.base}/`)).headers.get("content-security-policy");
  assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com;/);
  assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com;/);
  assert.match(csp, /script-src 'self';/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  // API の答えはブラウザに残させない。
  assert.equal((await fetch(`${production.base}/api/v1/health`)).headers.get("cache-control"), "no-store");
});

test("development sends CSP but not HSTS, and the legacy page may load VexFlow", async () => {
  const root = await fetch(`${development.base}/`);
  assert.ok(root.headers.get("content-security-policy").includes("default-src 'self'"));
  assert.equal(root.headers.get("strict-transport-security"), null, "HSTS only outside development");
  const legacy = await fetch(`${development.base}/legacy/original/`);
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get("content-security-policy"), /script-src 'self' https:\/\/cdn\.jsdelivr\.net/);
  assert.match(legacy.headers.get("content-security-policy"), /style-src 'self' 'unsafe-inline'/, "VexFlow writes style attributes");
  assert.match(legacy.headers.get("content-security-policy"), /img-src 'self' data:; media-src 'self';/, "the third-party background video stays blocked");
  assert.doesNotMatch(root.headers.get("content-security-policy"), /jsdelivr|unsafe-inline/, "only the legacy page gets the CDN and inline styles");
});

test("ONKAN_CSP_REPORT_ONLY sends the same policy as report-only", async () => {
  const server = await start("reportOnly", { ONKAN_ENV: "production", ONKAN_CSP_REPORT_ONLY: "true" });
  const response = await fetch(`${server.base}/`);
  assert.equal(response.headers.get("content-security-policy"), null);
  assert.ok(response.headers.get("content-security-policy-report-only").includes("default-src 'self'"));
});

test("production closes /legacy/original/ but serves the root keyboard sounds and the music font", async () => {
  for (const route of checklist.MUST_NOT_SERVE.filter((item) => item.startsWith("/legacy/"))) {
    const response = await fetch(`${production.base}${route}`, { redirect: "manual" });
    assert.equal(response.status, 404, route);
  }
  for (const route of checklist.ROOT_WAVS) {
    const response = await fetch(`${production.base}${route}`);
    assert.equal(response.status, 200, route);
    assert.equal(response.headers.get("content-type"), "audio/wav");
    assert.ok((await response.arrayBuffer()).byteLength > 1000, `${route} has sound in it`);
  }
  for (const [route, bytes] of Object.entries(checklist.FONT_BYTES)) {
    const response = await fetch(`${production.base}${route}`);
    assert.equal(response.status, 200, route);
    assert.equal((await response.arrayBuffer()).byteLength, bytes, route);
  }
  assert.equal((await fetch(`${production.base}/fonts/NotoMusic-Regular.ttf`)).headers.get("content-type"), "font/ttf");
  const health = await (await fetch(`${production.base}/api/v1/health`)).json();
  assert.equal(health.features.legacy_app, false);
  assert.equal(health.db, "ok");
});

test("every file on the serve list exists, and the deploy files exist but are not served", async () => {
  for (const route of checklist.MUST_SERVE) {
    if (route.startsWith("/api/") || route.endsWith("/")) continue;
    assert.ok(fs.existsSync(path.join(REPO_DIR, ...route.split("/").filter(Boolean))), `${route} exists in the repository`);
  }
  for (const file of ["deploy/onkan.service", "deploy/onkan-backup.service", "deploy/onkan-backup.timer", "deploy/nginx-onkan.conf", "deploy/onkan-release.sh", "deploy/onkan.env.example", "docs/DEPLOY.md", "scripts/backup.js", "scripts/smoke.js", "fonts/README.md"]) {
    assert.ok(fs.existsSync(path.join(REPO_DIR, file)), `${file} exists`);
    assert.ok(checklist.MUST_NOT_SERVE.includes(`/${file}`), `${file} is on the do-not-serve list`);
    const response = await fetch(`${production.base}/${file}`);
    assert.notEqual(response.status, 200, `/${file} is not served`);
    await response.arrayBuffer();
  }
});

test("static files carry an ETag, answer 304 when unchanged, and refuse anything but GET and HEAD", async () => {
  for (const [route, cacheControl] of checklist.CACHE_EXPECTATIONS) {
    const first = await fetch(`${production.base}${route}`);
    assert.equal(first.status, 200, route);
    assert.ok(first.headers.get("cache-control").includes(cacheControl), `${route}: ${first.headers.get("cache-control")}`);
    const etag = first.headers.get("etag");
    assert.match(etag, /^"[A-Za-z0-9_-]{27}"$/, `${route} has a strong ETag`);
    await first.arrayBuffer();
    const again = await fetch(`${production.base}${route}`, { headers: { "If-None-Match": etag } });
    assert.equal(again.status, 304, route);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
    // 途中の機器が弱い ETag（W/）に変えて送ってきても、同じものとして扱う。
    const weak = await fetch(`${production.base}${route}`, { headers: { "If-None-Match": `W/${etag}` } });
    assert.equal(weak.status, 304, `${route} with a weak validator`);
    const stale = await fetch(`${production.base}${route}`, { headers: { "If-None-Match": "\"something-else\"" } });
    assert.equal(stale.status, 200);
    await stale.arrayBuffer();
  }
  const head = await fetch(`${production.base}/app.js`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.ok(Number(head.headers.get("content-length")) > 1000);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await fetch(`${production.base}/index.html`, { method, headers: { Origin: production.base } });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
    await response.arrayBuffer();
  }
});

test("bodies over the limit are 413 without being read, and the connection is closed", async () => {
  const client = createHttpSession(production.base);
  const big = await client.post("/api/v1/auth/join", { code: "x".repeat(70 * 1024) });
  assert.equal(big.status, 413);
  assert.equal(big.body.error.code, "PAYLOAD_TOO_LARGE");
  // エラー報告は 8KB まで。画面の monitoring.js は長い文を切ってから送る。
  const report = await client.post("/api/v1/client-errors", { type: "window_error", message: "x".repeat(9 * 1024) });
  assert.equal(report.status, 413);
  assert.equal((await client.post("/api/v1/client-errors", { type: "window_error", message: "short" })).status, 202);
  // 本文を送らずに Content-Length だけで大きさを名乗っても、受け取る前に断って接続を切る。
  const raw = await sendRawRequest(
    PORTS.production,
    `POST /api/v1/auth/join HTTP/1.1\r\nHost: localhost:${PORTS.production}\r\nOrigin: ${production.base}\r\nContent-Type: application/json\r\nContent-Length: 10485760\r\n\r\n{"code":"`
  );
  assert.match(raw, /^HTTP\/1\.1 413/);
  assert.match(raw, /\r\nconnection: close\r\n/i);
});

test("health answers 503 when the database cannot be read", async () => {
  const dbFile = path.join(tmpDir, "broken.sqlite");
  const server = await start("broken", { ONKAN_ENV: "production" }, { dbFile });
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("PRAGMA busy_timeout = 5000; DROP TABLE schema_migrations");
  } finally {
    db.close();
  }
  const response = await fetch(`${server.base}/api/v1/health`);
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.status, "unavailable");
  assert.equal(body.db, "unreachable");
});

test("client error reports keep only the newest ones", () => {
  const dbFile = path.join(tmpDir, "errors.sqlite");
  const store = openDatabase(dbFile);
  try {
    for (let i = 0; i < 7; i += 1) store.insertClientError(new Date().toISOString(), { message: `e${i}` }, { keep: 3 });
    assert.equal(store.countClientErrors(), 3);
    assert.ok(CLIENT_ERRORS_KEEP >= 1000, "the server keeps a few thousand");
  } finally {
    store.close();
  }
});

test("ONKAN_BIND defaults to loopback outside development and must be an IP address", () => {
  assert.equal(parseBind("", "production"), "127.0.0.1");
  assert.equal(parseBind(undefined, "staging"), "127.0.0.1");
  assert.equal(parseBind("", "development"), "0.0.0.0");
  assert.equal(parseBind(" ::1 ", "production"), "::1");
  assert.throws(() => parseBind("localhost", "production"), /ONKAN_BIND/);
  assert.throws(() => parseBind("0.0.0.0:80", "production"), /ONKAN_BIND/);
  assert.equal(loadSettings({ ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com", ONKAN_TRUST_PROXY: "true" }).bind, "127.0.0.1");
  assert.match(production.readLog(), /listening on http:\/\/127\.0\.0\.1:/);
});

test("backupDatabase takes a consistent single-file copy of a live WAL database", () => {
  const source = path.join(tmpDir, "live.sqlite");
  const store = openDatabase(source);
  try {
    store.seedDemoIfEmpty();
    // 書き込みは -wal にあって、本体にはまだ無い（サーバーが動いている最中と同じ）。
    assert.ok(fs.statSync(`${source}-wal`).size > 0);
    const dest = path.join(tmpDir, "copy.sqlite");
    const report = backupDatabase(source, dest);
    assert.equal(report.ok, true);
    assert.equal(report.compatible, true);
    assert.equal(report.counts.teachers, 1);
    assert.equal(report.counts.students, 1);
    assert.ok(!fs.existsSync(`${dest}-wal`), "the copy needs no -wal");
    const header = fs.readFileSync(dest).subarray(18, 20);
    assert.deepEqual([...header], [1, 1], "the copy is not in WAL mode (one file is the whole database)");
    assert.throws(() => backupDatabase(source, dest), /exists/, "an existing file is not overwritten");
    // SQLite の VACUUM INTO は空のファイルになら書いてしまう。空でも、あるものには書かない。
    const empty = path.join(tmpDir, "empty.sqlite");
    fs.writeFileSync(empty, "");
    assert.throws(() => backupDatabase(source, empty), /already exists/);
    assert.equal(fs.statSync(empty).size, 0);
    assert.throws(() => backupDatabase(path.join(tmpDir, "missing.sqlite"), path.join(tmpDir, "x.sqlite")), /not found|does not exist/);
    const broken = path.join(tmpDir, "broken-copy.sqlite");
    fs.writeFileSync(broken, Buffer.alloc(4096, 7));
    assert.throws(() => inspectDatabase(broken));
  } finally {
    store.close();
  }
});

test("scripts/backup.js creates, verifies, prunes and restores", async () => {
  const dbFile = path.join(tmpDir, "backup-source.sqlite");
  const store = openDatabase(dbFile);
  store.seedDemoIfEmpty();
  store.close();
  const env = { ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com", ONKAN_DB_PATH: dbFile };
  const dir = path.join(tmpDir, "backups");
  fs.mkdirSync(dir);
  // 古い写し（20 日前）と、形の合わないファイル。古い写しだけが消える。
  const old = path.join(dir, "onkan-20200101T000000Z.sqlite");
  fs.writeFileSync(old, "old");
  const other = path.join(dir, "notes.txt");
  fs.writeFileSync(other, "keep me");
  // 3 日前の写しは --keep-days（14）の内側なので残る。
  const recentStamp = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const recent = path.join(dir, `onkan-${recentStamp}.sqlite`);
  fs.writeFileSync(recent, "recent");

  const created = await runBackup(["create", "--dir", dir, "--label", "test"], env);
  assert.equal(created.code, 0, created.stderr);
  const copies = fs.readdirSync(dir).filter((name) => /^onkan-\d{8}T\d{6}Z-test\.sqlite$/.test(name));
  assert.equal(copies.length, 1);
  assert.ok(!fs.existsSync(old), "a copy older than --keep-days is removed");
  assert.ok(fs.existsSync(other), "files that are not backups are left alone");
  assert.ok(fs.existsSync(recent), "a copy inside --keep-days is kept");
  assert.ok(!fs.readdirSync(dir).some((name) => name.endsWith(".partial")));
  const copy = path.join(dir, copies[0]);

  const verified = await runBackup(["verify", "--file", copy], {});
  assert.equal(verified.code, 0, verified.stderr);
  assert.match(verified.stdout, /整合性 ok/);

  // 使い方の誤りは 2。知らないオプションの値は出さない。
  const misuse = await runBackup(["create", "--dir", dir, "--password", "secret-value"], env);
  assert.equal(misuse.code, 2);
  assert.ok(!misuse.stderr.includes("secret-value"));

  // 戻す: いまの DB は脇へ移り、写しの中身が戻る。
  const changed = openDatabase(dbFile);
  changed.transaction(() => changed.insertClientError(new Date().toISOString(), { message: "after backup" }));
  changed.close();
  const restored = await runBackup(["restore", "--from", copy], env);
  assert.equal(restored.code, 0, restored.stderr);
  const aside = fs.readdirSync(tmpDir).filter((name) => name.startsWith("backup-source.sqlite.before-restore-"));
  assert.ok(aside.some((name) => /before-restore-\d{8}T\d{6}Z$/.test(name)), "the old database is kept aside");
  assert.equal(inspectDatabase(dbFile).counts.teachers, 1);

  // 戻した DB でサーバーが起動し、データを読める。
  const server = await start("restored", { ONKAN_ENV: "production" }, { dbFile });
  const health = await (await fetch(`${server.base}/api/v1/health`)).json();
  assert.equal(health.db, "ok");

  // 壊れた写しは戻さず、何も変えない。SQLite のファイルでないものと、開けるが中身の壊れたもの（integrity_check が
  // 通らない）の両方。後者は開けてしまうので、確かめを外すと戻ってしまう。
  const notDb = path.join(dir, "onkan-20990101T000000Z-notdb.sqlite");
  fs.writeFileSync(notDb, Buffer.alloc(8192, 3));
  const damaged = path.join(dir, "onkan-20990101T000000Z-damaged.sqlite");
  const filled = openDatabase(path.join(tmpDir, "to-damage.sqlite"));
  filled.seedDemoIfEmpty();
  for (let i = 0; i < 300; i += 1) filled.insertClientError("2026-01-01T00:00:00Z", { message: `${"x".repeat(200)}${i}` });
  filled.close();
  backupDatabase(path.join(tmpDir, "to-damage.sqlite"), damaged);
  const bytes = fs.readFileSync(damaged);
  const pageSize = bytes.readUInt16BE(16);
  const pages = bytes.length / pageSize;
  for (const page of [pages - 1, pages - 2]) for (let i = 8; i < pageSize; i += 7) bytes[page * pageSize + i] ^= 0x5a;
  fs.writeFileSync(damaged, bytes);
  assert.equal(inspectDatabase(damaged).ok, false, "the damaged copy opens but fails integrity_check");
  assert.equal((await runBackup(["verify", "--file", damaged], {})).code, 1);
  for (const broken of [notDb, damaged]) {
    const untouched = path.join(tmpDir, "untouched.sqlite");
    const refused = await runBackup(["restore", "--from", broken], { ...env, ONKAN_DB_PATH: untouched });
    assert.equal(refused.code, 1, broken);
    assert.ok(!fs.existsSync(untouched), `nothing was written for ${path.basename(broken)}`);
  }
});

test("a backup with a newer schema than this server is not restored", async () => {
  const newer = path.join(tmpDir, "newer.sqlite");
  const store = openDatabase(newer);
  store.close();
  const db = new DatabaseSync(newer);
  db.exec("INSERT INTO schema_migrations (version, name, applied_at) VALUES (999, 'future', '2030-01-01T00:00:00Z')");
  db.close();
  const report = inspectDatabase(newer);
  assert.equal(report.ok, true);
  assert.equal(report.compatible, false);
  const target = path.join(tmpDir, "target-newer.sqlite");
  const refused = await runBackup(["restore", "--from", newer], { ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com", ONKAN_DB_PATH: target });
  assert.equal(refused.code, 1);
  assert.ok(!fs.existsSync(target), "nothing was written");
});

test("scripts/smoke.js passes against local production and fails against development", async () => {
  const lines = [];
  const passed = await runSmoke(production.base, { expectEnv: "production", log: (line) => lines.push(line), checkHttpRedirect: false });
  assert.deepEqual(passed.failures, [], lines.join("\n"));
  assert.ok(passed.checks > 100);
  const failed = await runSmoke(development.base, { expectEnv: "production", log: () => {}, checkHttpRedirect: false });
  assert.ok(failed.failures.some((line) => line.includes("env")), "development is not production");
  assert.ok(failed.failures.some((line) => line.includes("/legacy/original")), "the legacy page is open in development");
  assert.ok(failed.failures.some((line) => line.includes("strict-transport-security")), "development has no HSTS");
});

test("monitoring.js keeps every error report under the server's 8KB, even in Japanese", async () => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(REPO_DIR, "monitoring.js"), "utf8");
  const listeners = {};
  const sent = [];
  const removed = [];
  const context = {
    Blob, JSON, String, Object, Math,
    window: {
      location: { href: `https://onkan.example.com/${"%E3%81%82".repeat(400)}#j=SECRETCODE` },
      addEventListener: (type, fn) => { listeners[type] = fn; }
    },
    navigator: { userAgent: "ua".repeat(500), sendBeacon: (url, blob) => { sent.push({ url, blob }); return true; } },
    localStorage: { removeItem: (key) => { removed.push(key); } }
  };
  vm.runInNewContext(source, context);
  assert.deepEqual(removed, ["onkan_device_id"], "an ID left by an older version is removed");
  listeners.error({ message: "あ".repeat(5000), filename: "い".repeat(5000), lineno: 1, colno: 2 });
  listeners.unhandledrejection({ reason: "う".repeat(9000) });
  assert.equal(sent.length, 2);
  // 制御文字は JSON で 6 バイトになる。String() が例外を投げるものでも報告は届く。
  listeners.error({ message: "あ\u0001".repeat(3000), filename: "\u0001".repeat(3000), lineno: 1, colno: 2 });
  listeners.unhandledrejection({ reason: Object.create(null) });
  assert.equal(sent.length, 4);
  assert.equal(JSON.parse(await sent.pop().blob.text()).message, "unprintable reason");
  // sendBeacon の無いブラウザでも、端末を見分ける ID を送らない。
  const fetched = [];
  context.navigator.sendBeacon = undefined;
  context.fetch = async (url, options) => { fetched.push({ url, options }); };
  listeners.error({ message: "x" });
  assert.equal(fetched.length, 1);
  assert.deepEqual(Object.keys(fetched[0].options.headers), ["Content-Type"]);
  assert.ok(!/device/i.test(fetched[0].options.body));
  for (const { url, blob } of sent) {
    assert.equal(url, "/api/v1/client-errors");
    const text = await blob.text();
    assert.ok(Buffer.byteLength(text, "utf8") <= 8 * 1024, `${Buffer.byteLength(text, "utf8")} bytes`);
    assert.ok(!text.includes("SECRETCODE"), "the part after # is never sent");
    const body = JSON.parse(text);
    assert.ok(body.message.startsWith("あ") || body.message.startsWith("う"));
  }
  // その本文をサーバーは受け取る（413 にならない）。
  const accepted = await fetch(`${production.base}/api/v1/client-errors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: production.base },
    body: await sent[0].blob.text()
  });
  assert.equal(accepted.status, 202);
});

// ---- WP-5 の確認（2026-12-12）で見つかったもの ----

const PROD_ENV = { ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com", ONKAN_TRUST_PROXY: "false" };
const restoreInto = (dbPath, from) => runBackup(["restore", "--from", from], { ...PROD_ENV, ONKAN_DB_PATH: dbPath });
function seeded(name) {
  const file = path.join(tmpDir, name);
  const store = openDatabase(file);
  store.seedDemoIfEmpty();
  store.close();
  return file;
}

test("restore refuses what is not an Onkan database, the current database itself, and a running server", async () => {
  const target = seeded("restore-target.sqlite");
  const before = fs.readFileSync(target);
  const empty = path.join(tmpDir, "zero.sqlite");
  fs.writeFileSync(empty, "");
  const foreign = path.join(tmpDir, "foreign.sqlite");
  const other = new DatabaseSync(foreign);
  other.exec("CREATE TABLE notes (x TEXT)");
  other.close();
  for (const from of [empty, foreign]) {
    assert.equal((await runBackup(["verify", "--file", from], {})).code, 1, from);
    const refused = await restoreInto(target, from);
    assert.equal(refused.code, 1, from);
    assert.match(refused.stderr, /Onkan の DB の写しではありません/);
    assert.match(refused.stderr, /いまの DB は変えていません/);
    const copied = await runBackup(["create", "--dir", path.join(tmpDir, "foreign-copies")], { ...PROD_ENV, ONKAN_DB_PATH: from });
    assert.equal(copied.code, 1, "create does not call it a good copy either");
  }
  const self = await restoreInto(target, target);
  assert.equal(self.code, 1);
  assert.match(self.stderr, /いまの DB そのもの/);
  assert.deepEqual(fs.readFileSync(target), before);

  const copy = seeded("restore-copy.sqlite");
  const running = openDatabase(target);
  const busy = await restoreInto(target, copy);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /サーバーが動いています/);
  assert.equal(running.ping(), true, "the running server still has its database");
  running.close();
  assert.equal((await restoreInto(target, copy)).code, 0, "once it is stopped, the same command works");
});

test("a copy that still has a -wal is restored with everything in it, and old -wal files go aside", async () => {
  // 強制終了の後の形: 本体と -wal の組。閉じる前に写して作る。
  const live = path.join(tmpDir, "killed-source.sqlite");
  const store = openDatabase(live);
  store.seedDemoIfEmpty();
  const killed = path.join(tmpDir, "killed.sqlite");
  fs.copyFileSync(live, killed);
  fs.copyFileSync(`${live}-wal`, `${killed}-wal`);
  store.close();

  // いまの DB は壊れていて開けず、古い -wal と -shm が残っている。
  const target = path.join(tmpDir, "broken-current.sqlite");
  fs.writeFileSync(target, Buffer.alloc(8192, 7));
  fs.writeFileSync(`${target}-wal`, "old wal");
  fs.writeFileSync(`${target}-shm`, "old shm");
  const restored = await restoreInto(target, killed);
  assert.equal(restored.code, 0, restored.stderr);
  assert.match(restored.stdout, /確かめられません/);
  assert.equal(inspectDatabase(target).counts.teachers, 1);
  const aside = fs.readdirSync(tmpDir).filter((name) => name.startsWith("broken-current.sqlite.before-restore-"));
  assert.equal(aside.length, 3, aside.join(" "));
  assert.equal(fs.readFileSync(path.join(tmpDir, aside.find((name) => name.endsWith("-wal"))), "utf8"), "old wal");
});

test("a restore that fails while copying or while swapping leaves the current database in place", () => {
  const { main } = require("../scripts/backup");
  const target = seeded("swap-target.sqlite");
  const copy = seeded("swap-copy.sqlite");
  const realRename = fs.renameSync;
  const realError = console.error;
  const realLog = console.log;
  const saved = { ...process.env };
  Object.assign(process.env, PROD_ENV, { ONKAN_DB_PATH: target });
  const messages = [];
  console.error = (line) => messages.push(line);
  console.log = () => {};
  try {
    // 入れ替えの最後の 1 手（新しいファイルに名前を付ける）だけが失敗する。
    fs.renameSync = (from, to) => {
      if (String(from).endsWith(".restoring")) throw new Error("ENOSPC: probe");
      return realRename(from, to);
    };
    assert.equal(main(["restore", "--from", copy]), 1);
    fs.renameSync = realRename;
    // 書き出しの失敗（.restoring がフォルダで、書けない）。
    fs.mkdirSync(`${target}.restoring`);
    assert.equal(main(["restore", "--from", copy]), 1);
    fs.rmdirSync(`${target}.restoring`);
  } finally {
    fs.renameSync = realRename;
    console.error = realError;
    console.log = realLog;
    for (const key of ["ONKAN_ENV", "ONKAN_PUBLIC_ORIGIN", "ONKAN_TRUST_PROXY", "ONKAN_DB_PATH"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
  assert.match(messages[0], /前の DB を元の場所へ戻しました/);
  assert.match(messages[1], /いまの DB は変えていません/);
  assert.equal(inspectDatabase(target).counts.teachers, 1);
  assert.ok(!fs.readdirSync(tmpDir).some((name) => name.startsWith("swap-target.sqlite.")), "nothing is left behind");
});

test("create removes half-written copies older than a day, and only those", async () => {
  const source = seeded("partial-source.sqlite");
  const dir = path.join(tmpDir, "partials");
  fs.mkdirSync(dir);
  const stale = path.join(dir, "onkan-20200101T000000Z.sqlite.partial");
  const fresh = path.join(dir, "onkan-20200102T000000Z.sqlite.partial");
  fs.writeFileSync(stale, "x");
  fs.writeFileSync(fresh, "x");
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  fs.utimesSync(stale, twoDaysAgo, twoDaysAgo);
  assert.equal((await runBackup(["create", "--dir", dir], { ...PROD_ENV, ONKAN_DB_PATH: source })).code, 0);
  assert.ok(!fs.existsSync(stale));
  assert.ok(fs.existsSync(fresh), "another backup may still be writing this one");
});

test("health notices a database that can be read but not written, and recovers", () => {
  const store = openDatabase(path.join(tmpDir, "write-check.sqlite"));
  const realExec = DatabaseSync.prototype.exec;
  const start = Date.now();
  let writes = 0;
  let full = false;
  DatabaseSync.prototype.exec = function exec(sql) {
    if (/user_version =/.test(sql)) {
      writes += 1;
      if (full) throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
    }
    return realExec.call(this, sql);
  };
  try {
    assert.equal(store.ping(start), true);
    assert.equal(store.ping(start + 59000), true);
    assert.equal(writes, 1, "at most one write a minute");
    full = true;
    assert.throws(() => store.ping(start + 61000), /full/);
    assert.throws(() => store.ping(start + 62000), /full/, "the failure is remembered");
    assert.equal(writes, 2);
    full = false;
    assert.equal(store.ping(start + 67000), true, "and checked again soon");
  } finally {
    DatabaseSync.prototype.exec = realExec;
    store.close();
  }
});

test("HEAD on health works, and an unreadable URL is a 400 with the security headers", async () => {
  const head = await fetch(`${production.base}/api/v1/health`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const { port } = new URL(production.base);
  const raw = await new Promise((resolve, reject) => {
    const socket = require("node:net").connect(Number(port), "127.0.0.1", () => socket.write("GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"));
    let text = "";
    socket.on("data", (chunk) => { text += chunk; });
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
  assert.match(raw, /^HTTP\/1\.1 400 /);
  assert.match(raw, /content-security-policy: /i);
  assert.match(raw, /x-content-type-options: nosniff/i);
});

test("billing is closed everywhere, and the device ID of an old page is not stored", async () => {
  for (const server of [production, development]) {
    for (const route of ["/api/v1/billing/webhook", "/api/v1/billing/checkout-session"]) {
      const response = await fetch(server.base + route, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.base }, body: "{}" });
      assert.equal(response.status, 404, route);
      assert.equal((await response.json()).error.code, "NOT_FOUND");
    }
  }
  const sent = await fetch(`${development.base}/api/v1/client-errors`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: development.base, "X-Device-Id": "dev_probe1" },
    body: JSON.stringify({ message: "device probe", device_id: "dev_probe2" })
  });
  assert.equal(sent.status, 202);
  const db = new DatabaseSync(path.join(tmpDir, "development.sqlite"), { readOnly: true });
  const rows = db.prepare("SELECT payload FROM client_errors").all().map((row) => row.payload);
  db.close();
  assert.ok(rows.some((row) => row.includes("device probe")));
  assert.ok(!rows.some((row) => /dev_probe|device_id/.test(row)));
});

test("PORT and the public URL are refused when they cannot work", () => {
  const { loadSettings } = require("../server/settings");
  const load = (extra) => loadSettings({ ...PROD_ENV, ...extra });
  assert.equal(load({}).port, 8080);
  assert.equal(load({ PORT: "8810" }).port, 8810);
  for (const PORT of ["", " ", "0", "65536", "80a", "-1", "8e3"]) assert.throws(() => load({ PORT }), /PORT must be/, JSON.stringify(PORT));
  assert.throws(() => load({ ONKAN_PUBLIC_ORIGIN: "http://onkan.example.com" }), /must start with https/);
  // 書き忘れと打ち間違いを、黙って false と読まない（全員が nginx の 1 つの IP として数えられる）。
  for (const ONKAN_TRUST_PROXY of [undefined, "", "ture", "true # nginx"]) {
    assert.throws(() => load({ ONKAN_TRUST_PROXY }), /ONKAN_TRUST_PROXY must be true or false/, String(ONKAN_TRUST_PROXY));
    assert.throws(() => load({ ONKAN_ENV: "staging", ONKAN_TRUST_PROXY }), /ONKAN_TRUST_PROXY must be true or false/);
  }
  assert.equal(load({ ONKAN_TRUST_PROXY: "True" }).trustProxy, true);
  assert.equal(load({ ONKAN_TRUST_PROXY: "off" }).trustProxy, false);
  assert.equal(loadSettings({ ONKAN_ENV: "development" }).trustProxy, false);
  assert.throws(() => load({ ONKAN_PUBLIC_ORIGIN: "http://localhost.example.com" }), /must start with https/);
  for (const ok of ["http://localhost:18080", "http://127.0.0.1:18080", "http://[::1]:18080"]) assert.equal(load({ ONKAN_PUBLIC_ORIGIN: ok }).publicOrigin, ok);
  assert.equal(loadSettings({ ONKAN_ENV: "development", ONKAN_PUBLIC_ORIGIN: "http://192.168.0.2:8080" }).publicOrigin, "http://192.168.0.2:8080");
});

test("the ETag comes from the content, not from the size", async () => {
  // 同じ大きさで中身の違う 2 つの WAV。大きさだけで作ると同じ値になり、古い音のまま 304 が返る。
  const bySize = new Map();
  let pair = null;
  for (const name of fs.readdirSync(path.join(REPO_DIR, "wav")).filter((n) => checklist.ROOT_WAVS.includes(`/wav/${n}`))) {
    const size = fs.statSync(path.join(REPO_DIR, "wav", name)).size;
    if (bySize.has(size)) pair = [bySize.get(size), name];
    bySize.set(size, name);
  }
  assert.ok(pair, "two sounds of the same size exist");
  const tags = await Promise.all(pair.map(async (name) => (await fetch(`${production.base}/wav/${name}`, { method: "HEAD" })).headers.get("etag")));
  assert.ok(tags[0] && tags[1]);
  assert.notEqual(tags[0], tags[1]);
});

test("the page takes Noto Music from this server, and links the legal pages", async () => {
  const html = fs.readFileSync(path.join(REPO_DIR, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(REPO_DIR, "styles.css"), "utf8");
  for (const url of html.match(/https:\/\/fonts\.googleapis\.com[^"]*/g) || []) assert.ok(!/Noto\+?(%20)?Music/i.test(url), url);
  const preload = /<link[^>]*rel="preload"[^>]*>/.exec(html);
  assert.ok(preload, "the font is preloaded");
  const face = /@font-face\s*\{[^}]*Noto Music[^}]*\}/.exec(css);
  assert.ok(face);
  const places = [/href="([^"]+)"/.exec(preload[0])[1], /url\(["']?([^"')]+)/.exec(face[0])[1]];
  for (const place of places) {
    const response = await fetch(new URL(place, `${production.base}/`));
    assert.equal(response.status, 200, place);
    assert.equal(response.headers.get("content-type"), "font/ttf");
    await response.arrayBuffer();
  }
  const app = fs.readFileSync(path.join(REPO_DIR, "app.js"), "utf8");
  assert.match(app, /h\("a", \{ href: "\.\/terms\.html" \}/);
  assert.match(app, /h\("a", \{ href: "\.\/privacy\.html" \}/);
  assert.match(app, /h\("a", \{ href: "\.\/contact\.html" \}, "お問い合わせ"\)/);
});

test("deploy/ stays LF, and the closed features stay closed outside development", () => {
  assert.match(fs.readFileSync(path.join(REPO_DIR, ".gitattributes"), "utf8"), /^deploy\/\*\* text eol=lf\r?$/m);
  for (const name of fs.readdirSync(path.join(REPO_DIR, "deploy"))) {
    assert.ok(!fs.readFileSync(path.join(REPO_DIR, "deploy", name)).includes(13), `${name} has no CR`);
  }
  for (const env of ["staging", "production"]) {
    const { features } = JSON.parse(fs.readFileSync(path.join(REPO_DIR, "config", `env.${env}.json`), "utf8"));
    for (const key of ["demo_login", "legacy_game_api", "legacy_app", "billing"]) assert.equal(features[key], false, `${env} ${key}`);
    assert.equal(features.noindex, true, env);
  }
});

// ---- WP-5 の再確認（2026-12-12）で見つかったもの ----

test("production does not start with an empty database when a restore was interrupted", async () => {
  const dir = path.join(tmpDir, "interrupted");
  fs.mkdirSync(dir);
  const dbFile = path.join(dir, "onkan.sqlite");
  const run = (script, args, env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(REPO_DIR, script), ...args], { env: { ...baseEnv(env), PORT: "18405", ONKAN_DB_PATH: dbFile }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    // 起動してしまったら止める（それ自体が失敗）。
    const timer = setTimeout(() => child.kill(), 8000);
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
  for (const left of ["onkan.sqlite.restoring", "onkan.sqlite.before-restore-20261201T000000Z"]) {
    fs.writeFileSync(path.join(dir, left), "x");
    for (const [script, args] of [["server/server.js", []], ["scripts/admin.js", ["list-teachers"]]]) {
      const refused = await run(script, args, PROD_ENV);
      assert.equal(refused.code, 1, `${script} ${refused.stderr}`);
      assert.match(refused.stderr, /a restore was interrupted/);
      assert.ok(refused.stderr.includes(left), "it names the file to put back");
    }
    assert.ok(!fs.existsSync(dbFile), "no empty database was made");
  }
});

test("an unexpectedly empty database does not push out the good copies", async () => {
  const dir = path.join(tmpDir, "pushed-out");
  fs.mkdirSync(dir);
  const good = path.join(dir, "onkan-20200101T000000Z.sqlite");
  backupDatabase(seeded("with-teacher.sqlite"), good);
  const empty = path.join(tmpDir, "suddenly-empty.sqlite");
  openDatabase(empty).close();
  const env = { ...PROD_ENV, ONKAN_DB_PATH: empty };
  for (let day = 0; day < 2; day += 1) {
    const refused = await runBackup(["create", "--dir", dir], env);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /先生が 1 人もいない/);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(good)], "the good copy stays, and no empty copy becomes the newest one");
  }
  // まだ先生を作っていない、始めたばかりの DB の写しは取れる。
  assert.equal((await runBackup(["create", "--dir", path.join(tmpDir, "first-days")], env)).code, 0);
});

test("restore says what went back in time, and old set-aside databases are removed after 30 days", async () => {
  const source = seeded("aside-source.sqlite");
  const copy = path.join(tmpDir, "onkan-20261201T000000Z-test.sqlite");
  backupDatabase(source, copy);
  const told = await restoreInto(source, copy);
  assert.equal(told.code, 0, told.stderr);
  assert.match(told.stdout, /2026\/12\/1 9:00:00（日本時間）/);
  assert.match(told.stdout, /先生の無効化[\s\S]*やり直してください/);
  const quiet = await runBackup(["restore", "--quiet", "yes", "--from", copy], { ...PROD_ENV, ONKAN_DB_PATH: source });
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.ok(!quiet.stdout.includes("先生の無効化"));

  const stampOf = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  // 同じ秒に 2 回戻しても断らず、先に脇へ移した DB を上書きしない。
  const taken = Array.from({ length: 10 }, (_, i) => `${source}.before-restore-${stampOf(-i / 86400)}`);
  for (const file of taken) fs.writeFileSync(file, "first");
  const twice = await restoreInto(source, copy);
  assert.equal(twice.code, 0, twice.stderr);
  for (const file of taken) assert.equal(fs.readFileSync(file, "utf8"), "first");
  const old = `${source}.before-restore-${stampOf(31)}`;
  const recent = `${source}.before-restore-${stampOf(29)}`;
  for (const file of [old, `${old}-wal`, recent]) fs.writeFileSync(file, "x");
  assert.equal((await runBackup(["create", "--dir", path.join(tmpDir, "aside-copies")], { ...PROD_ENV, ONKAN_DB_PATH: source })).code, 0);
  // 一覧を読んだ後に、ほかの回が先に片付けた。
  const hook = path.join(tmpDir, "vanished.js");
  fs.writeFileSync(hook, 'const fs = require("node:fs"); const real = fs.readdirSync; fs.readdirSync = (...args) => [...real(...args), "onkan-20200101T000000Z.sqlite.partial", "onkan-20200101T000000Z.sqlite"];');
  const raced = await runBackup(["create", "--dir", path.join(tmpDir, "raced-copies")], { ...PROD_ENV, ONKAN_DB_PATH: source, NODE_OPTIONS: `--require "${hook.replace(/\\/g, "/")}"` });
  assert.equal(raced.code, 0, raced.stderr);
  assert.deepEqual([old, `${old}-wal`, recent, source].map((file) => fs.existsSync(file)), [false, false, true, true]);
});
