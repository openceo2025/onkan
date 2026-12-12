// server.js と legacy-game.js が共有する HTTP の小道具。
// どちらからも require されるので、ここから他のサーバーモジュールを require しない（循環を作らない）。

const fs = require("node:fs/promises");

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

function sendError(res, statusCode, code, message, details = {}) {
  sendJson(res, statusCode, {
    error: {
      code,
      message,
      details
    }
  });
}

async function readJson(filePath) {
  const raw = await fs.readFile(filePath, "utf-8");
  return JSON.parse(raw);
}

async function writeJson(filePath, obj) {
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(obj, null, 2), "utf-8");
  await fs.rename(tmpPath, filePath);
}

// 入力の誤りなど、状態コードと理由が決まっている失敗。server.js の requestHandler がこの形のまま返す。
// それ以外の例外は 500 になり、development 以外ではメッセージを返さない。
// closeConnection が true なら、答えた後に接続を切る（読み残した本文を最後まで受け取らない）。
class HttpError extends Error {
  constructor(status, code, message, { closeConnection = false } = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.closeConnection = closeConnection;
  }
}

// API の本文の上限（計画書 WP-5）。画面が送るいちばん大きい本文は練習の結果（音ごとの記録つき）で、数 KB に
// 収まる。以前は 2MB まで受けていたので、誰でも 1 回で 2MB を読ませられた。webhook だけは呼ぶ側が上限を渡す。
const MAX_BODY_BYTES = 64 * 1024;

function tooLargeError() {
  return new HttpError(413, "PAYLOAD_TOO_LARGE", "request body is too large", { closeConnection: true });
}

// 上限を超えた本文でも、ここまでは読み捨ててから 413 を答える。送っている最中に接続を切ると、ブラウザや fetch は
// 413 を受け取れずに「つながらない」と読む（実測: 70KB の本文で fetch が ECONNRESET）。これより大きいものは
// 読まずに答えて接続を切る（読み捨てる分も、いくらでも受けるわけにはいかない）。
const DRAIN_LIMIT_BYTES = 1024 * 1024;

// 読めない JSON は 400、大きすぎる本文は 413（以前は例外のメッセージごと 500 で返していた）。
// 大きすぎるときは、DRAIN_LIMIT_BYTES までは読み捨ててから、それを超える（Content-Length で分かればその場で）
// なら読むのをやめて答え、どちらも答えた後に接続を切る（requestHandler が closeConnection を見る）。
// 受け取った塊は Buffer のまま集めてから文字にする。塊の境目で日本語の 1 文字が割れても化けない。
function parseBody(req, { maxBytes = MAX_BODY_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > Math.max(maxBytes, DRAIN_LIMIT_BYTES)) {
      req.pause();
      reject(tooLargeError());
      return;
    }
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (tooLarge) {
        // 読み捨てている。上限を超えたら、もう待たずに答える。
        if (size > DRAIN_LIMIT_BYTES) {
          req.pause();
          reject(tooLargeError());
        }
        return;
      }
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (size > DRAIN_LIMIT_BYTES) {
          req.pause();
          reject(tooLargeError());
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(tooLargeError());
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new HttpError(400, "INVALID_JSON", "request body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function getDeviceId(req) {
  const value = req.headers["x-device-id"];
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return "anonymous";
}

module.exports = {
  HttpError,
  sendJson,
  sendError,
  readJson,
  writeJson,
  parseBody,
  MAX_BODY_BYTES,
  getDeviceId
};
