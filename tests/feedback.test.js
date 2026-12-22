// 画面からの意見（WP-6）。POST /api/v1/feedback と scripts/admin.js feedback。
//
// 守っていること: 先生だけが送れる（生徒・ログインしていない・別のサイトは断る）、空と 2,000 文字を超える本文は
// 400（文字はコードポイントで数える）、先生ごとに 1 時間 10 件まで、参加リンク・設定用リンクの秘密は残さない、
// 運営者が新しい順に読める。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { startOnkanServer, runAdmin } = require("./helpers/onkan-server");
const { createHttpSession } = require("./helpers/http-session");

const PORT = 18501;

let tmpDir;
let server;
test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-feedback-"));
  server = await startOnkanServer({ port: PORT, dbFile: path.join(tmpDir, "feedback.sqlite"), runtimeFile: path.join(tmpDir, "state.json") });
});
test.after(async () => {
  if (server) await server.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function demo(role) {
  const session = createHttpSession(server.base);
  const response = await session.post("/api/v1/auth/demo-login", { role });
  assert.equal(response.status, 200, response.text);
  return session;
}

function feedbackRows() {
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM feedback ORDER BY id").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test("a teacher sends feedback from the notebook and the operator reads it newest first", async () => {
  const teacher = await demo("teacher");
  const sent = await teacher.post("/api/v1/feedback", { body: "  マイクが C4 を聴き取りにくいです。\r\n2 行目  " });
  assert.equal(sent.status, 201, sent.text);
  assert.equal(typeof sent.body.feedback.id, "number");

  // ちょうど 2,000 文字（かなは 1 文字。UTF-16 でも 1 単位だが、絵文字は 2 単位でも 1 文字に数える）。
  const longest = `${"あ".repeat(1999)}🎹`;
  assert.equal((await teacher.post("/api/v1/feedback", { body: longest })).status, 201);
  const tooLong = await teacher.post("/api/v1/feedback", { body: `${longest}あ` });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.error.details.max_length, 2000);

  for (const body of ["", "   \n ", undefined, 42, null]) {
    const refused = await teacher.post("/api/v1/feedback", { body });
    assert.equal(refused.status, 400, String(body));
    assert.equal(refused.body.error.details.field, "body");
  }

  // 生徒の参加リンクを貼られても、あいことばは残さない。
  assert.equal((await teacher.post("/api/v1/feedback", { body: "このリンクで入れません https://onkan.example/#j=ABCDEFGHJK" })).status, 201);

  const rows = feedbackRows();
  assert.equal(rows.length, 3);
  assert.equal(rows[0].body, "マイクが C4 を聴き取りにくいです。\n2 行目");
  assert.equal(rows[0].account_type, "teacher");
  assert.equal(rows[0].account_id, "teacher_demo");
  assert.equal([...rows[1].body].length, 2000);
  assert.doesNotMatch(rows[2].body, /ABCDEFGHJK/);
  assert.match(rows[2].body, /#j=\[redacted\]/);

  const env = { ONKAN_ENV: "development", ONKAN_DB_PATH: server.env.ONKAN_DB_PATH, PORT: String(PORT) };
  const listed = await runAdmin(["feedback"], env);
  assert.equal(listed.code, 0, listed.stderr);
  assert.match(listed.stdout, /teacher@example\.com（デモ先生）/);
  assert.match(listed.stdout, /マイクが C4 を聴き取りにくいです。\n2 行目/);
  // 新しい順。
  assert.ok(listed.stdout.indexOf("#j=[redacted]") < listed.stdout.indexOf("マイクが C4"));
  assert.match(listed.stdout, /--- 3 件/);

  const limited = await runAdmin(["feedback", "--limit", "1"], env);
  assert.match(limited.stdout, /--- 1 件（新しい順。--limit 1 で切りました）/);
  assert.doesNotMatch(limited.stdout, /マイクが C4/);

  const future = await runAdmin(["feedback", "--since", "2999-01-01"], env);
  assert.equal(future.code, 0);
  assert.match(future.stdout, /2999-01-01 からのご意見はありません/);

  for (const bad of [["--since", "2026/12/01"], ["--since", "2026-13-40"], ["--limit", "0"], ["--limit", "x"], ["--email", "a@example.test"]]) {
    const refused = await runAdmin(["feedback", ...bad], env);
    assert.equal(refused.code, 2, bad.join(" "));
  }
});

test("only a signed-in teacher on this site can send feedback, at most 10 an hour", async () => {
  const before = feedbackRows().length;
  const student = await demo("student");
  const fromStudent = await student.post("/api/v1/feedback", { body: "せんせい だいすき" });
  assert.equal(fromStudent.status, 403);

  const anonymous = createHttpSession(server.base);
  assert.equal((await anonymous.post("/api/v1/feedback", { body: "だれ" })).status, 401);

  const teacher = await demo("teacher");
  const crossSite = await teacher.post("/api/v1/feedback", { body: "外から" }, { origin: "https://evil.example" });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.body.error.code, "FORBIDDEN_ORIGIN");
  const form = await teacher.request("POST", "/api/v1/feedback", { rawBody: "body=x", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(form.status, 415);
  assert.equal(feedbackRows().length, before);

  // 前のテストで同じ先生が 3 件送っている。あと 7 件で 10 件、11 件目は 429。
  const already = feedbackRows().filter((row) => row.account_id === "teacher_demo").length;
  for (let i = already; i < 10; i += 1) {
    assert.equal((await teacher.post("/api/v1/feedback", { body: `意見 ${i}` })).status, 201, `feedback ${i + 1}`);
  }
  const limited = await teacher.post("/api/v1/feedback", { body: "11 件目" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal(feedbackRows().filter((row) => row.account_id === "teacher_demo").length, 10);
});
