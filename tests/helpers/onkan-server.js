// サーバーと運営者の道具（scripts/admin.js）を子プロセスとして動かすテスト用の道具（WP-3a）。
//
// - DB はサーバーごとに別のファイルを渡す。Windows では開いたままの SQLite ファイルを消せないので、
//   片付けはプロセスの exit を待ってから行う（stop）。
// - 手元のシェルに ONKAN_PUBLIC_ORIGIN や ONKAN_TRUST_PROXY が入っていても効かないよう、明示的に空にする。
//   ONKAN_ENV は手元のシェルから持ち込まず、必ず呼ぶ側が決める（サーバーも admin.js も ONKAN_ENV が無いと
//   起動しない）。startOnkanServer は渡されなければ development を入れる。値に undefined を渡すとその変数を消す。
//   staging / production では ONKAN_PUBLIC_ORIGIN が無いと起動しないので、既定でサーバー自身の URL を渡す。
//   ONKAN_BIND と ONKAN_CSP_REPORT_ONLY（WP-5）も空にする（空なら既定）。
// - サーバーの標準出力と標準エラーを貯めておく（ログに秘密が出ていないことを確かめるため）。

const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");

const REPO_DIR = path.join(__dirname, "..", "..");
const SERVER_PATH = path.join(REPO_DIR, "server", "server.js");
const ADMIN_PATH = path.join(REPO_DIR, "scripts", "admin.js");

function baseEnv(overrides = {}) {
  const env = {
    ...process.env,
    ONKAN_PUBLIC_ORIGIN: "",
    ONKAN_TRUST_PROXY: "false",
    ONKAN_ENABLE_PITCH_LAB: "",
    ONKAN_BIND: "",
    ONKAN_CSP_REPORT_ONLY: ""
  };
  delete env.ONKAN_ENV;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function waitForHealth(base, child) {
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const response = await fetch(`${base}/api/v1/health`);
      if (response.ok) return;
    } catch {
      // まだ起動していない。
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server did not start at ${base}:\n${child.readLog()}`);
}

async function startOnkanServer({ port, dbFile, env = {}, runtimeFile }) {
  const base = `http://localhost:${port}`;
  const onkanEnv = env.ONKAN_ENV ?? "development";
  const childEnv = baseEnv({
    ONKAN_ENV: onkanEnv,
    PORT: String(port),
    ONKAN_DB_PATH: dbFile,
    ...(runtimeFile ? { RUNTIME_FILE_PATH: runtimeFile } : {}),
    ...(onkanEnv !== "development" ? { ONKAN_PUBLIC_ORIGIN: base } : {}),
    ...env
  });
  const child = spawn(process.execPath, [SERVER_PATH], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk; });
  child.stderr.on("data", (chunk) => { log += chunk; });
  child.readLog = () => log;
  await waitForHealth(base, child);
  return {
    base,
    child,
    env: childEnv,
    readLog: () => log,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await exited;
    }
  };
}

// scripts/admin.js を動かす。env はサーバーと同じ ONKAN_ENV・ONKAN_DB_PATH を渡す。
function runAdmin(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ADMIN_PATH, ...args], { env: baseEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// 生の HTTP リクエストを 1 本送り、応答（あれば）をそのまま返す。fetch は不正な Host ヘッダーを送らせない。
// 相手が応答せずに切ったら空の文字列になる。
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

// admin.js の出力から設定用リンクのトークンを取り出す。
function setupTokenFrom(stdout) {
  const match = /#setup=([A-Za-z0-9_-]{43})/.exec(stdout);
  if (!match) throw new Error(`no setup link in admin output:\n${stdout}`);
  return match[1];
}

module.exports = {
  REPO_DIR,
  baseEnv,
  SERVER_PATH,
  ADMIN_PATH,
  startOnkanServer,
  runAdmin,
  sendRawRequest,
  setupTokenFrom
};
