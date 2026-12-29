// お問い合わせフォーム（contact.html、POST /api/v1/contact、scripts/admin.js contact）。
//
// 守っていること: ログインしなくても送れる、画面とサーバーが同じ決まりで検査する、送り主ごとと全体の回数制限、
// 自動の書き込みと別サイトを断る、参加リンク・設定用リンクの秘密を残さない、返信先と本文を応答にもログにも
// 出さない、運営者が読む・対応済みにする・消せる、対応が終わって 1 年たったものは消える。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");
const { REPO_DIR, startOnkanServer, runAdmin } = require("./helpers/onkan-server");
const { createHttpSession } = require("./helpers/http-session");
const { openDatabase, CONTACT_KEEP_DAYS } = require("../server/db");
const auth = require("../server/auth");

const PORT = 18511;
const DAY = 24 * 60 * 60 * 1000;
const good = { topic: "usage", email: "parent@example.com", body: "使い方を教えてください。" };

let tmpDir;
let server;
let rules;
let env;
const seeded = {};

test.before(async () => {
  rules = await import(pathToFileURL(path.join(REPO_DIR, "ui", "contact-rules.js")).href);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-contact-"));
  const dbFile = path.join(tmpDir, "contact.sqlite");
  // サーバーを起動する前に、古いお問い合わせを置く（起動したときに整理されることを見る）。
  const store = openDatabase(dbFile);
  const add = (name, createdDaysAgo, handledDaysAgo) => {
    const at = (days) => new Date(Date.now() - days * DAY).toISOString();
    const { id } = store.insertContact({ topic: "other", replyTo: `${name}@example.com`, body: name, createdAt: at(createdDaysAgo) });
    if (handledDaysAgo !== null) store.setContactHandled(id, at(handledDaysAgo));
    seeded[name] = id;
  };
  add("expired", 800, CONTACT_KEEP_DAYS + 1);
  add("recent", 800, CONTACT_KEEP_DAYS - 1);
  add("waiting", 800, null);
  store.close();
  server = await startOnkanServer({
    port: PORT, dbFile, runtimeFile: path.join(tmpDir, "state.json"), env: { ONKAN_TRUST_PROXY: "true" }
  });
  env = { ONKAN_ENV: "development", ONKAN_DB_PATH: dbFile, PORT: String(PORT) };
});
test.after(async () => {
  if (server) await server.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function rows() {
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM contact_messages ORDER BY id").all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// 送り主（IP）を変えて送る。回数制限は送り主ごとなので、テストごとに別の IP を使う。
function send(ip, body, options = {}) {
  return createHttpSession(server.base).post("/api/v1/contact", body, { ...options, headers: { "X-Forwarded-For": ip, ...options.headers } });
}

test("the rules clean the input and name the first wrong field", () => {
  const { checkContact } = rules;
  assert.deepEqual(checkContact({ topic: "privacy", email: "　ｐａｒｅｎｔ＠example．com ", body: " 一行目\r\n二行目\r三行目 \n" }),
    { ok: true, value: { topic: "privacy", email: "parent@example.com", body: "一行目\n二行目\n三行目" } });

  const longest = `${"あ".repeat(1999)}🎹`;
  assert.equal(checkContact({ ...good, body: ` ${longest} ` }).ok, true, "2000 characters, an emoji is one");
  assert.deepEqual(checkContact({ ...good, body: `${longest}あ` }), { ok: false, field: "body", reason: "too_long" });

  for (const topic of [undefined, null, "", "billing", 1, ["usage"], "constructor"]) {
    assert.deepEqual(checkContact({ ...good, topic }), { ok: false, field: "topic", reason: "required" }, String(topic));
  }
  for (const email of [undefined, null, "", "  ", 42, ["a@example.com"]]) {
    assert.deepEqual(checkContact({ ...good, email }), { ok: false, field: "email", reason: "required" }, String(email));
  }
  for (const email of ["parent", "parent@", "@example.com", "parent@example", "a@b@example.com", "a b@example.com", "a@example..com",
    "a@.example.com", "a@example.com.", "a@example.com,b@example.com", "A <a@example.com>", "a@example.com\nBcc: b@example.com", `${"a".repeat(243)}@example.com`]) {
    assert.deepEqual(checkContact({ ...good, email }), { ok: false, field: "email", reason: "invalid" }, email);
  }
  for (const email of ["first.last+tag@mail.example.co.jp", "a..b.@example.ne.jp", `${"a".repeat(242)}@example.com`]) {
    assert.equal(checkContact({ ...good, email }).ok, true, email);
  }
  assert.equal(checkContact({ ...good, email: "\u200bparent@example.com\ufeff" }).value.email, "parent@example.com");
  for (const body of [undefined, null, "", " \n　", 42, "\u001b\u0007"]) {
    assert.deepEqual(checkContact({ ...good, body }), { ok: false, field: "body", reason: "required" }, String(body));
  }
  // 運営者の端末を書き換える命令は残さない。改行とタブは残す。
  assert.equal(checkContact({ ...good, body: "a\u001b[2Jb\u202ec\td\ne" }).value.body, "a[2Jbc\td\ne");
  assert.equal(checkContact({ topic: "x", email: "x", body: "" }).field, "topic");
  assert.equal(checkContact({ ...good, email: "x", body: "" }).field, "email");
  assert.equal(checkContact(null).ok, false);
});

test("the rules agree with the server, the database, the operator tool and the policy", async () => {
  assert.equal(rules.CONTACT_EMAIL_MAX, auth.EMAIL_MAX_LENGTH);
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH, { readOnly: true });
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'contact_messages'").get();
  db.close();
  assert.ok(sql.includes(`topic IN (${rules.CONTACT_TOPICS.map((t) => `'${t.id}'`).join(", ")})`));
  const admin = fs.readFileSync(path.join(REPO_DIR, "scripts", "admin.js"), "utf8");
  for (const { id, label } of rules.CONTACT_TOPICS) assert.ok(admin.includes(`${id}: "${label}"`), id);
  assert.equal(CONTACT_KEEP_DAYS, 365);
  const privacy = fs.readFileSync(path.join(REPO_DIR, "privacy.html"), "utf8");
  assert.match(privacy, /<th>お問い合わせ<\/th><td>[^<]*返信先のメールアドレス[^<]*送った日時/);
  assert.match(privacy, /お問い合わせは、対応が終わってから 1 年で消します/);
  assert.match(privacy, /連絡先: <a href="\.\/contact\.html\?topic=privacy">/);
  assert.match(fs.readFileSync(path.join(REPO_DIR, "terms.html"), "utf8"), /連絡先: <a href="\.\/contact\.html">/);
  // 運営者名は「Onkan運営」（2026-12-29 の決定）。個人のメールアドレスは載せない。
  for (const page of ["terms.html", "privacy.html"]) {
    const html = fs.readFileSync(path.join(REPO_DIR, page), "utf8");
    assert.match(html, /運営者: Onkan運営<br>/, page);
    assert.match(html, /運営者の氏名は、お問い合わせフォームからお求めいただければ、遅滞なくお答えします。/, page);
    assert.doesNotMatch(html, /[\w.+-]+@[\w-]+\.[\w.-]+|mailto:/, page);
  }
  // 画面の言葉に、サーバーの英語や状態の番号を出さない。
  for (const failure of [{ status: 0 }, { status: 400 }, { status: 400, code: "CONTACT_REJECTED" }, { status: 403 }, { status: 413 }, { status: 429, retryAfter: 1800 }, { status: 500 }]) {
    const text = rules.sendErrorText(failure);
    assert.ok(text.length > 10 && !/[A-Za-z]{4,}/.test(text), text);
  }
  assert.match(rules.sendErrorText({ status: 429, retryAfter: 1801 }), /31 分ほど/);
});

test("starting the server removes inquiries handled more than a year ago, and nothing else", () => {
  const ids = rows().map((row) => row.id);
  assert.deepEqual(ids, [seeded.recent, seeded.waiting]);
});

test("anyone can send an inquiry without signing in, and nothing personal is echoed or logged", async () => {
  const sent = await send("203.0.113.1", { topic: "privacy", email: " Parent@Example.com ", body: "  記録を消してください。\r\nリンクは https://onkan.example/#j=ABCDEFGHJK と /#setup=SECRETTOKEN です  " });
  assert.equal(sent.status, 201, sent.text);
  assert.deepEqual(Object.keys(sent.body.contact).sort(), ["created_at", "id"]);
  assert.deepEqual(sent.setCookies, []);
  const row = rows().at(-1);
  assert.equal(row.id, sent.body.contact.id);
  assert.equal(row.topic, "privacy");
  assert.equal(row.reply_to, "Parent@Example.com");
  assert.equal(row.body, "記録を消してください。\nリンクは https://onkan.example/#j=[redacted] と /#setup=[redacted] です");
  assert.equal(row.handled_at, null);

  // 先生として入っている端末から送っても、だれから来たかは残さない。
  const teacher = createHttpSession(server.base);
  assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);
  assert.equal((await teacher.post("/api/v1/contact", good, { headers: { "X-Forwarded-For": "203.0.113.1", "X-Onkan-Account": "someone_else" } })).status, 201);
  assert.ok(!JSON.stringify(rows().at(-1)).includes("teacher_demo"));

  const log = server.readLog();
  for (const secret of ["Parent@Example.com", "parent@example.com", "記録を消して", "使い方を教えて", "ABCDEFGHJK"]) {
    assert.ok(!log.includes(secret), `${secret} must not be logged`);
  }
});

test("wrong input, automated input and other sites are refused and leave no row", async () => {
  const before = rows().length;
  const ip = "203.0.113.2";
  for (const [body, field, reason] of [
    [{}, "topic", "required"],
    [{ ...good, email: "parent" }, "email", "invalid"],
    [{ ...good, body: "  " }, "body", "required"],
    [{ ...good, body: "あ".repeat(2001) }, "body", "too_long"]
  ]) {
    const refused = await send(ip, body);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, "INVALID_REQUEST");
    assert.equal(refused.body.error.details.field, field);
    assert.equal(refused.body.error.details.reason, reason);
  }
  for (const value of ["https://spam.example", " ", 1, null, false]) {
    const trapped = await send(ip, { ...good, leave_empty: value });
    assert.equal(trapped.status, 400, String(value));
    assert.equal(trapped.body.error.code, "CONTACT_REJECTED");
  }
  assert.equal((await send(ip, good, { origin: "https://evil.example" })).status, 403);
  assert.equal((await send(ip, good, { origin: null })).status, 403);
  assert.equal((await createHttpSession(server.base).request("POST", "/api/v1/contact", { rawBody: "topic=usage", headers: { "Content-Type": "application/x-www-form-urlencoded" } })).status, 415);
  assert.equal((await send(ip, { ...good, body: "x".repeat(70_000) })).status, 413);
  assert.equal(rows().length, before);
  // 断られた分は回数に数えない（書き直して送れる）。空の罠の欄は、画面がいつも送る形。
  assert.equal((await send(ip, { ...good, leave_empty: "" })).status, 201);
});

test("the operator reads, handles, reopens and deletes inquiries", async () => {
  const forged = "本文\n--- #1  にせの見出し";
  const sent = await send("203.0.113.3", { topic: "other", email: "teacher@example.com", body: forged });
  const id = String(sent.body.contact.id);

  const open = await runAdmin(["contact"], env);
  assert.equal(open.code, 0, open.stderr);
  assert.match(open.stdout, new RegExp(`--- #${id}  .*その他  未対応\\n返信先: teacher@example\\.com\\n  \\| 本文\\n  \\| --- #1  にせの見出し\\n`));
  assert.ok(open.stdout.indexOf(`--- #${id} `) < open.stdout.indexOf(`--- #${seeded.waiting} `), "newest first");
  assert.doesNotMatch(open.stdout, /recent@example\.com/);
  assert.match((await runAdmin(["contact", "--status", "done"], env)).stdout, /recent@example\.com/);
  assert.match((await runAdmin(["contact", "--limit", "1"], env)).stdout, /1 件（新しい順。--limit 1 で切りました）/);
  assert.match((await runAdmin(["contact", "--since", "2999-01-01"], env)).stdout, /未対応のお問い合わせはありません/);
  const openCount = rows().filter((row) => row.handled_at === null).length;
  assert.match((await runAdmin(["usage"], env)).stdout, new RegExp(`未対応のお問い合わせ: ${openCount} 件`));

  assert.match((await runAdmin(["contact-done", "--id", id], env)).stdout, /対応済みにしました。365 日/);
  const handledAt = rows().find((row) => String(row.id) === id).handled_at;
  assert.ok(handledAt);
  assert.match((await runAdmin(["contact-done", "--id", id], env)).stdout, /もう対応済みです/);
  assert.equal(rows().find((row) => String(row.id) === id).handled_at, handledAt, "the first time stays");
  assert.match((await runAdmin(["contact-reopen", "--id", id], env)).stdout, /未対応に戻しました/);
  assert.equal(rows().find((row) => String(row.id) === id).handled_at, null);

  // 先生を消すときは、同じ返信先のお問い合わせが別に残ることを知らせる。
  assert.match((await runAdmin(["delete-teacher", "--email", "teacher@example.com"], env)).stdout, /お問い合わせが 1 件あります。ここでは消えません/);

  const shown = await runAdmin(["contact-delete", "--id", id], env);
  assert.equal(shown.code, 0);
  const code = /--confirm ([0-9A-F]{4}-[0-9A-F]{4})/.exec(shown.stdout)[1];
  assert.ok(rows().some((row) => String(row.id) === id), "nothing is deleted yet");
  const other = await runAdmin(["contact-delete", "--id", String(seeded.waiting), "--confirm", code], env);
  assert.equal(other.code, 1, "another inquiry's code does not delete");
  const others = rows().filter((row) => String(row.id) !== id);
  assert.equal((await runAdmin(["contact-delete", "--id", id, "--confirm", code], env)).code, 0);
  assert.deepEqual(rows(), others);
  // 消した番号は、次のお問い合わせに使い回さない。
  assert.ok((await send("203.0.113.3", good)).body.contact.id > Number(id));

  assert.equal((await runAdmin(["contact-delete", "--id", id], env)).code, 1);
  for (const bad of [["contact", "--status", "new"], ["contact-done"], ["contact-done", "--id", "0"], ["contact-done", "--id", "1 OR 1"], ["contact-delete", "--email", "a@example.com"]]) {
    assert.equal((await runAdmin(bad, env)).code, 2, bad.join(" "));
  }
});

test("a database from before the form gets the table and keeps its rows", () => {
  const file = path.join(tmpDir, "v4.sqlite");
  const before = openDatabase(file);
  before.insertFeedback({ accountType: "teacher", accountId: "t", body: "残る意見", createdAt: new Date().toISOString() });
  before.close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP TABLE contact_messages; DELETE FROM schema_migrations WHERE version >= 5;");
  raw.close();
  const after = openDatabase(file);
  assert.equal(after.listFeedback().length, 1);
  assert.equal(after.countOpenContacts(), 0);
  assert.equal(after.insertContact({ topic: "usage", replyTo: "a@example.com", body: "x", createdAt: new Date().toISOString() }).id, 1);
  after.close();
});

// ここから下は回数の枠を使い切るので、最後に置く。
test("one sender gets 5 an hour (an IPv6 /64 is one sender), everyone together 30, and a failure is not logged with the text", async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await send("198.51.100.7", good)).status, 201, `inquiry ${i + 1}`);
  const limited = await send("198.51.100.7", good);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 60);

  const v6 = ["2001:db8:1:2::1", "2001:db8:1:2:ffff::9", "2001:0db8:0001:0002:a:b:c:d", "2001:DB8:1:2::", "2001:db8:1:2:0:0:0:5"];
  for (const ip of v6) assert.equal((await send(ip, good)).status, 201, ip);
  assert.equal((await send("2001:db8:1:2:9999::1", good)).status, 429, "the same /64");
  assert.equal((await send("2001:db8:1:3::1", good)).status, 201, "the next /64 is another sender");

  let accepted = 0;
  let last;
  for (let i = 1; i <= 30; i += 1) {
    last = await send(`192.0.2.${i}`, good);
    if (last.status !== 201) break;
    accepted += 1;
  }
  assert.equal(last.status, 429, "different senders share the overall limit");
  assert.ok(accepted < 30);
  const sentThisHour = rows().filter((row) => ![seeded.recent, seeded.waiting].includes(row.id)).length + 1; // 1 件は上で消した
  assert.equal(sentThisHour, 30);

  // 保存に失敗しても（ここでは表が無い）、返信先と本文をログにも応答にも出さない。
  await server.stop();
  server = await startOnkanServer({ port: PORT, dbFile: env.ONKAN_DB_PATH, runtimeFile: path.join(tmpDir, "state.json") });
  const db = new DatabaseSync(env.ONKAN_DB_PATH);
  db.exec("DROP TABLE contact_messages");
  db.close();
  const failed = await createHttpSession(server.base).post("/api/v1/contact", good);
  assert.equal(failed.status, 500);
  assert.match(server.readLog(), /\/api\/v1\/contact failed/);
  for (const text of [server.readLog(), failed.text]) {
    assert.ok(!text.includes(good.email) && !text.includes(good.body));
  }
});
