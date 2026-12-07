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
class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

const MAX_BODY_BYTES = 2_000_000;

// 読めない JSON は 400、大きすぎる本文は 413（以前は例外のメッセージごと 500 で返していた）。
// 受け取った塊は Buffer のまま集めてから文字にする。塊の境目で日本語の 1 文字が割れても化けない。
function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, "PAYLOAD_TOO_LARGE", "request body is too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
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
  getDeviceId
};
