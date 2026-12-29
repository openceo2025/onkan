#!/usr/bin/env node
// サーバーを実際に起動して、外から確かめる検査（`npm run verify:server`）。
//
// 実装したセッションとは別のセッションが、作業パッケージの確認で流す
// （docs/RELEASE_IMPLEMENTATION_PLAN.md 0.3）。`npm test` の代わりではない。実装した本人が
// 書いたテストは、本人が思いつかなかった壊れ方を捕まえない。WP-2 では完了条件と 305 件の
// テストが通った後に、ここと同じやり方の検査で不具合が見つかった。
//
// 確かめること
//   1. production で配るべきファイルが 200、配ってはならないものと閉じた API が 200 でないこと。
//   2. production の認証（WP-3a）: 公開 URL が無ければ起動しない。運営者の道具で作った先生が設定用リンクで
//      パスワードを決めて入れ、クッキーは HttpOnly・SameSite=Lax・Secure。X-Account-Id では入れず、
//      別のサイトからの書き込みは断り、ログインの失敗はメールアドレスの有無を明かさない。
//      デモログインは、本物の先生がいて、デモの先生と生徒の行もある DB で 404 のまま（WP-3a の確認の F1）。
//      不正な Host ヘッダーを 1 本送っても、サーバーは落ちずに応答を続ける（同じく F2）。
//   ONKAN_ENV が無い・空なら、サーバーも運営者の道具も起動しない（同じく F1。development は明示したときだけ）。
//   3. 生徒の追加・宿題・練習結果を混ぜて同時に送っても、受け付けた全部が保存されること。生徒の上限
//      （計画書 D4）は同時に送っても超えないこと。
//   4. サーバーを強制終了して起動し直しても、その全部とセッションが残っていること。
//
// 作業パッケージが配るファイルや閉じる経路を変えたら、下の一覧を同じコミットで直す。
// 認証を変えたら signIn() を直す。検査を通すために一覧から項目を消してはならない。
// 消すのは、その経路を無くしたか、意図して公開に変えたときだけで、理由を計画書に書く。

const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { openDatabase } = require("../server/db");

const REPO_DIR = path.resolve(__dirname, "..");
const SERVER_JS = path.join(REPO_DIR, "server", "server.js");
const ADMIN_JS = path.join(REPO_DIR, "scripts", "admin.js");
const PORT_BASE = Number(process.env.ONKAN_VERIFY_PORT_BASE || 18190);

// 配るもの・配らないもの・閉じた API・応答ヘッダーの一覧は scripts/server-checklist.js にある（WP-5）。
// 公開先へ向けて流す scripts/smoke.js も同じ一覧を読む。production の検査の中で smoke.js そのものも流す。
const { MUST_SERVE, MUST_NOT_SERVE, RHYTHM_ARCADE_FILES, CLOSED_API, CLOSED_DEMO_LOGIN } = require("./server-checklist");
const { runSmoke } = require("./smoke");

// Secure を付ける環境のセッションのクッキーの名前（WP-5）。development の HTTP は onkan_sid。
const SECURE_COOKIE = "__Host-onkan_sid";
const PLAIN_COOKIE = "onkan_sid";

// newStudents は生徒の上限を超える数を同時に送る。デモの先生を beta（30 人まで）にしてから送るので、
// 受け付けるのは 30 −（デモの生徒 1 + students）人だけで、残りは 403 STUDENT_LIMIT_REACHED になる。
// WP-2 のころは上限が無く、同時 380 件がすべて 201 だった。
// 合計（results + newStudents + assignments + notebookResults）は 380 に保つ。Windows の手元では、同時の接続が多いと
// OS の受け付け待ちの列があふれて ECONNREFUSED になる。WP-4a で手帳の 60 件を足して 440 にしたら 9 回中 9 回止まり、
// results を 300 → 240 にして 380 に戻すと 3 回中 3 回通った（2026-12-08）。
// notebookResults は手帳を更新する結果（計画書 D5、WP-4a）。notebookIds 種類の client_result_id を 3 回ずつ
// 同時に送り、1 種類につき 1 件だけ保存され（201）、残りは同じ結果の再送（200）になることを確かめる。
const BURST = { students: 5, results: 240, newStudents: 40, assignments: 40, planLimit: 30, notebookResults: 60, notebookIds: 20 };

const failures = [];
let checks = 0;

function check(ok, description, detail = "") {
  checks += 1;
  if (ok) return;
  failures.push(detail ? `${description} — ${detail}` : description);
  console.log(`  FAIL ${description}${detail ? ` — ${detail}` : ""}`);
}

// 手元のシェルの ONKAN_ENV・ONKAN_PUBLIC_ORIGIN・ONKAN_TRUST_PROXY は効かせない（必要なら env で渡す）。
// env の値に undefined を渡すと、その変数を消す。
function childEnv(env) {
  const result = { ...process.env, ONKAN_PUBLIC_ORIGIN: "", ONKAN_TRUST_PROXY: "false" };
  delete result.ONKAN_ENV;
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete result[key];
    else result[key] = value;
  }
  return result;
}

function startServer(port, env) {
  const child = spawn(process.execPath, [SERVER_JS], {
    env: childEnv({ PORT: String(port), ...env }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.readLog = () => log;
  return child;
}

async function waitForServer(child, port) {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`http://localhost:${port}/api/v1/health`);
      if (response.ok) return;
    } catch {
      // まだ起動していない。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server on port ${port} did not start:\n${child.readLog()}`);
}

// SIGKILL は、終了の合図を受けて片付ける処理（DB を閉じる）を走らせない。保存が確定した
// 書き込みは、片付けが走らなくても残っていなければならない。Windows ではどの合図も強制終了になる。
function killServer(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });
}

// 終わるまで待つ。起動を断るはずのサーバーが、いつまでも動いていたら失敗にする。
function waitForExit(child, ms) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    const timer = setTimeout(() => resolve(null), ms);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

function runAdmin(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ADMIN_JS, ...args], {
      env: childEnv(env),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function sessionCookieFrom(response) {
  const line = (response.headers.getSetCookie?.() || [])
    .find((item) => item.startsWith(`${SECURE_COOKIE}=`) || item.startsWith(`${PLAIN_COOKIE}=`));
  if (!line) return null;
  const [pair, ...attributes] = line.split(";").map((item) => item.trim());
  return { pair, attributes: attributes.map((item) => item.toLowerCase()) };
}

// 先生として入り、以後のリクエストに付けるヘッダーを返す。WP-3a からはクッキーのセッションで、
// X-Account-Id は読まない。development ではデモログインがクッキーを出す。
// 認証を変えた作業パッケージは、ここを新しい入り方に合わせる（ほかの場所は直さなくてよい）。
async function signIn(base) {
  const response = await fetch(`${base}/api/v1/auth/demo-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ role: "teacher" })
  });
  if (response.status !== 200) {
    throw new Error(`demo login failed with ${response.status}; update signIn() for the current authentication`);
  }
  const { account } = await response.json();
  const cookie = sessionCookieFrom(response);
  if (!cookie) throw new Error("demo login did not set a session cookie; update signIn() for the current authentication");
  const headers = { "Content-Type": "application/json", Origin: base, Cookie: cookie.pair };
  return { teacherId: account.account_id, email: account.email, headers };
}

// 生徒としてあいことばで参加し、以後のリクエストに付けるヘッダーを返す。入れなければ null。
async function joinAsStudent(base, code) {
  const response = await fetch(`${base}/api/v1/auth/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ code })
  });
  const cookie = response.status === 200 ? sessionCookieFrom(response) : null;
  if (!cookie) return null;
  return { headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie.pair } };
}

// 生の HTTP リクエストを 1 本送り、応答（あれば）を返す。fetch は不正な Host ヘッダーを送らせない。
function sendRawRequest(port, text) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    let data = "";
    socket.setEncoding("latin1");
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("connect", () => socket.write(text));
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("error", () => {});
    socket.on("close", () => resolve(data));
  });
}

async function verifyEnvironmentRequired(workDir) {
  console.log("ONKAN_ENV が無ければ、サーバーも運営者の道具も起動しない");
  for (const [label, value] of [["未設定", undefined], ["空", ""]]) {
    const child = startServer(PORT_BASE + 2, {
      ONKAN_ENV: value,
      ONKAN_DB_PATH: path.join(workDir, "no-env.sqlite"),
      RUNTIME_FILE_PATH: path.join(workDir, "no-env-state.json")
    });
    const code = await waitForExit(child, 10000);
    if (code === null) await killServer(child);
    check(code === 1, `ONKAN_ENV が${label}ならサーバーは起動しない（終了コード 1）`, `実際は ${code === null ? "起動した" : code}`);
    check(/ONKAN_ENV is not set/.test(child.readLog()), `ONKAN_ENV が${label}のときサーバーは理由を出す`);
    const admin = await runAdmin(["list-teachers"], { ONKAN_ENV: value, ONKAN_DB_PATH: path.join(workDir, "no-env.sqlite") });
    check(admin.code === 1, `ONKAN_ENV が${label}なら admin.js は動かない（終了コード 1）`, `実際は ${admin.code}`);
    check(/ONKAN_ENV is not set/.test(admin.stderr), `ONKAN_ENV が${label}のとき admin.js は理由を出す`);
  }
  check(!fs.existsSync(path.join(workDir, "no-env.sqlite")), "ONKAN_ENV が無いときは DB を作らない");
}

async function verifyProductionStartup(workDir) {
  console.log("production: 公開 URL が無ければ起動しない");
  for (const [label, origin] of [["未設定", ""], ["パス付き", "https://onkan.example/app"], ["URL でない", "onkan.example"]]) {
    const child = startServer(PORT_BASE + 2, {
      ONKAN_ENV: "production",
      ONKAN_PUBLIC_ORIGIN: origin,
      ONKAN_DB_PATH: path.join(workDir, "refused.sqlite"),
      RUNTIME_FILE_PATH: path.join(workDir, "refused-state.json")
    });
    const code = await waitForExit(child, 10000);
    if (code === null) await killServer(child);
    check(code === 1, `ONKAN_PUBLIC_ORIGIN が${label}なら起動しない（終了コード 1）`, `実際は ${code === null ? "起動した" : code}`);
    check(/ONKAN_PUBLIC_ORIGIN/.test(child.readLog()), `ONKAN_PUBLIC_ORIGIN が${label}のとき理由を出す`);
  }
}

async function verifyProductionAuth(base, dbFile) {
  console.log("production: 認証");
  const email = "verify-teacher@example.com";
  const created = await runAdmin(["create-teacher", "--email", email, "--name", "確認の先生", "--plan", "beta"], {
    ONKAN_ENV: "production",
    ONKAN_DB_PATH: dbFile,
    ONKAN_PUBLIC_ORIGIN: base
  });
  check(created.code === 0, "admin.js create-teacher は 0 で終わる", created.stderr.trim());
  const link = /\/#setup=([A-Za-z0-9_-]{43})/.exec(created.stdout);
  check(Boolean(link), "admin.js は設定用リンクを出す");
  if (!link) return;
  check(created.stdout.includes(`${base}/#setup=`), "設定用リンクは ONKAN_PUBLIC_ORIGIN の URL");

  // 確認のためだけのパスワード。この検査の中で作って捨てる。
  const password = `verify-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const post = (route, body, headers = {}) => fetch(`${base}/api/v1${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, ...headers },
    body: JSON.stringify(body)
  });

  // 設定の画面が、リンクを使い切らずにメールアドレスを確かめる（WP-6）。
  const checked = await post("/auth/setup/check", { token: link[1] });
  const checkedBody = checked.status === 200 ? await checked.json() : null;
  check(checked.status === 200 && checkedBody?.email === email, "設定用リンクの確かめは、リンクを使わずに先生のメールアドレスを返す", `実際は ${checked.status}`);
  const setup = await post("/auth/setup", { token: link[1], password });
  check(setup.status === 200, "設定用リンクでパスワードを決められる", `実際は ${setup.status}`);
  const again = await post("/auth/setup", { token: link[1], password: `${password}-2` });
  check(again.status === 400, "設定用リンクは 2 回目を断る", `実際は ${again.status}`);
  const checkedAgain = await post("/auth/setup/check", { token: link[1] });
  check(checkedAgain.status === 400, "使った設定用リンクの確かめは 400", `実際は ${checkedAgain.status}`);

  const login = await post("/auth/login", { email, password });
  check(login.status === 200, "決めたパスワードで入れる", `実際は ${login.status}`);
  const cookie = sessionCookieFrom(login);
  check(Boolean(cookie), "ログインはセッションのクッキーを出す");
  if (!cookie) return;
  for (const attribute of ["httponly", "samesite=lax", "secure", "path=/"]) {
    check(cookie.attributes.includes(attribute), `セッションのクッキーは ${attribute}`, cookie.attributes.join("; "));
  }
  // production（Secure を付ける環境）の名前は __Host- 付き（WP-5）。ブラウザは Domain の付いた・Secure でない
  // 同じ名前を受け取らないので、サブドメインから押し込めない。
  check(cookie.pair.startsWith(`${SECURE_COOKIE}=`), `セッションのクッキーの名前は ${SECURE_COOKIE}`, cookie.pair.split("=")[0]);
  check(!cookie.attributes.some((item) => item.startsWith("domain=")), "セッションのクッキーに Domain が無い");
  const tokenValue = cookie.pair.slice(cookie.pair.indexOf("=") + 1);
  // 接頭辞の無い名前で同じ値を送っても入れない（production は __Host- の名前しか読まない）。
  const plainName = await fetch(`${base}/api/v1/me`, { headers: { Cookie: `${PLAIN_COOKIE}=${tokenValue}` } });
  check(plainName.status === 401, `production では ${PLAIN_COOKIE} の名前のクッキーを読まない`, `実際は ${plainName.status}`);
  // 同じ名前のクッキーが複数あっても、形の合う生きたセッションを探して入れる（WP-5。以前は最初の 1 つだけを見た）。
  const doubled = await fetch(`${base}/api/v1/me`, { headers: { Cookie: `${SECURE_COOKIE}=broken; ${SECURE_COOKIE}=${"A".repeat(43)}; ${cookie.pair}` } });
  check(doubled.status === 200, "同じ名前のクッキーの前に形の合わない値・古い値があっても入れる", `実際は ${doubled.status}`);
  const me = await fetch(`${base}/api/v1/me`, { headers: { Cookie: cookie.pair } });
  check(me.status === 200, "クッキーで /me を読める", `実際は ${me.status}`);
  const account = me.status === 200 ? (await me.json()).account : null;
  check(account?.email === email, "/me は入った先生を返す");

  const byHeader = await fetch(`${base}/api/v1/me`, { headers: { "X-Account-Id": account?.account_id || "teacher_demo" } });
  check(byHeader.status === 401, "X-Account-Id だけでは入れない", `実際は ${byHeader.status}`);

  const wrongPassword = await post("/auth/login", { email, password: `${password}-wrong` });
  const unknownEmail = await post("/auth/login", { email: "nobody@example.com", password });
  const wrongText = await wrongPassword.text();
  const unknownText = await unknownEmail.text();
  check(wrongPassword.status === 401 && unknownEmail.status === 401, "違うパスワードと無いメールアドレスは 401", `${wrongPassword.status} / ${unknownEmail.status}`);
  check(wrongText === unknownText, "違うパスワードと無いメールアドレスの応答の本文は同じ");

  for (const origin of ["https://evil.example", "null", `${base}.evil.example`]) {
    const response = await post("/students", { name: "別のサイトから" }, { Origin: origin, Cookie: cookie.pair });
    check(response.status === 403, `Origin: ${origin} からの書き込みは 403`, `実際は ${response.status}`);
  }
  const added = await post("/students", { name: "確認の生徒" }, { Cookie: cookie.pair });
  check(added.status === 201, "同じ Origin からの書き込みは 201", `実際は ${added.status}`);
  const student = added.status === 201 ? (await added.json()).student : null;
  let studentCookie = null;
  if (student) {
    const join = await post("/auth/join", { code: student.join_code });
    check(join.status === 200, "生徒は参加コードで入れる", `実際は ${join.status}`);
    studentCookie = sessionCookieFrom(join);
  }

  // 意見の欄（WP-6）。先生だけ、同じ Origin からだけ受ける。
  const feedbackOther = await post("/feedback", { body: "別のサイトから" }, { Origin: "https://evil.example", Cookie: cookie.pair });
  check(feedbackOther.status === 403, "別の Origin からの意見は 403", `実際は ${feedbackOther.status}`);
  const feedbackOk = await post("/feedback", { body: "確認の意見" }, { Cookie: cookie.pair });
  check(feedbackOk.status === 201, "先生の意見は 201", `実際は ${feedbackOk.status}`);
  if (studentCookie) {
    const feedbackStudent = await post("/feedback", { body: "せいとから" }, { Cookie: studentCookie.pair });
    check(feedbackStudent.status === 403, "生徒の意見は 403（子どもの自由記述は受けない）", `実際は ${feedbackStudent.status}`);
  }

  // お問い合わせフォーム。ログインしなくても送れ、別のサイトからは送れない。
  const inquiry = { topic: "privacy", email: "guardian@example.com", body: "確認の問い合わせ" };
  const contactOther = await post("/contact", inquiry, { Origin: "https://evil.example" });
  check(contactOther.status === 403, "別の Origin からのお問い合わせは 403", `実際は ${contactOther.status}`);
  const contactBad = await post("/contact", { ...inquiry, email: "guardian" });
  check(contactBad.status === 400, "返信先の形が違うお問い合わせは 400", `実際は ${contactBad.status}`);
  const contactOk = await post("/contact", inquiry);
  const contactText = await contactOk.text();
  check(contactOk.status === 201, "ログインしていない人のお問い合わせは 201", `実際は ${contactOk.status}`);
  check(!contactText.includes("guardian@") && !contactText.includes(inquiry.body), "お問い合わせの応答に返信先と本文を出さない");
  for (let i = 0; i < 4; i += 1) await post("/contact", inquiry);
  const contactMany = await post("/contact", inquiry);
  check(contactMany.status === 429, "同じ相手からの 6 件目のお問い合わせは 429", `実際は ${contactMany.status}`);

  const logout = await post("/auth/logout", {}, { Cookie: cookie.pair });
  check(logout.status === 200, "ログアウトは 200", `実際は ${logout.status}`);
  const afterLogout = await fetch(`${base}/api/v1/me`, { headers: { Cookie: cookie.pair } });
  check(afterLogout.status === 401, "ログアウトした後の同じクッキーは 401", `実際は ${afterLogout.status}`);

  // DB に平文のパスワードとクッキーの値が無いこと（WAL も含めて）。
  for (const suffix of ["", "-wal"]) {
    const bytes = fs.existsSync(dbFile + suffix) ? fs.readFileSync(dbFile + suffix) : Buffer.alloc(0);
    check(!bytes.includes(Buffer.from(password)), `DB${suffix} に平文のパスワードが無い`);
    check(!bytes.includes(Buffer.from(tokenValue)), `DB${suffix} にクッキーの値が無い`);
    check(!bytes.includes(Buffer.from(link[1])), `DB${suffix} に設定用リンクのトークンが無い`);
  }
}

// 本文の上限（WP-5）。API は 64KB、エラー報告は 1 件 8KB。超えたら 413 で、答えた後に接続を切る。
async function verifyProductionLimits(base, port) {
  const post = (route, text, headers = {}) => fetch(`${base}/api/v1${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, ...headers },
    body: text
  });
  const big = JSON.stringify({ code: "x".repeat(70 * 1024) });
  const tooBig = await post("/auth/join", big);
  check(tooBig.status === 413, "64KB を超える API の本文は 413", `実際は ${tooBig.status}`);
  const bigError = JSON.stringify({ type: "window_error", message: "x".repeat(9 * 1024) });
  const tooBigError = await post("/client-errors", bigError);
  check(tooBigError.status === 413, "8KB を超えるエラー報告は 413", `実際は ${tooBigError.status}`);
  const smallError = await post("/client-errors", JSON.stringify({ type: "window_error", message: "verify" }));
  check(smallError.status === 202, "8KB 以内のエラー報告は 202", `実際は ${smallError.status}`);
  // Content-Length の分かる大きな本文は、本文を待たずに 413 を返して接続を切る。生の HTTP で、宣言だけして
  // 本文を送らずに待つ。答えと切断が届けば合格（以前は本文を最後まで読んでいた）。
  const raw = await sendRawRequest(port, [
    "POST /api/v1/auth/join HTTP/1.1",
    "Host: localhost",
    `Origin: ${base}`,
    "Content-Type: application/json",
    `Content-Length: ${10 * 1024 * 1024}`,
    "",
    "{"
  ].join("\r\n"));
  check(/^HTTP\/1\.1 413 /.test(raw), "10MB と宣言した本文は、本文を待たずに 413", `実際は ${JSON.stringify(raw.slice(0, 40))}`);
  check(/connection: close/i.test(raw), "413 の後に接続を切る（Connection: close）");
  const filePost = await fetch(`${base}/index.html`, { method: "POST", headers: { Origin: base } });
  check(filePost.status === 405, "静的ファイルへの POST は 405", `実際は ${filePost.status}`);
}

async function verifyProduction(workDir) {
  console.log("production: 配るものと閉じるもの");
  const port = PORT_BASE;
  const base = `http://localhost:${port}`;
  const legacyStateFile = path.join(workDir, "production-state.json");
  const dbFile = path.join(workDir, "production.sqlite");
  // development で作った DB（デモの先生と生徒の行がある）を production で開いた場合を作る。デモログインの経路が
  // 閉じていることは、デモの行がある DB でしか外から確かめられない（CLOSED_DEMO_LOGIN）。
  const seeded = openDatabase(dbFile);
  check(seeded.seedDemoIfEmpty() === true, "検査の準備: production の DB にデモの先生と生徒の行を置く");
  seeded.close();
  // lab のフラグを立てて起動する。production ではフラグの値にかかわらず閉じていなければならない。
  const child = startServer(port, {
    ONKAN_ENV: "production",
    ONKAN_PUBLIC_ORIGIN: base,
    ONKAN_DB_PATH: dbFile,
    RUNTIME_FILE_PATH: legacyStateFile,
    ONKAN_ENABLE_PITCH_LAB: "true"
  });
  try {
    await waitForServer(child, port);
    for (const route of MUST_SERVE) {
      const response = await fetch(`${base}${route}`, { redirect: "manual" });
      check(response.status === 200, `GET ${route} は 200`, `実際は ${response.status}`);
    }
    for (const route of MUST_NOT_SERVE) {
      const response = await fetch(`${base}${route}`, { redirect: "manual" });
      // 3xx も通さない。閉じた場所への転送は、そこに何かがあると教える。
      check(response.status >= 400, `GET ${route} は配らない`, `実際は ${response.status}`);
    }
    for (const [method, route, body] of CLOSED_API) {
      const response = await fetch(`${base}${route}`, {
        method,
        headers: { "Content-Type": "application/json", Origin: base },
        body: body ? JSON.stringify(body) : undefined
      });
      check(response.status === 404, `${method} ${route}${body?.role ? `（${body.role}）` : ""} は 404`, `実際は ${response.status}`);
    }
    const health = await (await fetch(`${base}/api/v1/health`)).json();
    check(health.env === "production", "health の env は production", `実際は ${health.env}`);
    check(health.db === "ok", "health は DB に届く（db: ok）", `実際は ${health.db}`);
    check(health.features?.legacy_game_api === false, "features.legacy_game_api は false");
    check(health.features?.rhythm_arcade === false, "features.rhythm_arcade は false（音あてビートを生徒に見せない）");
    // 公開先へ流す検査（scripts/smoke.js）を、手元の production へそのまま流す。http なので転送の確かめは除く。
    const smoke = await runSmoke(base, { expectEnv: "production", log: (line) => console.log(line), checkHttpRedirect: false });
    check(smoke.failures.length === 0, `scripts/smoke.js が手元の production で合格（${smoke.checks} 件）`, smoke.failures.join(" / "));
    await verifyProductionLimits(base, port);
    check(!fs.existsSync(legacyStateFile), "旧ゲーム用の JSON ファイルを作らない");
    await verifyProductionAuth(base, dbFile);
    // 本物の先生がいて、デモの行もある DB で。
    for (const [method, route, body] of CLOSED_DEMO_LOGIN) {
      const response = await fetch(`${base}${route}`, {
        method,
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify(body)
      });
      check(response.status === 404, `${method} ${route}（${body.role}）は 404（本物の先生とデモの行がある DB で）`, `実際は ${response.status}`);
      check(!sessionCookieFrom(response), `${method} ${route}（${body.role}）はクッキーを出さない`);
    }
    // 不正な Host ヘッダー 1 本でプロセスが落ちない。落ちると、回数制限（プロセスのメモリ）が消える。
    const raw = await sendRawRequest(port, "GET / HTTP/1.1\r\nHost: a b\r\nConnection: close\r\n\r\n");
    check(/^HTTP\/1\.1 \d{3} /.test(raw), "不正な Host ヘッダーのリクエストにも応答する", `実際は ${JSON.stringify(raw.slice(0, 40))}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    check(child.exitCode === null && child.signalCode === null, "不正な Host ヘッダーのリクエストでサーバーが落ちない", `終了コード ${child.exitCode}`);
    const healthAfter = await fetch(`${base}/api/v1/health`).catch(() => null);
    check(healthAfter?.status === 200, "不正な Host ヘッダーの後も health は 200", `実際は ${healthAfter?.status}`);
  } finally {
    await killServer(child);
  }
}

async function verifyConcurrentWrites(workDir) {
  console.log("development: 同時の書き込みと、強制終了の後に残ること");
  const port = PORT_BASE + 1;
  const base = `http://localhost:${port}`;
  const env = {
    ONKAN_ENV: "development",
    ONKAN_DB_PATH: path.join(workDir, "burst.sqlite"),
    RUNTIME_FILE_PATH: path.join(workDir, "burst-state.json")
  };
  let child = startServer(port, env);
  try {
    await waitForServer(child, port);
    // 音あてビートは development では配る（features.rhythm_arcade。production では配らないことを上で確かめる）。
    const devHealth = await (await fetch(`${base}/api/v1/health`)).json();
    check(devHealth.features?.rhythm_arcade === true, "development の features.rhythm_arcade は true", `実際は ${devHealth.features?.rhythm_arcade}`);
    for (const route of RHYTHM_ARCADE_FILES) {
      const response = await fetch(`${base}${route}`, { redirect: "manual" });
      check(response.status === 200, `development で GET ${route} は 200`, `実際は ${response.status}`);
    }
    const session = await signIn(base);
    // デモの先生は free（3 人まで）。上限を beta の 30 人へ上げてから送る（運営者の道具で。計画書 D4）。
    const plan = await runAdmin(["set-plan", "--email", session.email, "--plan", "beta"], env);
    check(plan.code === 0, "admin.js set-plan は動いているサーバーと同じ DB を変えられる", plan.stderr.trim());
    const post = (route, body) => fetch(`${base}/api/v1${route}`, { method: "POST", headers: session.headers, body: JSON.stringify(body) });
    const list = async (route, key) => {
      const response = await fetch(`${base}/api/v1${route}`, { headers: session.headers });
      if (response.status !== 200) return { status: response.status, items: [] };
      return { status: 200, items: (await response.json())[key] };
    };

    const before = (await list("/students", "students")).items.length;
    const studentIds = [];
    const joinCodes = [];
    for (let i = 0; i < BURST.students; i += 1) {
      const response = await post("/students", { name: `verify-${i}` });
      check(response.status === 201, `生徒 ${i + 1} 人目の追加は 201`, `実際は ${response.status}`);
      if (response.status === 201) {
        const { student } = await response.json();
        studentIds.push(student.student_id);
        joinCodes.push(student.join_code);
      }
    }
    if (studentIds.length < BURST.students) return;
    // 手帳を更新する結果（D5）は生徒本人からだけ受ける（WP-4b。先生は 403）。1 人目の生徒として参加して送る。
    const studentSession = await joinAsStudent(base, joinCodes[0]);
    check(Boolean(studentSession), "1 人目の生徒があいことばで参加できる");
    if (!studentSession) return;
    const byTeacher = await post("/training-results", {
      student_id: studentIds[0], client_result_id: "verify-by-teacher", kind: "step", step_id: "doremi",
      total_questions: 1, correct_count: 1, accuracy: 1, local_day: new Date().toISOString().slice(0, 10)
    });
    // 403 ではなく 409（WP-4b の F3）。403 だと、同じブラウザで先生が入ったときに生徒の画面が結果を捨てた。
    const byTeacherBody = await byTeacher.json().catch(() => null);
    check(
      byTeacher.status === 409 && byTeacherBody?.error?.code === "ACCOUNT_MISMATCH" && !byTeacherBody?.result,
      "先生が送った手帳を更新する結果（D5）は 409 ACCOUNT_MISMATCH で、何も返さない", `実際は ${byTeacher.status}`
    );
    // 練習した生徒（本文の student_id）とセッションの生徒が違えば 409 で、保存しない（WP-4b の F2）。
    const mismatchId = "verify-mismatch-0001";
    const mismatch = await fetch(`${base}/api/v1/training-results`, {
      method: "POST", headers: studentSession.headers,
      body: JSON.stringify({
        student_id: studentIds[1], client_result_id: mismatchId, kind: "step", step_id: "doremi",
        total_questions: 1, correct_count: 1, accuracy: 1, local_day: new Date().toISOString().slice(0, 10)
      })
    });
    const mismatchBody = await mismatch.json().catch(() => null);
    const listed = async (url, headers) => (await (await fetch(url, { headers })).json()).results || [];
    const mismatchStored = [
      ...(await listed(`${base}/api/v1/training-results`, studentSession.headers)),
      ...(await listed(`${base}/api/v1/training-results?student_id=${studentIds[1]}`, session.headers))
    ].filter((r) => r.client_result_id === mismatchId);
    // 生徒のセッションの読み出しに別の生徒の指定があれば、本人の分を返さずに 409（WP-4b の F4）。
    const otherReads = [];
    for (const route of ["/progress", "/training-results"]) {
      const response = await fetch(`${base}/api/v1${route}?student_id=${studentIds[1]}`, { headers: studentSession.headers });
      const payload = await response.json().catch(() => null);
      otherReads.push(response.status === 409 && payload?.error?.code === "ACCOUNT_MISMATCH" && Object.keys(payload).length === 1 ? "ok" : `${route} ${response.status}`);
    }
    check(otherReads.every((r) => r === "ok"), "生徒が別の生徒を指定した読み出し（進み具合・練習結果）は 409 で、何も返さない", otherReads.join(", "));
    // タブの名乗り（X-Onkan-Account）がクッキーの本人と違う書き込みは、何もせずに 409（WP-4b の F5。同じブラウザの
    // 別のタブでほかの先生が入り、先生 A のタブのクッキーが替わった）。
    const claimOther = { ...session.headers, "X-Onkan-Account": "tch_verify_someone_else" };
    const studentsBeforeClaim = (await list("/students", "students")).items.length;
    const claimWrites = [];
    for (const [route, body] of [["/students", { name: "verify-other-tab" }], ["/assignments", { student_id: studentIds[0], title: "verify-other-tab" }]]) {
      const response = await fetch(`${base}/api/v1${route}`, { method: "POST", headers: claimOther, body: JSON.stringify(body) });
      const payload = await response.json().catch(() => null);
      claimWrites.push(response.status === 409 && payload?.error?.code === "ACCOUNT_MISMATCH" ? "ok" : `${route} ${response.status}`);
    }
    const claimStored = (await list("/students", "students")).items.length - studentsBeforeClaim
      + (await list("/assignments", "assignments")).items.filter((a) => a.title === "verify-other-tab").length;
    check(
      claimWrites.every((r) => r === "ok") && claimStored === 0,
      "タブの名乗りがクッキーの本人と違う書き込み（生徒の追加・宿題）は 409 で、保存されない",
      `${claimWrites.join(", ")}、保存 ${claimStored} 件`
    );
    check(
      mismatch.status === 409 && mismatchBody?.error?.code === "ACCOUNT_MISMATCH" && !mismatchBody?.result && mismatchStored.length === 0,
      "生徒が別の生徒の student_id を書いた結果は 409 で、どちらの生徒にも保存されない",
      `実際は ${mismatch.status}、保存 ${mismatchStored.length} 件`
    );

    const jobs = [];
    for (let i = 0; i < BURST.results; i += 1) {
      jobs.push(post("/training-results", {
        student_id: studentIds[i % studentIds.length],
        accuracy: (i % 11) / 10,
        total_questions: 12,
        correct_count: i % 13,
        average_reaction_ms: 900 + i,
        missed_notes: ["C4"]
      }));
    }
    for (let i = 0; i < BURST.newStudents; i += 1) jobs.push(post("/students", { name: `verify-burst-${i}` }));
    for (let i = 0; i < BURST.assignments; i += 1) {
      jobs.push(post("/assignments", { student_id: studentIds[i % studentIds.length], title: `verify-${i}` }));
    }
    const notebookStudent = studentIds[0];
    const postAsStudent = (route, body) => fetch(`${base}/api/v1${route}`, { method: "POST", headers: studentSession.headers, body: JSON.stringify(body) });
    const today = new Date().toISOString().slice(0, 10);
    const notebookJobs = [];
    for (let i = 0; i < BURST.notebookResults; i += 1) {
      notebookJobs.push(postAsStudent("/training-results", {
        // 画面と同じく、練習した生徒の student_id を載せる（WP-4b の F2）。
        student_id: notebookStudent,
        client_result_id: `verify-notebook-${i % BURST.notebookIds}`,
        kind: "step",
        step_id: "doremi",
        total_questions: 12,
        correct_count: 12,
        accuracy: 1,
        local_day: today,
        note_stats: { C4: { n: 1, ok: 1, ms: 900 } }
      }));
    }
    const [responses, notebookResponses] = await Promise.all([Promise.all(jobs), Promise.all(notebookJobs)]);
    const notebookStatuses = {};
    const savedIds = new Map();
    for (const response of notebookResponses) {
      notebookStatuses[response.status] = (notebookStatuses[response.status] || 0) + 1;
      const payload = await response.json().catch(() => null);
      const clientId = payload?.result?.client_result_id;
      if (clientId) savedIds.set(clientId, new Set([...(savedIds.get(clientId) || []), payload.result.training_result_id]));
    }
    check(
      notebookStatuses[201] === BURST.notebookIds && notebookStatuses[200] === BURST.notebookResults - BURST.notebookIds,
      `手帳を更新する結果 ${BURST.notebookResults} 件（${BURST.notebookIds} 種類の ID を 3 回ずつ同時に）のうち、保存は ${BURST.notebookIds} 件だけで残りは再送の 200`,
      JSON.stringify(notebookStatuses)
    );
    check(
      savedIds.size === BURST.notebookIds && [...savedIds.values()].every((ids) => ids.size === 1),
      "同じ client_result_id の再送には、どれも同じ保存済みの結果を返す"
    );
    const readNotebook = async () => {
      const response = await fetch(`${base}/api/v1/students/${notebookStudent}/notebook`, { headers: session.headers });
      return response.status === 200 ? (await response.json()).notebook : null;
    };
    const notebookAfterBurst = await readNotebook();
    check(
      notebookAfterBurst?.steps?.doremi?.stamps === BURST.notebookIds && notebookAfterBurst?.note_stats?.C4?.n === BURST.notebookIds,
      `手帳のスタンプと音の記録は ${BURST.notebookIds} 回ぶん（二重にも数えず、取りこぼしもしない）`,
      JSON.stringify(notebookAfterBurst?.steps?.doremi)
    );
    const statuses = {};
    const refusals = {};
    for (const response of responses) {
      statuses[response.status] = (statuses[response.status] || 0) + 1;
      if (response.status !== 201) {
        const code = (await response.json().catch(() => null))?.error?.code || "?";
        refusals[code] = (refusals[code] || 0) + 1;
      }
    }
    const acceptedStudents = Math.max(0, Math.min(BURST.newStudents, BURST.planLimit - before - BURST.students));
    const refusedStudents = BURST.newStudents - acceptedStudents;
    check(
      statuses[201] === jobs.length - refusedStudents && (statuses[403] || 0) === refusedStudents,
      `同時 ${jobs.length} 件のうち、上限を超える生徒 ${refusedStudents} 人だけが 403 で残りは 201`,
      JSON.stringify(statuses)
    );
    check(
      (refusals.STUDENT_LIMIT_REACHED || 0) === refusedStudents && Object.keys(refusals).length === (refusedStudents > 0 ? 1 : 0),
      "断った理由はすべて STUDENT_LIMIT_REACHED",
      JSON.stringify(refusals)
    );

    const expected = {
      students: before + BURST.students + acceptedStudents,
      assignments: BURST.assignments,
      results: BURST.results + BURST.notebookIds
    };
    check(expected.students === BURST.planLimit, `生徒は上限の ${BURST.planLimit} 人ちょうど`, `期待 ${expected.students}`);
    const count = async () => {
      const results = await Promise.all(studentIds.map((id) => list(`/training-results?student_id=${id}`, "results")));
      return {
        students: (await list("/students", "students")).items.length,
        assignments: (await list("/assignments", "assignments")).items.length,
        results: results.reduce((sum, item) => sum + item.items.length, 0)
      };
    };
    const stored = await count();
    check(JSON.stringify(stored) === JSON.stringify(expected), "保存された件数が送った件数と同じ", `期待 ${JSON.stringify(expected)} / 実際 ${JSON.stringify(stored)}`);

    await killServer(child);
    child = startServer(port, env);
    await waitForServer(child, port);
    // セッションも DB にあるので、入り直さずに同じクッキーで読める。
    const me = await fetch(`${base}/api/v1/me`, { headers: session.headers });
    check(me.status === 200, "強制終了して起動し直した後も同じクッキーで入れる", `実際は ${me.status}`);
    const afterRestart = await count();
    check(JSON.stringify(afterRestart) === JSON.stringify(expected), "強制終了して起動し直した後も同じ件数", `期待 ${JSON.stringify(expected)} / 実際 ${JSON.stringify(afterRestart)}`);
    const notebookAfterRestart = await readNotebook();
    check(
      JSON.stringify(notebookAfterRestart) === JSON.stringify(notebookAfterBurst),
      "強制終了して起動し直した後も手帳は同じ"
    );
  } finally {
    await killServer(child);
  }
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-verify-"));
  try {
    await verifyEnvironmentRequired(workDir);
    await verifyProductionStartup(workDir);
    await verifyProduction(workDir);
    await verifyConcurrentWrites(workDir);
  } finally {
    // Windows では開いたままの SQLite ファイルを消せない。サーバーが終わってから消す。
    fs.rmSync(workDir, { recursive: true, force: true });
  }
  if (failures.length > 0) {
    console.log(`\n${checks} 件中 ${failures.length} 件が失敗`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n${checks} 件すべて合格`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
