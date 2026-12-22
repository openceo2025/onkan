// 1 人あたりのセッションの上限（WP-6。WP-3a の確認で見つかった「参加のたびに sessions の行が増え続ける」）。
// 上限（10）を超えたら、最近使っていないものから消す。ほかの人のセッションには触らない。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { startOnkanServer, runAdmin } = require("./helpers/onkan-server");
const { createHttpSession } = require("./helpers/http-session");

const PORT = 18502;
const LIMIT = 10;

let tmpDir;
let server;
test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-session-cap-"));
  server = await startOnkanServer({ port: PORT, dbFile: path.join(tmpDir, "cap.sqlite"), runtimeFile: path.join(tmpDir, "state.json") });
});
test.after(async () => {
  if (server) await server.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function sessionRows(accountType, accountId) {
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH, { readOnly: true });
  try {
    return db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE account_type = ? AND account_id = ?").get(accountType, accountId).n;
  } finally {
    db.close();
  }
}

test("joining again and again keeps at most 10 sessions per student, dropping the least recently used", async () => {
  const teacher = createHttpSession(server.base);
  assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);
  const other = createHttpSession(server.base);
  assert.equal((await other.post("/api/v1/auth/demo-login", { role: "student" })).status, 200);
  const added = await teacher.post("/api/v1/students", { name: "なんども" });
  assert.equal(added.status, 201, added.text);
  const { student_id: studentId, join_code: code } = added.body.student;

  const devices = [];
  for (let i = 0; i < LIMIT + 3; i += 1) {
    const device = createHttpSession(server.base);
    assert.equal((await device.post("/api/v1/auth/join", { code })).status, 200);
    devices.push(device);
    // 同じミリ秒に作られても順が決まることは db 側で rowid を使って固定してある。ここでは時刻も少しずらす。
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  assert.equal(sessionRows("student", studentId), LIMIT);

  // 古い 3 台はログインが切れ、新しい 10 台は入ったまま。
  for (const [i, device] of devices.entries()) {
    const status = (await device.get("/api/v1/me")).status;
    assert.equal(status, i < 3 ? 401 : 200, `device ${i}`);
  }
  // ほかの人のセッションは消えない。
  assert.equal((await other.get("/api/v1/me")).status, 200);
  assert.equal((await teacher.get("/api/v1/me")).status, 200);
  assert.equal(sessionRows("student", "student_demo"), 1);
  assert.equal(sessionRows("teacher", "teacher_demo"), 1);

  // 運営者の道具で、先生ごとのセッションの行の数が見られる。
  const env = { ONKAN_ENV: "development", ONKAN_DB_PATH: server.env.ONKAN_DB_PATH, PORT: String(PORT) };
  const usage = await runAdmin(["usage"], env);
  assert.equal(usage.code, 0, usage.stderr);
  const line = usage.stdout.split("\n").find((item) => item.startsWith("teacher@example.com\t"));
  assert.ok(line, usage.stdout);
  const cells = line.split("\t");
  assert.equal(cells[3], "2"); // 生徒
  assert.equal(cells[5], "0"); // 最近の練習
  assert.equal(cells[10], "1/11"); // セッション（先生/生徒）
  assert.match(usage.stdout, /セッションの行: 先生 1、生徒 11/);
  assert.equal((await runAdmin(["usage", "--days", "0"], env)).code, 2);
});

test("a session just issued is never trimmed, even when the others look newer (the server clock went back)", async () => {
  const teacher = createHttpSession(server.base);
  assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);
  const added = await teacher.post("/api/v1/students", { name: "とけい" });
  assert.equal(added.status, 201, added.text);
  const { student_id: studentId, join_code: code } = added.body.student;

  // 時計が戻る前に使われた（last_seen_at がいまより後の）セッションを、上限ぶん置いておく。
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const expires = new Date(Date.now() + 100 * 24 * 60 * 60 * 1000).toISOString();
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH);
  try {
    const insert = db.prepare(`
      INSERT INTO sessions (token_hash, account_type, account_id, created_at, last_seen_at, expires_at)
      VALUES (?, 'student', ?, ?, ?, ?)
    `);
    for (let i = 0; i < LIMIT; i += 1) insert.run(`future-${i}`.padEnd(64, "0"), studentId, future, future, expires);
  } finally {
    db.close();
  }

  const device = createHttpSession(server.base);
  assert.equal((await device.post("/api/v1/auth/join", { code })).status, 200);
  assert.equal((await device.get("/api/v1/me")).status, 200);
  assert.equal(sessionRows("student", studentId), LIMIT);
});
