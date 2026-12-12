// サーバー（server/server.js）と運営者の道具（scripts/admin.js）が共有する設定の読み方。
// どちらも同じ DB を開き、同じ公開 URL を使うので、既定値と検査をここ 1 か所で決める。

const net = require("node:net");
const path = require("node:path");

const ROOT_DIR = path.resolve(__dirname, "..");

function parseBoolean(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").toLowerCase());
}

// ONKAN_PUBLIC_ORIGIN（例: https://onkan.example.com）。状態を変えるリクエストの Origin ヘッダーと
// 文字列の完全一致で比べる（計画書 D3）ので、ここで正規の形（スキーム://ホスト[:ポート]、末尾の
// スラッシュなし）に揃える。パス・問い合わせ・利用者名が付いていたら、黙って削らずに起動を止める。
// 削ると、運用者が別の値を書いたつもりのまま検査が走り、全部の POST が 403 になるか、思っていない
// 相手を通すかのどちらかになる。
function parsePublicOrigin(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ONKAN_PUBLIC_ORIGIN is not a URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`ONKAN_PUBLIC_ORIGIN must start with https:// or http://: ${raw}`);
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error(`ONKAN_PUBLIC_ORIGIN must be only scheme://host[:port]: ${raw}`);
  }
  return url.origin;
}

// 起動してよい ONKAN_ENV。config/env.<名前>.json と 1 対 1 に対応する。
const ENVIRONMENTS = ["development", "staging", "production"];

// ONKAN_ENV は必ず明示させる（2026-12-08、WP-3a の確認の F1）。以前は未設定・空を development として
// 扱っていたので、本番で付け忘れると、デモログイン（パスワード無しで先生として入れる）、Origin の基準の
// 検査なし、例外のメッセージを返す 500、旧ゲーム用 API のまま、黙って本番の DB で動いた。止まるのは
// 手元ですぐ分かる失敗で、黙って development で動くのは誰も気づかない失敗である。開発の既定は
// `npm run dev` と `npm run dev:https` だけが config/development.env から入れる（`npm start` は入れない）。
// 大文字小文字も揃っていなければ断る。Windows と macOS はファイル名の大文字小文字を区別しないので、
// `Production` でも config/env.production.json が読めてしまい、`=== "production"` の判定だけが外れる。
// 未設定のときの案内は、起動のしかたで違う（サーバーは npm run dev が入れるが、admin.js は何も読まない）。
const SERVER_UNSET_HINT = "npm run dev and npm run dev:https set development; npm start does not";

function requireEnvironment(value, unsetHint = SERVER_UNSET_HINT) {
  const raw = value === undefined || value === null ? "" : String(value).trim();
  if (!raw) {
    throw new Error(
      "ONKAN_ENV is not set. Set it to one of development, staging or production " +
      `(${unsetHint})`
    );
  }
  if (!ENVIRONMENTS.includes(raw)) {
    throw new Error(`ONKAN_ENV must be one of ${ENVIRONMENTS.join(", ")}: ${raw}`);
  }
  return raw;
}

// ONKAN_BIND（待ち受けるアドレス）。staging と production の既定は 127.0.0.1 で、手前のリバースプロキシ（nginx）
// だけがつなげる。development の既定は 0.0.0.0 のまま（LAN の別端末から https://<LAN IP>:8443/ で開く使い方。
// AGENTS.md 3 章）。IP アドレスの形でない値は、黙って 0.0.0.0 にせず起動を止める。
const BIND_DEFAULTS = { development: "0.0.0.0", staging: "127.0.0.1", production: "127.0.0.1" };

function parseBind(value, onkanEnv) {
  const raw = String(value ?? "").trim();
  if (!raw) return BIND_DEFAULTS[onkanEnv];
  if (net.isIP(raw) === 0) {
    throw new Error(`ONKAN_BIND must be an IP address such as 127.0.0.1: ${raw}`);
  }
  return raw;
}

// PORT。無ければ 8080。空白・0・範囲の外は、黙って 8080 や空いた番号にせず起動を止める。0 だと OS が選んだ
// 番号で待ち受け、手前の nginx からは届かないのに、サーバーは正常に起動したように見える。
function parsePort(value) {
  if (value === undefined || value === null) return 8080;
  const raw = String(value).trim();
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a whole number from 1 to 65535: "${value}"`);
  }
  return port;
}

// staging と production の公開 URL は https だけ。クッキーは Secure なので、http の URL では入れない。
// 自分の PC で production を起動して確かめるとき（localhost）だけは http を許す。
function requireSecureOrigin(origin, onkanEnv) {
  if (!origin || onkanEnv === "development") return origin;
  const { protocol, hostname } = new URL(origin);
  if (protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
    throw new Error(`ONKAN_PUBLIC_ORIGIN must start with https:// when ONKAN_ENV is ${onkanEnv}: ${origin}`);
  }
  return origin;
}

// ONKAN_TRUST_PROXY。staging と production では true か false を必ず書かせる。書き忘れや打ち間違いを黙って
// false と読むと、全員が nginx の 1 つの IP に見えて、回数制限が全員へまとめて掛かる。
function parseTrustProxy(value, onkanEnv) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (parseBoolean(raw)) return true;
  if (onkanEnv !== "development" && !["0", "false", "no", "off"].includes(raw)) {
    throw new Error(`ONKAN_TRUST_PROXY must be true or false when ONKAN_ENV is ${onkanEnv}: "${value ?? ""}"`);
  }
  return false;
}

function loadSettings(env = process.env, { unsetHint } = {}) {
  const onkanEnv = requireEnvironment(env.ONKAN_ENV, unsetHint);
  return {
    env: onkanEnv,
    // 先生・生徒・宿題・練習結果・エラー報告・セッションの保存先（SQLite）。
    dbPath: env.ONKAN_DB_PATH || path.join(ROOT_DIR, "data", "runtime", `onkan.${onkanEnv}.local.sqlite`),
    publicOrigin: requireSecureOrigin(parsePublicOrigin(env.ONKAN_PUBLIC_ORIGIN), onkanEnv),
    // リバースプロキシの後ろでだけ有効にする。有効なときだけ X-Forwarded-For / X-Forwarded-Proto を
    // 信じる。無効なのに信じると、誰でもヘッダーを偽って回数制限を外せる。
    trustProxy: parseTrustProxy(env.ONKAN_TRUST_PROXY, onkanEnv),
    port: parsePort(env.PORT),
    bind: parseBind(env.ONKAN_BIND, onkanEnv),
    // 有効にすると Content-Security-Policy を Content-Security-Policy-Report-Only で送る（違反を止めずに
    // ブラウザのコンソールへ出すだけ）。本番で思わぬ違反が見つかったときに、コードを変えずに戻すための逃げ道。
    cspReportOnly: parseBoolean(env.ONKAN_CSP_REPORT_ONLY)
  };
}

module.exports = {
  ROOT_DIR,
  ENVIRONMENTS,
  parseBoolean,
  requireEnvironment,
  parsePublicOrigin,
  parseBind,
  parsePort,
  loadSettings
};
