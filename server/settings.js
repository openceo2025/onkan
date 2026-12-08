// サーバー（server/server.js）と運営者の道具（scripts/admin.js）が共有する設定の読み方。
// どちらも同じ DB を開き、同じ公開 URL を使うので、既定値と検査をここ 1 か所で決める。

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

function loadSettings(env = process.env, { unsetHint } = {}) {
  const onkanEnv = requireEnvironment(env.ONKAN_ENV, unsetHint);
  return {
    env: onkanEnv,
    // 先生・生徒・宿題・練習結果・エラー報告・セッションの保存先（SQLite）。
    dbPath: env.ONKAN_DB_PATH || path.join(ROOT_DIR, "data", "runtime", `onkan.${onkanEnv}.local.sqlite`),
    publicOrigin: parsePublicOrigin(env.ONKAN_PUBLIC_ORIGIN),
    // リバースプロキシの後ろでだけ有効にする。有効なときだけ X-Forwarded-For / X-Forwarded-Proto を
    // 信じる。無効なのに信じると、誰でもヘッダーを偽って回数制限を外せる。
    trustProxy: parseBoolean(env.ONKAN_TRUST_PROXY),
    port: Number(env.PORT || 8080)
  };
}

module.exports = {
  ROOT_DIR,
  ENVIRONMENTS,
  parseBoolean,
  requireEnvironment,
  parsePublicOrigin,
  loadSettings
};
