const { spawn } = require("node:child_process");
const path = require("node:path");
const { certPaths, ensureDevCert, getLanIpv4Addresses } = require("./ensure_dev_cert");

const ROOT_DIR = path.resolve(__dirname, "..");
const PORT = process.env.PORT || "8443";

// 検出専用 lab は開発 HTTPS 起動では既定で有効にする。明示指定があればそれを尊重する。
const PITCH_LAB_FLAG = process.env.ONKAN_ENABLE_PITCH_LAB ?? "true";
const PITCH_LAB_ENABLED = ["1", "true", "yes", "on"].includes(PITCH_LAB_FLAG.toLowerCase());

try {
  const cert = ensureDevCert();
  console.log("Onkan HTTPS dev server");
  console.log(`Local URL: https://localhost:${PORT}/`);
  const lanAddresses = getLanIpv4Addresses();
  if (lanAddresses.length) {
    console.log("LAN URLs:");
    lanAddresses.forEach((address) => console.log(`  https://${address}:${PORT}/`));
  }
  if (PITCH_LAB_ENABLED) {
    console.log("Pitch detection lab (development only, no login):");
    console.log(`  https://localhost:${PORT}/pitch-lab/`);
    lanAddresses.forEach((address) => console.log(`  https://${address}:${PORT}/pitch-lab/`));
  }
  console.log(`CA certificate for LAN devices: ${cert.caFile}`);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

// ONKAN_ENV の開発の既定は `npm run dev` と同じ config/development.env から入れる。サーバーは ONKAN_ENV が
// 無いと起動しない（server/settings.js）。--env-file はシェルにある値を上書きしない。
const DEV_ENV_FILE = path.join(ROOT_DIR, "config", "development.env");

const child = spawn(process.execPath, [`--env-file=${DEV_ENV_FILE}`, path.join(ROOT_DIR, "server", "server.js")], {
  cwd: ROOT_DIR,
  env: {
    ...process.env,
    ONKAN_HTTPS: "true",
    ONKAN_ENABLE_PITCH_LAB: PITCH_LAB_FLAG,
    ONKAN_CERT_FILE: certPaths.certFile,
    ONKAN_KEY_FILE: certPaths.keyFile,
    PORT
  },
  stdio: "inherit"
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
