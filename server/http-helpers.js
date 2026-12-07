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

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 2_000_000) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON body"));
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
  sendJson,
  sendError,
  readJson,
  writeJson,
  parseBody,
  getDeviceId
};
