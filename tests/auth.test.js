// 認証（WP-3a、計画書 D3・D4）を、サーバーを実際に起動して外から確かめる。
// 先生はメールアドレスとパスワード、生徒は参加コード、ログイン状態はサーバー側のセッション（クッキー）。
// X-Account-Id は無視する。状態を変えるリクエストは Origin を確かめる。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { createHttpSession, parseSetCookie } = require("./helpers/http-session");
const { startOnkanServer, runAdmin, setupTokenFrom, sendRawRequest, baseEnv, SERVER_PATH } = require("./helpers/onkan-server");
const { MIGRATIONS, openDatabase } = require("../server/db");
const { requireEnvironment } = require("../server/settings");
const { JOIN_CODE_PATTERN, hashToken } = require("../server/auth");

const PORTS = {
  main: 18200,
  limits: 18201,
  production: 18202,
  timing: 18203,
  migrated: 18204,
  proxy: 18205,
  devFault: 18206,
  startup: 18207,
  host: 18208,
  demoDev: 18209,
  casing: 18210,
  setupCheck: 18211
};

// テスト用の値。本物のパスワードではない。
const PASSWORD = "onkan-test-password-1";
const DAY_SECONDS = 24 * 60 * 60;

let tmpDir;
let main;
const servers = [];
// テストの途中で見た秘密（クッキーの値、参加コード、設定用トークン、パスワード）。最後に、サーバーの
// ログに出ていないことを確かめる。
const secrets = new Set([PASSWORD]);
let emailCounter = 0;

function nextEmail(prefix = "teacher") {
  emailCounter += 1;
  return `${prefix}${emailCounter}@example.test`;
}

async function startServer(name, env = {}, options = {}) {
  const server = await startOnkanServer({
    port: PORTS[name],
    dbFile: options.dbFile || path.join(tmpDir, `${name}.sqlite`),
    runtimeFile: path.join(tmpDir, `${name}-state.json`),
    env
  });
  servers.push(server);
  return server;
}

function adminEnv(server) {
  return {
    ONKAN_ENV: server.env.ONKAN_ENV || "development",
    ONKAN_DB_PATH: server.env.ONKAN_DB_PATH,
    ONKAN_PUBLIC_ORIGIN: server.env.ONKAN_PUBLIC_ORIGIN,
    PORT: server.env.PORT
  };
}

async function admin(server, args) {
  const result = await runAdmin(args, adminEnv(server));
  assert.equal(result.code, 0, `admin ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout;
}

async function createTeacher(server, email, { plan } = {}) {
  const args = ["create-teacher", "--email", email, "--name", "テスト先生"];
  if (plan) args.push("--plan", plan);
  const token = setupTokenFrom(await admin(server, args));
  secrets.add(token);
  return token;
}

async function setup(server, token, password = PASSWORD) {
  const session = createHttpSession(server.base);
  const response = await session.post("/api/v1/auth/setup", { token, password });
  if (session.cookie()) secrets.add(session.cookie());
  return { session, response };
}

async function signedInTeacher(server, options = {}) {
  const email = options.email || nextEmail();
  const token = await createTeacher(server, email, options);
  const { session, response } = await setup(server, token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return { session, email, account: response.body.account };
}

async function login(server, email, password, session = createHttpSession(server.base)) {
  const response = await session.post("/api/v1/auth/login", { email, password });
  if (session.cookie()) secrets.add(session.cookie());
  return { session, response };
}

async function addStudent(teacher, name = "生徒") {
  const response = await teacher.post("/api/v1/students", { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  secrets.add(response.body.student.join_code);
  return response.body.student;
}

async function join(server, code) {
  const session = createHttpSession(server.base);
  const response = await session.post("/api/v1/auth/join", { code });
  if (session.cookie()) secrets.add(session.cookie());
  return { session, response };
}

async function joinedStudent(server, code) {
  const { session, response } = await join(server, code);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return session;
}

// 動作中のサーバーと同じ DB を、テストの側から直接いじる（期限切れを作るなど）。
function withDb(server, fn) {
  const db = new DatabaseSync(server.env.ONKAN_DB_PATH);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return fn(db);
  } finally {
    db.close();
  }
}

// セッションのクッキーの属性と名前。Secure を付けるときの名前は __Host-onkan_sid（WP-5）。
function cookieAttributes(response) {
  const line = response.setCookies.find((item) => item.startsWith("onkan_sid=") || item.startsWith("__Host-onkan_sid="));
  assert.ok(line, "a session cookie is set");
  const parsed = parseSetCookie(line);
  return { ...parsed.attrs, name: parsed.name };
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-auth-test-"));
  main = await startServer("main");
});

test.after(async () => {
  for (const server of servers) await server.stop();
  // -wal と -shm も含めて、プロセスが全部終わってから消す（Windows では開いたままのファイルを消せない）。
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("a teacher sets a password from the one-time link and logs in with it", async () => {
  const email = nextEmail();
  const token = await createTeacher(main, email);

  // 短すぎるパスワードはリンクを消費せずに断る。
  const short = await setup(main, token, "short");
  assert.equal(short.response.status, 400);
  assert.equal(short.response.body.error.code, "INVALID_PASSWORD");

  const { session, response } = await setup(main, token);
  assert.equal(response.status, 200);
  assert.equal(response.body.account.role, "teacher");
  assert.equal(response.body.account.email, email);
  assert.equal(response.body.account.plan, "free");
  assert.equal(response.body.account.student_limit, 3);
  assert.equal(response.body.account.password_hash, undefined);
  const setupCookie = session.cookie();
  assert.ok(setupCookie);
  assert.equal((await session.get("/api/v1/me")).status, 200);

  // ログインのたびにセッションの値が変わる。前から持っていたクッキーの値は使い回さず、消す。
  const first = await login(main, email, PASSWORD, session);
  assert.equal(first.response.status, 200);
  const firstCookie = session.cookie();
  const second = await login(main, email.toUpperCase(), PASSWORD, session);
  assert.equal(second.response.status, 200, "the email is matched case-insensitively");
  const secondCookie = session.cookie();
  assert.equal(new Set([setupCookie, firstCookie, secondCookie]).size, 3, "every login issues a new value");

  const replay = createHttpSession(main.base);
  replay.setCookie("onkan_sid", firstCookie);
  assert.equal((await replay.get("/api/v1/me")).status, 401, "the cookie sent with the next login is discarded");
  assert.equal((await session.get("/api/v1/me")).status, 200);

  // 別の端末でのログインは、この端末のセッションを切らない。
  const other = await login(main, email, PASSWORD);
  assert.equal(other.response.status, 200);
  assert.notEqual(other.session.cookie(), secondCookie);
  assert.equal((await session.get("/api/v1/me")).status, 200);
});

test("a wrong password, an unknown email and a teacher without a password get the same answer", async () => {
  const { email } = await signedInTeacher(main);
  const pending = nextEmail("pending");
  await createTeacher(main, pending);

  const wrongPassword = await login(main, email, `${PASSWORD}-wrong`);
  const unknownEmail = await login(main, nextEmail("nobody"), `${PASSWORD}-wrong`);
  const noPasswordYet = await login(main, pending, PASSWORD);
  for (const { response } of [wrongPassword, unknownEmail, noPasswordYet]) {
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, wrongPassword.response.body);
    assert.equal(response.setCookies.length, 0);
  }
  assert.equal(wrongPassword.response.body.error.code, "INVALID_CREDENTIALS");
});

test("a setup link works once, not after it expires, and only once when used twice at the same moment", async () => {
  const token = await createTeacher(main, nextEmail());
  assert.equal((await setup(main, token)).response.status, 200);
  const reused = await setup(main, token);
  assert.equal(reused.response.status, 400);
  assert.equal(reused.response.body.error.code, "INVALID_SETUP_TOKEN");

  const expiredToken = await createTeacher(main, nextEmail());
  withDb(main, (db) => db.prepare("UPDATE setup_tokens SET expires_at = ? WHERE token_hash = ?")
    .run("2000-01-01T00:00:00.000Z", hashToken(expiredToken)));
  const expired = await setup(main, expiredToken);
  assert.equal(expired.response.status, 400);
  assert.deepEqual(expired.response.body, reused.response.body, "expired and used links look the same");

  const unknown = await setup(main, "A".repeat(43));
  assert.deepEqual(unknown.response.body, reused.response.body);

  // 同じリンクを同時に 2 回使う。ハッシュの計算中にもう 1 回来ても、通るのは 1 回だけ。
  for (let round = 0; round < 2; round += 1) {
    const email = nextEmail("race");
    const raceToken = await createTeacher(main, email);
    const passwords = [`${PASSWORD}-a${round}`, `${PASSWORD}-b${round}`];
    passwords.forEach((item) => secrets.add(item));
    const results = await Promise.all(passwords.map((password) => setup(main, raceToken, password)));
    const statuses = results.map(({ response }) => response.status).sort();
    assert.deepEqual(statuses, [200, 400], `round ${round}`);
    const winner = passwords[results.findIndex(({ response }) => response.status === 200)];
    const loser = passwords.find((item) => item !== winner);
    assert.equal((await login(main, email, winner)).response.status, 200);
    assert.equal((await login(main, email, loser)).response.status, 401);
  }
});

test("checking a setup link tells the teacher's email without using the link, and bad links get the same 400 (WP-6)", async () => {
  // 確かめの失敗は設定用リンクの回数制限（IP ごと 10 回）で数えるので、ほかのテストと分けたサーバーで流す。
  const server = await startServer("setupCheck");
  const email = nextEmail("check");
  const token = await createTeacher(server, email);
  const check = (value) => createHttpSession(server.base).post("/api/v1/auth/setup/check", { token: value });

  // 何度確かめても使い切らない。セッションもクッキーも作らない。
  for (let i = 0; i < 3; i += 1) {
    const checked = await check(token);
    assert.equal(checked.status, 200, checked.text);
    assert.deepEqual(checked.body, { email, name: "テスト先生", purpose: "initial" });
    assert.equal(checked.setCookies.length, 0);
  }
  assert.equal((await setup(server, token)).response.status, 200);

  // 使い終わった・期限切れ・形の違う・知らない・無効にした先生のリンクは、どれも同じ 400。
  const used = await check(token);
  assert.equal(used.status, 400);
  assert.equal(used.body.error.code, "INVALID_SETUP_TOKEN");
  const expiredToken = await createTeacher(server, nextEmail("check"));
  withDb(server, (db) => db.prepare("UPDATE setup_tokens SET expires_at = ? WHERE token_hash = ?")
    .run("2000-01-01T00:00:00.000Z", hashToken(expiredToken)));
  const disabledEmail = nextEmail("check");
  const disabledToken = await createTeacher(server, disabledEmail);
  await admin(server, ["disable-teacher", "--email", disabledEmail]);
  for (const bad of [expiredToken, "A".repeat(43), "short", disabledToken]) {
    const refused = await check(bad);
    assert.equal(refused.status, 400, bad);
    assert.deepEqual(refused.body, used.body);
  }
  const empty = await check("");
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, "INVALID_REQUEST");

  // 新しいリンクを出したら、古いリンクの確かめも 400。
  const resetEmail = nextEmail("check");
  const first = await createTeacher(server, resetEmail);
  const second = setupTokenFrom(await admin(server, ["setup-link", "--email", resetEmail]));
  secrets.add(second);
  assert.equal((await check(first)).status, 400);
  assert.equal((await check(second)).body.purpose, "initial");

  // 別のサイトからは確かめられない（ほかの書き込みと同じ Origin の検査）。
  const crossSite = await createHttpSession(server.base, { origin: "https://evil.example" }).post("/api/v1/auth/setup/check", { token: second });
  assert.equal(crossSite.status, 403);
});

test("resetting a password, archiving a student and disabling a teacher end the right sessions", async () => {
  const { session: teacher, email } = await signedInTeacher(main);
  const { session: otherDevice } = await login(main, email, PASSWORD);
  const student = await addStudent(teacher, "リセットさん");
  const studentSession = await joinedStudent(main, student.join_code);

  // 設定用リンクを出し直しただけでは、まだ切らない。
  const resetToken = setupTokenFrom(await admin(main, ["setup-link", "--email", email]));
  secrets.add(resetToken);
  assert.equal((await teacher.get("/api/v1/me")).status, 200);

  const newPassword = `${PASSWORD}-renewed`;
  secrets.add(newPassword);
  const reset = await setup(main, resetToken, newPassword);
  assert.equal(reset.response.status, 200);
  assert.equal((await teacher.get("/api/v1/me")).status, 401, "the old session ends after the reset");
  assert.equal((await otherDevice.get("/api/v1/me")).status, 401, "every session of that teacher ends");
  assert.equal((await reset.session.get("/api/v1/me")).status, 200);
  assert.equal((await login(main, email, PASSWORD)).response.status, 401);
  assert.equal((await login(main, email, newPassword)).response.status, 200);
  assert.equal((await studentSession.get("/api/v1/me")).status, 200, "the reset does not touch students");

  // アーカイブ: その生徒のセッションが切れ、コードでも入れない。応答は無いコードと同じ。記録は残る。
  const practice = await studentSession.post("/api/v1/training-results", { accuracy: 0.5, total_questions: 2, correct_count: 1 });
  assert.equal(practice.status, 201);
  const archived = await reset.session.patch(`/api/v1/students/${student.student_id}`, { archived: true });
  assert.equal(archived.status, 200);
  assert.ok(archived.body.student.archived_at);
  assert.equal((await studentSession.get("/api/v1/me")).status, 401);
  const archivedJoin = await join(main, student.join_code);
  const unknownJoin = await join(main, "ABCDEFGHJK");
  assert.equal(archivedJoin.response.status, 401);
  assert.deepEqual(archivedJoin.response.body, unknownJoin.response.body, "an archived code looks like an unknown one");
  const kept = await reset.session.get(`/api/v1/training-results?student_id=${student.student_id}`);
  assert.equal(kept.body.results.length, 1, "the records of an archived student are kept");
  const listed = await reset.session.get("/api/v1/students");
  assert.ok(listed.body.students.find((item) => item.student_id === student.student_id).archived_at);

  const restored = await reset.session.patch(`/api/v1/students/${student.student_id}`, { archived: false });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.student.archived_at, null);
  // アーカイブで切ったセッションは、アーカイブを戻しても生き返らない（アーカイブの時点で消している）。
  assert.equal((await studentSession.get("/api/v1/me")).status, 401, "unarchiving does not revive the old session");
  const rejoined = await joinedStudent(main, student.join_code);

  // 先生を無効にする: その先生は入れない（応答は誤ったパスワードと同じ）。生徒の練習は止めない。
  await admin(main, ["disable-teacher", "--email", email]);
  assert.equal((await reset.session.get("/api/v1/me")).status, 401);
  const disabledLogin = await login(main, email, newPassword);
  const wrongLogin = await login(main, nextEmail("nobody"), newPassword);
  assert.equal(disabledLogin.response.status, 401);
  assert.deepEqual(disabledLogin.response.body, wrongLogin.response.body);
  assert.equal((await rejoined.get("/api/v1/me")).status, 200, "students of a disabled teacher keep practising");
  const afterDisable = await rejoined.post("/api/v1/training-results", { accuracy: 1, total_questions: 1, correct_count: 1 });
  assert.equal(afterDisable.status, 201);
  // 無効にした先生には設定用リンクを出さない。
  const refused = await runAdmin(["setup-link", "--email", email], adminEnv(main));
  assert.equal(refused.code, 1);
});

test("logging out ends the session, and an expired session is refused", async () => {
  const { session, email } = await signedInTeacher(main);
  const cookie = session.cookie();
  const logout = await session.post("/api/v1/auth/logout");
  assert.equal(logout.status, 200);
  assert.equal(cookieAttributes(logout)["max-age"], "0", "the cookie is cleared");
  const replay = createHttpSession(main.base);
  replay.setCookie("onkan_sid", cookie);
  assert.equal((await replay.get("/api/v1/me")).status, 401, "the same cookie is refused after logout");
  assert.equal((await createHttpSession(main.base).post("/api/v1/auth/logout")).status, 200, "logout without a session is fine");

  const again = await login(main, email, PASSWORD);
  assert.equal(again.response.status, 200);
  withDb(main, (db) => db.prepare("UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
    .run("2000-01-01T00:00:00.000Z", hashToken(again.session.cookie())));
  assert.equal((await again.session.get("/api/v1/me")).status, 401);
});

// 期限は「最後の利用から」。使われたセッションは 60 分ごとに期限を延ばし、クッキーの Max-Age も
// 出し直す（出し直さないと、サーバーでは有効なのにブラウザが最初の Max-Age で捨てる）。
test("a session in use is extended, and the cookie is sent again with the new lifetime", async () => {
  const { email } = await signedInTeacher(main);
  const { session } = await login(main, email, PASSWORD);
  const tokenHash = hashToken(session.cookie());
  const readSession = () => withDb(main, (db) => db.prepare("SELECT last_seen_at, expires_at FROM sessions WHERE token_hash = ?").get(tokenHash));

  // 使ったばかりなら書き直さない（ページを開くたびに書き込まない）。
  const fresh = await session.get("/api/v1/me");
  assert.equal(fresh.status, 200);
  assert.equal(fresh.setCookies.length, 0, "a session used a moment ago is not rewritten");

  // 最後に使ったのが 2 時間前で、期限まであと 1 日。
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const tomorrow = new Date(Date.now() + DAY_SECONDS * 1000).toISOString();
  withDb(main, (db) => db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?").run(twoHoursAgo, tomorrow, tokenHash));
  const before = Date.now();
  const used = await session.get("/api/v1/me");
  assert.equal(used.status, 200);
  assert.equal(used.setCookies.length, 1, "the cookie is sent again");
  const attrs = cookieAttributes(used);
  assert.equal(Number(attrs["max-age"]), 30 * DAY_SECONDS);
  assert.equal(attrs.httponly, true);
  assert.equal(attrs.samesite, "Lax");
  const row = readSession();
  assert.ok(Date.parse(row.last_seen_at) >= before - 1000, "last_seen_at moves to now");
  assert.ok(Date.parse(row.expires_at) >= before + 29 * DAY_SECONDS * 1000, "the session now lasts another 30 days");
  assert.equal(session.cookie().length, 43, "the same value is kept (only the lifetime changes)");
  assert.equal(hashToken(session.cookie()), tokenHash);
});

test("the session cookie is HttpOnly and SameSite=Lax, and not Secure on development HTTP", async () => {
  const { email } = await signedInTeacher(main);
  const teacherLogin = await login(main, email, PASSWORD);
  const attrs = cookieAttributes(teacherLogin.response);
  assert.equal(attrs.httponly, true);
  assert.equal(attrs.samesite, "Lax");
  assert.equal(attrs.path, "/");
  assert.equal(attrs.secure, undefined);
  // development の HTTP では __Host- を付けられない（Secure が要る）ので、名前は onkan_sid のまま。
  assert.equal(attrs.name, "onkan_sid");
  assert.equal(Number(attrs["max-age"]), 30 * DAY_SECONDS, "teachers stay signed in for 30 days");

  const student = await addStudent(teacherLogin.session, "クッキーさん");
  const studentJoin = await join(main, student.join_code);
  assert.equal(Number(cookieAttributes(studentJoin.response)["max-age"]), 180 * DAY_SECONDS, "students stay signed in for 180 days");
});

test("a student who joined with a code sees and writes only their own records", async () => {
  const { session: teacherA } = await signedInTeacher(main);
  const { session: teacherB } = await signedInTeacher(main);
  const s1 = await addStudent(teacherA, "一郎");
  const s2 = await addStudent(teacherA, "二郎");
  const s3 = await addStudent(teacherB, "三郎");
  assert.match(s1.join_code, JOIN_CODE_PATTERN);
  assert.equal(s1.email, undefined, "students have no email");
  assert.equal(new Set([s1.join_code, s2.join_code, s3.join_code]).size, 3);

  const a1 = await teacherA.post("/api/v1/assignments", { student_id: s1.student_id, title: "一郎の宿題" });
  const a2 = await teacherA.post("/api/v1/assignments", { student_id: s2.student_id, title: "二郎の宿題" });
  assert.equal(a1.status, 201);
  assert.equal(a2.status, 201);

  // 手で打ったコード（小文字、区切り、全角）でも入れる。
  const typed = s1.join_code.toLowerCase().replace(/^(.{5})/, "$1 - ");
  assert.equal((await join(main, typed)).response.status, 200);
  const fullWidth = [...s1.join_code].map((ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0)).join("");
  assert.equal((await join(main, fullWidth)).response.status, 200);

  const student = await joinedStudent(main, s1.join_code);
  const me = await student.get("/api/v1/me");
  assert.equal(me.body.account.account_id, s1.student_id);
  assert.equal(me.body.account.role, "student");
  assert.equal(me.body.account.join_code, undefined);

  const assignments = await student.get("/api/v1/assignments");
  assert.deepEqual(assignments.body.assignments.map((item) => item.assignment_id), [a1.body.assignment.assignment_id]);

  // 練習結果の本文に他人の ID を書くと、練習した生徒とセッションの生徒が違うので 409 で断る（保存しない。
  // WP-4b の F2）。自分の ID なら、書いても書かなくても自分の結果。URL の student_id は読まない。
  const mismatch = await student.post("/api/v1/training-results", { student_id: s2.student_id, accuracy: 0.75, total_questions: 4, correct_count: 3 });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.error.code, "ACCOUNT_MISMATCH");
  assert.equal(mismatch.body.result, undefined);
  const posted = await student.post("/api/v1/training-results", { student_id: s1.student_id, accuracy: 0.75, total_questions: 4, correct_count: 3 });
  assert.equal(posted.status, 201);
  assert.equal(posted.body.result.student_id, s1.student_id);
  const othersAssignment = await student.post("/api/v1/training-results", { assignment_id: a2.body.assignment.assignment_id, accuracy: 1 });
  assert.equal(othersAssignment.status, 403);
  // 別の生徒を指定した読み出しは、本人の分を返さずに 409（WP-4b の F4。以前は指定を読まずに本人の分を返した）。
  const results = await student.get(`/api/v1/training-results?student_id=${s2.student_id}`);
  assert.equal(results.status, 409);
  assert.equal(results.body.results, undefined);
  const progress = await student.get(`/api/v1/progress?student_id=${s3.student_id}`);
  assert.equal(progress.status, 409);
  assert.equal(progress.body.student_id, undefined);
  assert.deepEqual((await student.get("/api/v1/training-results")).body.results.map((item) => item.student_id), [s1.student_id]);
  assert.equal((await student.get("/api/v1/progress")).body.student_id, s1.student_id);
  assert.equal((await teacherA.get(`/api/v1/training-results?student_id=${s2.student_id}`)).body.results.length, 0);

  // 先生の操作は生徒にはできない。
  assert.equal((await student.get("/api/v1/students")).status, 403);
  assert.equal((await student.post("/api/v1/students", { name: "勝手に" })).status, 403);
  assert.equal((await student.post("/api/v1/assignments", { student_id: s1.student_id, title: "x" })).status, 403);
  assert.equal((await student.patch(`/api/v1/students/${s1.student_id}`, { name: "x" })).status, 403);
  assert.equal((await student.post(`/api/v1/students/${s1.student_id}/join-code`)).status, 403);

  // 別の先生は、この先生の生徒に触れない。
  assert.equal((await teacherB.get(`/api/v1/progress?student_id=${s1.student_id}`)).status, 403);
  assert.deepEqual((await teacherB.get(`/api/v1/training-results?student_id=${s1.student_id}`)).body.results, []);
  assert.equal((await teacherB.post("/api/v1/assignments", { student_id: s1.student_id, title: "x" })).status, 403);
  assert.equal((await teacherB.post("/api/v1/training-results", { student_id: s1.student_id, accuracy: 1 })).status, 403);
  assert.equal((await teacherB.patch(`/api/v1/students/${s1.student_id}`, { archived: true })).status, 403);
  assert.equal((await teacherB.post(`/api/v1/students/${s1.student_id}/join-code`)).status, 403);
  assert.deepEqual((await teacherB.get("/api/v1/students")).body.students.map((item) => item.student_id), [s3.student_id]);
  assert.deepEqual((await teacherB.get("/api/v1/assignments")).body.assignments, []);
  assert.equal((await student.get("/api/v1/me")).status, 200, "the student was not archived by the other teacher");
});

test("regenerating a join code ends the old code and the sessions that used it", async () => {
  const { session: teacher } = await signedInTeacher(main);
  const student = await addStudent(teacher, "作り直しさん");
  const oldSession = await joinedStudent(main, student.join_code);
  const renewed = await teacher.post(`/api/v1/students/${student.student_id}/join-code`);
  assert.equal(renewed.status, 200);
  const newCode = renewed.body.student.join_code;
  secrets.add(newCode);
  assert.notEqual(newCode, student.join_code);
  assert.match(newCode, JOIN_CODE_PATTERN);
  assert.equal((await oldSession.get("/api/v1/me")).status, 401);
  assert.equal((await join(main, student.join_code)).response.status, 401);
  assert.equal((await join(main, newCode)).response.status, 200);
});

test("X-Account-Id is ignored", async () => {
  for (const accountId of ["teacher_demo", "student_demo"]) {
    const session = createHttpSession(main.base);
    const me = await session.get("/api/v1/me", { headers: { "X-Account-Id": accountId } });
    assert.equal(me.status, 401, `${accountId} without a cookie`);
    assert.equal((await session.get("/api/v1/students", { headers: { "X-Account-Id": accountId } })).status, 401);
    const posted = await session.post("/api/v1/students", { name: "x" }, { headers: { "X-Account-Id": accountId } });
    assert.equal(posted.status, 401);
  }
  const { session: teacher, account } = await signedInTeacher(main);
  const student = await addStudent(teacher, "なりすましさん");
  const studentSession = await joinedStudent(main, student.join_code);
  const me = await studentSession.get("/api/v1/me", { headers: { "X-Account-Id": account.account_id } });
  assert.equal(me.body.account.account_id, student.student_id, "the cookie decides who you are");
  assert.equal((await studentSession.get("/api/v1/students", { headers: { "X-Account-Id": account.account_id } })).status, 403);
});

test("a tab that names someone other than the cookie's account is turned down with 409 before anything changes (F5)", async () => {
  // 同じブラウザで先生 A のタブを開いたまま、別のタブで先生 B が入った: A のタブのクッキーは B のものになり、
  // A のタブは自分を A だと書いて送る。以前は B のクラスの一覧・追加・宿題・名簿から外す・あいことばの作り直しが通った。
  const HEADER = "X-Onkan-Account";
  const { session: teacherA, account: a } = await signedInTeacher(main, { plan: "beta" });
  const { session: teacherB, account: b } = await signedInTeacher(main, { plan: "beta" });
  const bStudent = await addStudent(teacherB, "先生Bの生徒");
  const studentSession = await joinedStudent(main, bStudent.join_code);
  const asA = { headers: { [HEADER]: a.account_id } };
  const classOfB = async () => ({
    students: (await teacherB.get("/api/v1/students")).body.students,
    assignments: (await teacherB.get("/api/v1/assignments")).body.assignments
  });
  const before = await classOfB();
  const id = encodeURIComponent(bStudent.student_id);
  const tries = [
    ["get", "/api/v1/students"],
    ["get", "/api/v1/assignments"],
    ["get", `/api/v1/progress?student_id=${id}`],
    ["get", `/api/v1/training-results?student_id=${id}`],
    ["get", `/api/v1/students/${id}/notebook`],
    ["post", "/api/v1/students", { name: "Aのタブから足した生徒" }],
    ["post", "/api/v1/assignments", { student_id: bStudent.student_id, title: "Aのタブの宿題", mode: "single" }],
    ["patch", `/api/v1/students/${id}`, { archived: true }],
    ["post", `/api/v1/students/${id}/join-code`, {}]
  ];
  for (const [method, route, body] of tries) {
    const response = method === "get" ? await teacherB.get(route, asA) : await teacherB[method](route, body, asA);
    assert.equal(response.status, 409, `${method} ${route}`);
    assert.equal(response.body.error.code, "ACCOUNT_MISMATCH", `${method} ${route}`);
    assert.deepEqual(Object.keys(response.body), ["error"], `${method} ${route}: nothing else comes back`);
  }
  assert.deepEqual(await classOfB(), before, "B's class did not change");
  assert.equal((await studentSession.get("/api/v1/me")).status, 200, "B's student is still signed in (the join code was not made again)");

  // 生徒のタブ: 別の生徒を名乗る書き込みも同じ。
  const asOther = { headers: { [HEADER]: "stu_someone_else" } };
  const posted = await studentSession.post("/api/v1/training-results", {
    client_result_id: "f5-header-0001", kind: "step", step_id: "doremi", mode: "single_notes",
    total_questions: 10, correct_count: 10, accuracy: 1, average_reaction_ms: 900, missed_notes: [], weak_notes: []
  }, asOther);
  assert.equal(posted.status, 409);
  assert.equal((await studentSession.get("/api/v1/notebook", asOther)).status, 409);
  assert.deepEqual((await studentSession.get("/api/v1/training-results")).body.results, [], "nothing was saved");

  // /me は、名乗りが違っても、いまクッキーで入っている人を答える（タブが入れ替わりに従うため）。
  const me = await teacherB.get("/api/v1/me", asA);
  assert.equal(me.status, 200);
  assert.equal(me.body.account.account_id, b.account_id);
  // 名乗りが無い・空・本人なら今までどおり（古いタブや、ほかの道具）。名乗りは認証ではない: クッキーが無ければ 401。
  assert.equal((await teacherB.get("/api/v1/students")).status, 200);
  assert.equal((await teacherB.get("/api/v1/students", { headers: { [HEADER]: "" } })).status, 200);
  assert.equal((await teacherB.get("/api/v1/students", { headers: { [HEADER]: b.account_id } })).status, 200);
  assert.equal((await teacherA.get("/api/v1/students", asA)).status, 200);
  const nobody = createHttpSession(main.base);
  assert.equal((await nobody.get("/api/v1/students", { headers: { [HEADER]: b.account_id } })).status, 401);
});

test("state-changing requests from another site are refused before anything changes", async () => {
  const { session: teacher } = await signedInTeacher(main);
  const student = await addStudent(teacher, "オリジンさん");
  const before = (await teacher.get("/api/v1/students")).body.students.length;
  const port = PORTS.main;
  const badOrigins = [
    null, // Origin も Sec-Fetch-Site も無い
    "null",
    `http://localhost:${port}.evil.test`,
    "http://evil.test",
    `http://127.0.0.1:${port}`, // Host ヘッダー（localhost）と違う
    `http://localhost:${port + 1}`,
    `http://localhost:${port}/`
  ];
  const requests = [
    ["POST", "/api/v1/auth/demo-login", { role: "teacher" }],
    ["POST", "/api/v1/auth/login", { email: "x@example.test", password: PASSWORD }],
    ["POST", "/api/v1/auth/setup", { token: "A".repeat(43), password: PASSWORD }],
    ["POST", "/api/v1/auth/join", { code: student.join_code }],
    ["POST", "/api/v1/auth/logout"],
    ["POST", "/api/v1/students", { name: "他サイトから" }],
    ["PATCH", `/api/v1/students/${student.student_id}`, { archived: true }],
    ["POST", `/api/v1/students/${student.student_id}/join-code`],
    ["POST", "/api/v1/assignments", { student_id: student.student_id, title: "他サイトから" }],
    ["POST", "/api/v1/training-results", { student_id: student.student_id, accuracy: 1 }],
    ["POST", "/api/v1/client-errors", { type: "window_error", message: "x" }],
    ["POST", "/api/v1/sessions", { song_id: "song_001", chart_id: "chart_001_v1" }]
  ];
  for (const origin of badOrigins) {
    for (const [method, route, body] of requests) {
      const response = await teacher.request(method, route, { body, origin });
      assert.equal(response.status, 403, `${method} ${route} with Origin ${origin}`);
      assert.equal(response.body.error.code, "FORBIDDEN_ORIGIN");
    }
  }
  // ブラウザが Origin を付けずに Sec-Fetch-Site だけを付けた場合。
  const crossSite = await teacher.post("/api/v1/students", { name: "x" }, { origin: null, headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(crossSite.status, 403);
  const sameSiteOnly = await teacher.post("/api/v1/students", { name: "x" }, { origin: null, headers: { "Sec-Fetch-Site": "same-site" } });
  assert.equal(sameSiteOnly.status, 403, "same-site is not same-origin");

  // 何も変わっていない。
  assert.equal((await teacher.get("/api/v1/me")).status, 200, "the cross-site logout did nothing");
  const after = (await teacher.get("/api/v1/students")).body.students;
  assert.equal(after.length, before);
  const current = after.find((item) => item.student_id === student.student_id);
  assert.equal(current.join_code, student.join_code);
  assert.equal(current.archived_at, null);

  // 同じオリジンの Sec-Fetch-Site は、Origin が無くても受ける。読むだけの GET は Origin を見ない。
  const sameOrigin = await teacher.post("/api/v1/assignments", { student_id: student.student_id, title: "同じオリジン" }, {
    origin: null,
    headers: { "Sec-Fetch-Site": "same-origin" }
  });
  assert.equal(sameOrigin.status, 201);
  assert.equal((await teacher.get("/api/v1/me", { origin: null })).status, 200);

  // 本文は JSON だけ。フォームや text/plain で送れる形（他サイトのフォームから届く形）は断る。
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
    const response = await teacher.request("POST", "/api/v1/students", { rawBody: JSON.stringify({ name: "x" }), headers: { "Content-Type": type } });
    assert.equal(response.status, 415, type);
  }
  const charset = await teacher.request("POST", "/api/v1/assignments", {
    rawBody: JSON.stringify({ student_id: student.student_id, title: "charset 付き" }),
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
  assert.equal(charset.status, 201);
});

test("broken request bodies are 400, not 500", async () => {
  const { session: teacher } = await signedInTeacher(main);
  for (const rawBody of ["{", "null", "[]", "\"text\"", "42"]) {
    const response = await teacher.request("POST", "/api/v1/auth/login", { rawBody, headers: { "Content-Type": "application/json" } });
    assert.equal(response.status, 400, rawBody);
  }
  const notStrings = [
    ["/api/v1/auth/login", { email: ["x"], password: PASSWORD }],
    ["/api/v1/auth/login", { email: "x@example.test", password: 12345678901 }],
    ["/api/v1/auth/setup", { token: 1, password: PASSWORD }],
    ["/api/v1/auth/setup", { token: "A".repeat(43), password: ["x"] }]
  ];
  for (const [route, body] of notStrings) {
    assert.equal((await teacher.post(route, body)).status, 400, `${route} ${JSON.stringify(body)}`);
  }
  const joinNotString = await teacher.post("/api/v1/auth/join", { code: { $ne: null } });
  assert.equal(joinNotString.status, 401);
  const student = await addStudent(teacher, "型さん");
  for (const body of [{}, { name: "" }, { name: 1 }, { level: null }, { archived: "yes" }]) {
    assert.equal((await teacher.patch(`/api/v1/students/${student.student_id}`, body)).status, 400, JSON.stringify(body));
  }
});

test("a free teacher cannot add a fourth student until one is archived, and existing students keep practising", async () => {
  const { session: teacher, email } = await signedInTeacher(main);
  const students = [];
  for (let i = 0; i < 3; i += 1) students.push(await addStudent(teacher, `上限${i}`));
  const practising = await joinedStudent(main, students[0].join_code);

  const fourth = await teacher.post("/api/v1/students", { name: "四人目" });
  assert.equal(fourth.status, 403);
  assert.equal(fourth.body.error.code, "STUDENT_LIMIT_REACHED");
  assert.deepEqual(fourth.body.error.details, { plan: "free", limit: 3 });
  assert.equal((await practising.post("/api/v1/training-results", { accuracy: 0.9, total_questions: 10, correct_count: 9 })).status, 201);

  assert.equal((await teacher.patch(`/api/v1/students/${students[2].student_id}`, { archived: true })).status, 200);
  const added = await addStudent(teacher, "四人目");
  // 戻すと上限を超えるので断る。
  const restore = await teacher.patch(`/api/v1/students/${students[2].student_id}`, { archived: false });
  assert.equal(restore.status, 403);
  assert.equal(restore.body.error.code, "STUDENT_LIMIT_REACHED");
  assert.equal((await teacher.patch(`/api/v1/students/${students[2].student_id}`, { name: "名前だけ変える" })).status, 200, "renaming an archived student is fine");

  // プランを上げると戻せる。
  await admin(main, ["set-plan", "--email", email, "--plan", "beta"]);
  const me = await teacher.get("/api/v1/me");
  assert.equal(me.body.account.plan, "beta");
  assert.equal(me.body.account.student_limit, 30);
  assert.equal((await teacher.patch(`/api/v1/students/${students[2].student_id}`, { archived: false })).status, 200);
  assert.ok(added.join_code);

  // 同時に追加しても上限を超えない。
  const { session: racer } = await signedInTeacher(main);
  const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => racer.post("/api/v1/students", { name: `同時${i}` })));
  const statuses = responses.map((item) => item.status).sort();
  assert.deepEqual(statuses, [201, 201, 201, 403, 403, 403, 403, 403]);
  assert.equal((await racer.get("/api/v1/students")).body.students.length, 3);
});

test("the database holds neither passwords nor session values in plain text", async () => {
  const password = `平文チェック-${PASSWORD}`;
  const email = nextEmail("plain");
  const token = await createTeacher(main, email);
  const { session } = await setup(main, token, password);
  const loggedIn = await login(main, email, password);
  const student = await addStudent(session, "平文さん");
  const studentSession = await joinedStudent(main, student.join_code);
  const values = [password, token, session.cookie(), loggedIn.session.cookie(), studentSession.cookie()];

  const stored = withDb(main, (db) => ({
    hash: db.prepare("SELECT password_hash FROM teachers WHERE email = ?").get(email).password_hash,
    sessions: db.prepare("SELECT token_hash FROM sessions").all().map((row) => row.token_hash),
    tokens: db.prepare("SELECT token_hash FROM setup_tokens").all().map((row) => row.token_hash)
  }));
  assert.match(stored.hash, /^scrypt\$32768\$8\$1\$/);
  assert.ok(stored.sessions.includes(hashToken(studentSession.cookie())), "the session is stored by its SHA-256");
  assert.ok(stored.tokens.includes(hashToken(token)), "the setup link is stored by its SHA-256");

  const files = [main.env.ONKAN_DB_PATH, `${main.env.ONKAN_DB_PATH}-wal`].filter((file) => fs.existsSync(file));
  for (const file of files) {
    const bytes = fs.readFileSync(file);
    for (const value of values) {
      assert.equal(bytes.indexOf(Buffer.from(value, "utf8")), -1, `${path.basename(file)} must not contain a secret in plain text`);
    }
  }
});

test("join and setup links do not end up in client_errors", async () => {
  const { session: teacher } = await signedInTeacher(main);
  const student = await addStudent(teacher, "報告さん");
  const response = await teacher.post("/api/v1/client-errors", {
    type: "window_error",
    message: `boom at https://onkan.example/#j=${student.join_code}`,
    href: `https://onkan.example/#setup=${"B".repeat(43)}`
  });
  assert.equal(response.status, 202);
  const payloads = withDb(main, (db) => db.prepare("SELECT payload FROM client_errors").all().map((row) => row.payload));
  const last = payloads[payloads.length - 1];
  assert.ok(!last.includes(student.join_code));
  assert.ok(!last.includes("B".repeat(43)));
  assert.match(last, /#j=\[redacted\]/);
  assert.match(last, /#setup=\[redacted\]/);
});

test("a WP-2 database opened by this server gives existing students join codes and keeps their records", async () => {
  // マイグレーション 1 番だけが適用済み（WP-2 の形）で、生徒と記録のある DB を作る。
  const dbFile = path.join(tmpDir, "wp2.sqlite");
  const raw = new DatabaseSync(dbFile);
  raw.exec("PRAGMA journal_mode = WAL");
  raw.exec(MIGRATIONS[0].sql);
  raw.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  raw.prepare("INSERT INTO schema_migrations VALUES (1, 'initial', ?)").run(new Date().toISOString());
  raw.prepare("INSERT INTO teachers (id, email, name, created_at) VALUES ('teacher_demo', 'teacher@example.com', 'デモ先生', '2026-12-01T00:00:00.000Z')").run();
  for (const [id, name] of [["student_demo", "デモ生徒"], ["stu_old", "古い生徒"]]) {
    raw.prepare("INSERT INTO students (id, teacher_id, name, email, level, created_at) VALUES (?, 'teacher_demo', ?, 'parent@example.com', '初級', '2026-12-01T00:00:00.000Z')").run(id, name);
  }
  raw.prepare(`INSERT INTO training_results (id, student_id, assignment_id, mode, total_questions, correct_count, accuracy, average_reaction_ms, weak_notes, missed_notes, created_at)
    VALUES ('trn_old', 'stu_old', NULL, 'single_notes', 12, 9, 0.75, 1500, '[]', '["F4"]', '2026-12-02T00:00:00.000Z')`).run();
  raw.close();

  const server = await startServer("migrated", {}, { dbFile });
  const teacher = createHttpSession(server.base);
  assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);
  const { students } = (await teacher.get("/api/v1/students")).body;
  assert.deepEqual(students.map((item) => item.student_id), ["student_demo", "stu_old"]);
  for (const item of students) {
    assert.match(item.join_code, JOIN_CODE_PATTERN);
    assert.equal(item.email, undefined);
    secrets.add(item.join_code);
  }
  const old = students.find((item) => item.student_id === "stu_old");
  const studentSession = await joinedStudent(server, old.join_code);
  const { results } = (await studentSession.get("/api/v1/training-results")).body;
  assert.deepEqual(results.map((item) => item.training_result_id), ["trn_old"]);
  const columns = withDb(server, (db) => db.prepare("PRAGMA table_info(students)").all().map((row) => row.name));
  assert.ok(!columns.includes("email"), "the student email column is dropped");
  await server.stop();
});

test("in production the demo login is 404, cookies are Secure, the origin must match exactly and 500 hides the message", async () => {
  // development で作った DB（デモの先生と生徒の行がある）を production で開いた場合を作る。経路が開いていても、
  // デモの行が無ければ同じ 404 になって見分けが付かない（WP-3a の確認の F1。以前は空の DB で確かめていて、
  // 機能フラグの判定を外しても通った）。
  const dbFile = path.join(tmpDir, "production.sqlite");
  const seeded = openDatabase(dbFile);
  assert.equal(seeded.seedDemoIfEmpty(), true);
  seeded.close();
  const production = await startServer("production", { ONKAN_ENV: "production" }, { dbFile });
  const anonymous = createHttpSession(production.base);

  // 本物の先生を先に作ってから、デモログインを試す。
  const email = nextEmail("prod");
  const token = await createTeacher(production, email);
  const { session, response } = await setup(production, token);
  assert.equal(response.status, 200);
  for (const role of ["teacher", "student"]) {
    const demo = await anonymous.post("/api/v1/auth/demo-login", { role });
    assert.equal(demo.status, 404, role);
    assert.equal(demo.body.error.code, "NOT_FOUND");
    assert.deepEqual(demo.setCookies, [], "no session cookie");
  }
  assert.equal((await anonymous.get("/api/v1/me")).status, 401);
  const attrs = cookieAttributes(response);
  assert.equal(attrs.secure, true);
  assert.equal(attrs.httponly, true);
  assert.equal(attrs.samesite, "Lax");
  // WP-5: Secure を付けるときの名前は __Host-onkan_sid。ブラウザはこの名前のクッキーを、Secure・Path=/・Domain 無しで
  // しか受け取らないので、同じサイトの別のサブドメインや HTTP のページから同じ名前のクッキーを仕込めない。
  assert.equal(attrs.name, "__Host-onkan_sid");
  assert.equal(attrs.path, "/");
  assert.equal(attrs.domain, undefined);
  assert.equal((await session.get("/api/v1/me")).status, 200);
  const real = session.cookie();
  assert.equal(real.length, 43);
  // HTTPS の環境では、__Host- の無い名前のクッキーは読まない。
  assert.equal((await anonymous.get("/api/v1/me", { headers: { Cookie: `onkan_sid=${real}` } })).status, 401, "the plain name is ignored over HTTPS");
  // 同じ名前のクッキーが 2 つ以上届いたら（古い値が残っていた、ほかのパスに仕込まれていた）、形の合うものを順に試す。
  // 先頭だけを見ると、前に置かれた古い値や偽の値で本人がログアウトさせられる。
  const doubled = `__Host-onkan_sid=broken; __Host-onkan_sid=${"A".repeat(43)}; __Host-onkan_sid=${real}`;
  assert.equal((await anonymous.get("/api/v1/me", { headers: { Cookie: doubled } })).status, 200, "the live one among several is used");
  assert.equal((await anonymous.get("/api/v1/me", { headers: { Cookie: `__Host-onkan_sid=${"A".repeat(43)}` } })).status, 401);
  assert.equal((await anonymous.get("/api/v1/me", { headers: { "X-Account-Id": response.body.account.account_id } })).status, 401);

  for (const origin of [`${production.base}.evil.test`, `${production.base}/`, "null", "http://localhost", `https://localhost:${PORTS.production}`]) {
    assert.equal((await session.post("/api/v1/students", { name: "x" }, { origin })).status, 403, origin);
  }
  assert.equal((await session.post("/api/v1/students", { name: "正しいオリジン" })).status, 201);

  // ログインとログアウトは、届いた同じ名前のクッキーのセッションを全部消す。最初の 1 つだけを消すと、ログアウト
  // したつもりの端末に、生きたセッションの値が残る。
  const signIn = async (headers = {}) => {
    const one = createHttpSession(production.base);
    assert.equal((await one.post("/api/v1/auth/login", { email, password: PASSWORD }, { headers })).status, 200);
    return one.cookie();
  };
  const alive = async (value) => (await anonymous.get("/api/v1/me", { headers: { Cookie: `__Host-onkan_sid=${value}` } })).status === 200;
  const both = (values) => ({ Cookie: values.map((value) => `__Host-onkan_sid=${value}`).join("; ") });
  for (const end of [
    (headers) => signIn(headers),
    (headers) => createHttpSession(production.base).post("/api/v1/auth/logout", {}, { headers })
  ]) {
    const pair = [await signIn(), await signIn()];
    assert.deepEqual(await Promise.all(pair.map(alive)), [true, true]);
    await end(both(pair));
    assert.deepEqual(await Promise.all(pair.map(alive)), [false, false], "every session that came along is gone");
  }
  // 無効にした先生のセッションが先に並んでいても、後ろの生きているセッションで入れる。
  const goneEmail = nextEmail("prod-gone");
  const gone = (await setup(production, await createTeacher(production, goneEmail))).session.cookie();
  withDb(production, (db) => db.prepare("UPDATE teachers SET disabled_at = ? WHERE email = ?").run(new Date().toISOString(), goneEmail));
  const live = await signIn();
  assert.equal(await alive(gone), false);
  const me = await anonymous.get("/api/v1/me", { headers: both([gone, live]) });
  assert.equal(me.status, 200, "the disabled teacher's session in front does not lock the other one out");

  // 例外のメッセージ（表の名前やファイルの場所）を production の応答に出さない。ログには残す。
  withDb(production, (db) => db.exec("DROP TABLE client_errors"));
  const failed = await anonymous.post("/api/v1/client-errors", { type: "window_error", message: "x" });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: { code: "INTERNAL_ERROR", message: "unexpected server error", details: {} } });
  assert.ok(!failed.text.includes("client_errors"));
  assert.match(production.readLog(), /client_errors/, "the server log keeps the reason");

  const devFault = await startServer("devFault");
  withDb(devFault, (db) => db.exec("DROP TABLE client_errors"));
  const devFailed = await createHttpSession(devFault.base).post("/api/v1/client-errors", { type: "window_error", message: "x" });
  assert.equal(devFailed.status, 500);
  assert.match(devFailed.body.error.details.message, /client_errors/, "development keeps the message for debugging");
});

test("staging and production refuse to start without a valid ONKAN_PUBLIC_ORIGIN", async () => {
  const cases = [
    { ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "" },
    { ONKAN_ENV: "staging", ONKAN_PUBLIC_ORIGIN: "" },
    { ONKAN_ENV: "production", ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com/app" },
    { ONKAN_ENV: "development", ONKAN_PUBLIC_ORIGIN: "not a url" }
  ];
  for (const env of cases) {
    const child = spawn(process.execPath, [SERVER_PATH], {
      env: { ...process.env, ONKAN_TRUST_PROXY: "false", PORT: String(PORTS.startup), ONKAN_DB_PATH: path.join(tmpDir, "startup.sqlite"), ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill(); resolve("still running"); }, 5000);
      child.on("close", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    assert.equal(code, 1, JSON.stringify(env));
    assert.match(stderr, /ONKAN_PUBLIC_ORIGIN/);
  }
});

// サーバーを起動して、起動を断って終わるのを待つ。終了コードと標準エラーを返す。
async function startExpectingRefusal(env) {
  const child = spawn(process.execPath, [SERVER_PATH], { env: baseEnv({ PORT: String(PORTS.startup), ...env }), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve("still running"); }, 5000);
    child.on("close", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  return { code, stderr };
}

// ONKAN_ENV は必ず明示させる（WP-3a の確認の F1）。以前は未設定・空を development として扱ったので、本番で
// 付け忘れると、デモログインで本物の先生に入れ、Origin の基準の検査も Secure も 500 の隠しも外れた。
test("without ONKAN_ENV neither the server nor admin.js starts, and nothing is written", async () => {
  const dbFile = path.join(tmpDir, "no-env.sqlite");
  for (const value of [undefined, "", "  "]) {
    const server = await startExpectingRefusal({ ONKAN_ENV: value, ONKAN_DB_PATH: dbFile });
    assert.equal(server.code, 1, `server with ONKAN_ENV=${JSON.stringify(value)}`);
    assert.match(server.stderr, /ONKAN_ENV is not set/);
    const admin = await runAdmin(["list-teachers"], { ONKAN_ENV: value, ONKAN_DB_PATH: dbFile });
    assert.equal(admin.code, 1, `admin.js with ONKAN_ENV=${JSON.stringify(value)}`);
    assert.match(admin.stderr, /ONKAN_ENV is not set/);
    // admin.js は env ファイルを読まないので、npm run dev の案内ではなく自分の呼び方を案内する。
    assert.match(admin.stderr, /node --env-file=config\/development\.env scripts\/admin\.js/);
    assert.doesNotMatch(admin.stderr, /npm run dev/);
    assert.match(server.stderr, /npm run dev/);
  }
  // 大文字小文字の違いと綴りの間違いも断る。Windows と macOS はファイル名の大文字小文字を区別しないので、
  // `Production` でも config/env.production.json が読めてしまい、`=== "production"` の判定だけが外れる。
  for (const value of ["Production", "prodution"]) {
    const server = await startExpectingRefusal({ ONKAN_ENV: value, ONKAN_DB_PATH: dbFile, ONKAN_PUBLIC_ORIGIN: "https://onkan.example.com" });
    assert.equal(server.code, 1, value);
    assert.match(server.stderr, /ONKAN_ENV must be one of development, staging, production/);
    const admin = await runAdmin(["list-teachers"], { ONKAN_ENV: value, ONKAN_DB_PATH: dbFile });
    assert.equal(admin.code, 1, value);
  }
  assert.equal(fs.existsSync(dbFile), false, "nothing opens the database");

  assert.throws(() => requireEnvironment(undefined), /ONKAN_ENV is not set/);
  assert.throws(() => requireEnvironment(""), /ONKAN_ENV is not set/);
  assert.equal(requireEnvironment("development"), "development");
  assert.equal(requireEnvironment(" production "), "production");
});

// デモログインはデモの先生と生徒の本人だけに入る。サーバーを起動する前に運営者の道具で本物の先生を作った DB
// にはデモの行が無いので 404。以前は「最初に作った先生（生徒）」としてパスワード無しで入れた（WP-3a の確認の F1）。
test("in development the demo login never enters a real teacher or student who was created first", async () => {
  const dbFile = path.join(tmpDir, "demo-dev.sqlite");
  const email = nextEmail("first");
  const created = await runAdmin(["create-teacher", "--email", email, "--name", "最初の先生", "--plan", "beta"], {
    ONKAN_ENV: "development",
    ONKAN_DB_PATH: dbFile,
    PORT: String(PORTS.demoDev)
  });
  assert.equal(created.code, 0, created.stderr);
  const token = setupTokenFrom(created.stdout);
  secrets.add(token);
  const server = await startServer("demoDev", {}, { dbFile });
  const { session: teacher, response } = await setup(server, token);
  assert.equal(response.status, 200);
  const student = await addStudent(teacher, "最初の生徒");
  for (const role of ["teacher", "student"]) {
    const anonymous = createHttpSession(server.base);
    const demo = await anonymous.post("/api/v1/auth/demo-login", { role });
    assert.equal(demo.status, 404, role);
    assert.equal(demo.body.error.code, "NOT_FOUND");
    assert.deepEqual(demo.setCookies, [], "no session cookie");
    assert.equal((await anonymous.get("/api/v1/me")).status, 401);
  }
  // 本物の先生と生徒は、いつもどおり自分の入り口から入れる。
  assert.equal((await login(server, email, PASSWORD)).response.status, 200);
  assert.equal((await join(server, student.join_code)).response.status, 200);
  await server.stop();
});

// 不正な Host ヘッダー 1 本でプロセスが落ちない（WP-3a の確認の F2）。以前は URL の基準に Host を使い、
// new URL の例外が try の外で起きてプロセスごと落ちた。回数制限はプロセスのメモリにあるので、落として
// 起動し直させれば制限を外せる。
test("a malformed Host header gets an answer and does not bring the server down", async () => {
  const server = await startServer("host");
  for (const host of ["a b", "[", "a\tb", "%"]) {
    const raw = await sendRawRequest(PORTS.host, `GET /api/v1/health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    assert.match(raw, /^HTTP\/1\.1 \d{3} /, `Host: ${JSON.stringify(host)}`);
    assert.equal(server.child.exitCode, null, `still running after Host: ${JSON.stringify(host)}`);
  }
  // development の Origin の判定は Host をそのまま比べる。比べられない Host でも 403 で断るだけで落ちない。
  const body = JSON.stringify({ type: "window_error", message: "x" });
  const post = await sendRawRequest(PORTS.host, [
    "POST /api/v1/client-errors HTTP/1.1",
    "Host: a b",
    "Origin: http://a b",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body
  ].join("\r\n"));
  assert.match(post, /^HTTP\/1\.1 403 /);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(server.child.exitCode, null);
  assert.equal((await fetch(`${server.base}/api/v1/health`)).status, 200);
  await server.stop();
});

test("admin.js refuses options it does not know, without echoing their values", async () => {
  const secretLike = "not-a-real-password-77";
  const email = nextEmail("unknown-option");
  for (const args of [
    ["create-teacher", "--email", email, "--name", "x", "--password", secretLike],
    ["create-teacher", "--email", email, "--name", "x", `--password=${secretLike}`],
    ["create-teacher", "--email", email, "--email", nextEmail("twice"), "--name", "x"],
    ["create-teacher", "--email", email, "--name", "x", secretLike],
    ["list-teachers", "--origin", "https://onkan.example.com"]
  ]) {
    const result = await runAdmin(args, adminEnv(main));
    assert.equal(result.code, 2, args.join(" "));
    assert.ok(!result.stderr.includes(secretLike) && !result.stdout.includes(secretLike), "the value is not echoed");
  }
  const list = await admin(main, ["list-teachers"]);
  assert.ok(!list.includes(email), "no teacher was created");
});

// 待ち時間の鍵はメールアドレスを小文字に揃えて数える。大文字小文字を変えて回数制限を外せない（確認の M12）。
// パスワードの上限は 1024（UTF-16 の単位）。設定用リンクは 400 INVALID_PASSWORD でリンクを消費せず、
// ログインは 400 INVALID_REQUEST（確認の M45）。
test("the login backoff ignores letter case, and passwords longer than 1024 are refused without using the link", async () => {
  const server = await startServer("casing");
  const email = nextEmail("casing");
  const token = await createTeacher(server, email);
  const tooLong = "a".repeat(1025);
  const refused = await setup(server, token, tooLong);
  assert.equal(refused.response.status, 400);
  assert.equal(refused.response.body.error.code, "INVALID_PASSWORD");
  const longest = "b".repeat(1024);
  const accepted = await setup(server, token, longest);
  assert.equal(accepted.response.status, 200, "the link was not used up by the refused attempt");
  assert.equal((await login(server, email, longest)).response.status, 200);
  const tooLongLogin = await login(server, email, tooLong);
  assert.equal(tooLongLogin.response.status, 400);
  assert.equal(tooLongLogin.response.body.error.code, "INVALID_REQUEST");

  const spellings = [email.toUpperCase(), email, email.replace(/^./, (c) => c.toUpperCase()), email.replace(/@.*/, (domain) => domain.toUpperCase()), ` ${email} `];
  for (const spelling of spellings) {
    assert.equal((await login(server, spelling, "wrong-password-0")).response.status, 401, spelling);
  }
  const locked = await login(server, email.replace(/example/, "EXAMPLE"), longest);
  assert.equal(locked.response.status, 429, "a sixth spelling with the right password still waits");
  await server.stop();
});

test("login, join, setup and error reports are rate limited, and concurrent guesses do not slip through", async () => {
  const server = await startServer("limits");
  const { email } = await signedInTeacher(server);

  // 同時に 12 回失敗させても、通る（照合まで進む）のは 5 回だけ。残りは 429。
  const raceEmail = nextEmail("race-limit");
  const race = await Promise.all(Array.from({ length: 12 }, () => login(server, raceEmail, "wrong-password-0")));
  const counts = { 401: 0, 429: 0 };
  for (const { response } of race) counts[response.status] = (counts[response.status] || 0) + 1;
  assert.deepEqual(counts, { 401: 5, 429: 7 });

  // メールアドレスごと: 5 回続けて失敗すると、正しいパスワードでも待たされる。
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await login(server, email, `wrong-password-${i}`)).response.status, 401);
  }
  const locked = await login(server, email, PASSWORD);
  assert.equal(locked.response.status, 429);
  assert.equal(locked.response.body.error.code, "TOO_MANY_REQUESTS");
  assert.ok(Number(locked.response.headers.get("retry-after")) >= 1);

  // IP ごと: ここまでの失敗 10 回 + 10 回で 20 回。次は別のメールアドレスでも 429。
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await login(server, nextEmail("ip"), "wrong-password")).response.status, 401, `failure ${i + 11}`);
  }
  assert.equal((await login(server, nextEmail("ip"), "wrong-password")).response.status, 429);
  // ONKAN_TRUST_PROXY が無効なので、X-Forwarded-For を偽っても外れない。
  const spoofed = await createHttpSession(server.base).post("/api/v1/auth/login", { email: nextEmail("ip"), password: "x" }, {
    headers: { "X-Forwarded-For": "198.51.100.7" }
  });
  assert.equal(spoofed.status, 429);

  // 参加コード: 失敗 30 回まで。
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await join(server, `WRONG${String(i).padStart(5, "2")}`)).response.status, 401);
  }
  assert.equal((await join(server, "ABCDEFGHJK")).response.status, 429);

  // 設定用リンク: 失敗 10 回まで。
  for (let i = 0; i < 10; i += 1) {
    assert.equal((await setup(server, "C".repeat(43))).response.status, 400);
  }
  assert.equal((await setup(server, "C".repeat(43))).response.status, 429);
  // リンクの確かめ（WP-6）も同じ制限で数える。確かめで総当たりはできない。
  const checked = await createHttpSession(server.base).post("/api/v1/auth/setup/check", { token: "C".repeat(43) });
  assert.equal(checked.status, 429);

  // エラー報告: 10 分に 30 件まで。
  const reporter = createHttpSession(server.base);
  for (let i = 0; i < 30; i += 1) {
    assert.equal((await reporter.post("/api/v1/client-errors", { type: "window_error", message: `e${i}` })).status, 202);
  }
  assert.equal((await reporter.post("/api/v1/client-errors", { type: "window_error", message: "e31" })).status, 429);
});

test("behind a trusted proxy the limit follows the address the proxy saw, and HTTPS makes the cookie Secure", async () => {
  const server = await startServer("proxy", { ONKAN_TRUST_PROXY: "true" });
  const from = (address) => ({ headers: { "X-Forwarded-For": address } });
  for (let i = 0; i < 20; i += 1) {
    const response = await createHttpSession(server.base).post("/api/v1/auth/login", { email: nextEmail("proxy"), password: "x" }, from("203.0.113.1"));
    assert.equal(response.status, 401);
  }
  const blocked = await createHttpSession(server.base).post("/api/v1/auth/login", { email: nextEmail("proxy"), password: "x" }, from("203.0.113.1"));
  assert.equal(blocked.status, 429);
  // 相手が左に書き足した値ではなく、一番右（プロキシが付けた値）で数える。
  const prefixed = await createHttpSession(server.base).post("/api/v1/auth/login", { email: nextEmail("proxy"), password: "x" }, from("198.51.100.9, 203.0.113.1"));
  assert.equal(prefixed.status, 429);
  const otherClient = await createHttpSession(server.base).post("/api/v1/auth/login", { email: nextEmail("proxy"), password: "x" }, from("203.0.113.2"));
  assert.equal(otherClient.status, 401);

  const demo = await createHttpSession(server.base).post("/api/v1/auth/demo-login", { role: "teacher" }, { headers: { "X-Forwarded-Proto": "https" } });
  assert.equal(demo.status, 200);
  assert.equal(cookieAttributes(demo).secure, true);
  assert.equal(cookieAttributes(demo).name, "__Host-onkan_sid", "HTTPS through the proxy uses the __Host- name");
});

test("a wrong password and an unknown email take about the same time", async () => {
  const server = await startServer("timing");
  const teachers = [];
  for (let i = 0; i < 2; i += 1) teachers.push((await signedInTeacher(server)).email);
  const timed = async (email) => {
    const started = process.hrtime.bigint();
    const { response } = await login(server, email, "wrong-password-timing");
    assert.equal(response.status, 401);
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  const known = [];
  const unknown = [];
  // 1 人あたり 4 回までにする（5 回目でメールアドレスごとの待ちが始まる）。
  for (let i = 0; i < 8; i += 1) {
    known.push(await timed(teachers[i % 2]));
    unknown.push(await timed(nextEmail("timing")));
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const ratio = median(unknown) / median(known);
  assert.ok(ratio > 0.5 && ratio < 2, `unknown ${median(unknown).toFixed(1)}ms vs wrong password ${median(known).toFixed(1)}ms`);
});

test("secrets never appear in the server logs", () => {
  for (const server of servers) {
    const log = server.readLog();
    for (const value of secrets) {
      assert.ok(!log.includes(value), `a secret appeared in the log of the server on ${server.base}`);
    }
  }
});
