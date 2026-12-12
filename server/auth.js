// 認証に使う暗号の小道具（計画書 D3）。DB にも HTTP にも触らない。
// server/db.js（マイグレーションで既存の生徒に参加コードを付ける）からも読むので、ここから
// 他のサーバーモジュールを require しない（循環を作らない）。

const crypto = require("node:crypto");

// ---------------------------------------------------------------------------
// パスワード（先生）
// ---------------------------------------------------------------------------

const PASSWORD_MIN_LENGTH = 10;
// scrypt は長い入力でも重くはならないが、際限なく受けない。
const PASSWORD_MAX_LENGTH = 1024;
const EMAIL_MAX_LENGTH = 254;

// N = 2^15, r = 8 は 1 回およそ 32MiB・数十 ms。パラメータはハッシュ文字列に一緒に保存するので、
// 後から強くしても既存のハッシュはそのまま照合でき、次のログインで新しいパラメータへ掛け直す。
const SCRYPT_PARAMS = Object.freeze({ N: 2 ** 15, r: 8, p: 1 });
const SCRYPT_KEY_BYTES = 32;
const SCRYPT_SALT_BYTES = 16;

function scryptMaxmem({ N, r }) {
  // 128 * N * r が既定の上限（32MiB）とちょうど同じになり、実装によっては超えたと判定されるので余裕を持たせる。
  return Math.max(64 * 1024 * 1024, 256 * N * r);
}

function scrypt(password, salt, keyBytes, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keyBytes, { ...params, maxmem: scryptMaxmem(params) }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

// 文字数はコードポイントで数える（絵文字や結合しない漢字を 1 文字とする）。文字種の規則は課さない。
function isAcceptablePassword(password) {
  return typeof password === "string"
    && password.length <= PASSWORD_MAX_LENGTH
    && [...password].length >= PASSWORD_MIN_LENGTH;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT_SALT_BYTES);
  const key = await scrypt(password, salt, SCRYPT_KEY_BYTES, SCRYPT_PARAMS);
  return ["scrypt", SCRYPT_PARAMS.N, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

function parsePasswordHash(stored) {
  if (typeof stored !== "string") return null;
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || N < 2 ** 10 || N > 2 ** 20 || (N & (N - 1)) !== 0) return null;
  if (!Number.isInteger(r) || r < 1 || r > 32 || !Number.isInteger(p) || p < 1 || p > 16) return null;
  const salt = Buffer.from(parts[4], "base64url");
  const key = Buffer.from(parts[5], "base64url");
  if (salt.length < 16 || key.length < 16) return null;
  return { params: { N, r, p }, salt, key };
}

// 存在しないメールアドレス・パスワードを決めていない先生にも、同じだけ計算してから断る。
// 計算を省くと、応答の速さでメールアドレスが登録済みかどうかが分かる。
const DUMMY_SALT = crypto.randomBytes(SCRYPT_SALT_BYTES);

async function verifyPassword(password, stored) {
  const parsed = parsePasswordHash(stored);
  if (!parsed) {
    await scrypt(password, DUMMY_SALT, SCRYPT_KEY_BYTES, SCRYPT_PARAMS);
    return { ok: false, needsRehash: false };
  }
  const key = await scrypt(password, parsed.salt, parsed.key.length, parsed.params);
  const ok = crypto.timingSafeEqual(key, parsed.key);
  const current = parsed.params.N === SCRYPT_PARAMS.N
    && parsed.params.r === SCRYPT_PARAMS.r
    && parsed.params.p === SCRYPT_PARAMS.p
    && parsed.key.length === SCRYPT_KEY_BYTES;
  return { ok, needsRehash: ok && !current };
}

// ---------------------------------------------------------------------------
// セッションと設定用リンクのトークン
// ---------------------------------------------------------------------------

// 32 バイトの乱数を base64url にすると 43 文字。DB には SHA-256 だけを持つ（DB が漏れても、
// その値からクッキーや設定用リンクを作れない）。
const SECRET_TOKEN_BYTES = 32;
const SECRET_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function newSecretToken() {
  return crypto.randomBytes(SECRET_TOKEN_BYTES).toString("base64url");
}

function isSecretTokenShaped(value) {
  return typeof value === "string" && SECRET_TOKEN_PATTERN.test(value);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

// 設定用リンク（初回のパスワード設定と再設定）の有効期間。
const SETUP_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 参加コード（生徒）
// ---------------------------------------------------------------------------

// 紛らわしい文字（0/O、1/I/l）を除いた英大文字と数字の 32 文字。32 = 2^5 なので、乱数 1 バイトの
// 下位 5 ビットで偏りなく選べる（剰余の偏りが出ない）。10 文字で 50 ビット。
// 小文字を使わないのは、手で打つ欄（ようこそ画面）で大文字小文字を区別させないため。
const JOIN_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const JOIN_CODE_LENGTH = 10;
const JOIN_CODE_PATTERN = new RegExp(`^[${JOIN_CODE_ALPHABET}]{${JOIN_CODE_LENGTH}}$`);

function generateJoinCode() {
  const bytes = crypto.randomBytes(JOIN_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) code += JOIN_CODE_ALPHABET[byte & 31];
  return code;
}

// 手で打ったコードを受け付ける形へ揃える。全角（IME の入力のまま）、小文字、空白、区切りの
// ハイフンは許す。形が合わなければ空文字を返す（DB を引かずに断る）。
function normalizeJoinCode(input) {
  if (typeof input !== "string" || input.length > 64) return "";
  const code = input.normalize("NFKC").replace(/[\s-]/g, "").toUpperCase();
  return JOIN_CODE_PATTERN.test(code) ? code : "";
}

module.exports = {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  EMAIL_MAX_LENGTH,
  SCRYPT_PARAMS,
  isAcceptablePassword,
  hashPassword,
  verifyPassword,
  newSecretToken,
  isSecretTokenShaped,
  hashToken,
  SETUP_TOKEN_TTL_MS,
  JOIN_CODE_ALPHABET,
  JOIN_CODE_LENGTH,
  JOIN_CODE_PATTERN,
  generateJoinCode,
  normalizeJoinCode
};
