const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const CERT_DIR = path.join(ROOT_DIR, ".certs");
const CA_KEY_FILE = path.join(CERT_DIR, "onkan-dev-ca-key.pem");
const CA_CERT_FILE = path.join(CERT_DIR, "onkan-dev-ca.pem");
const CA_CRT_FILE = path.join(CERT_DIR, "onkan-dev-ca.crt");
const SERVER_KEY_FILE = path.join(CERT_DIR, "onkan-dev-key.pem");
const SERVER_CERT_FILE = path.join(CERT_DIR, "onkan-dev-cert.pem");
const SERVER_CSR_FILE = path.join(CERT_DIR, "onkan-dev.csr");
const SERVER_EXT_FILE = path.join(CERT_DIR, "onkan-dev.ext");
const OPENSSL_CONFIG_FILE = path.join(CERT_DIR, "openssl.cnf");
const MANIFEST_FILE = path.join(CERT_DIR, "onkan-dev-cert.json");

function getLanIpv4Addresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  Object.values(interfaces).forEach((entries) => {
    (entries || []).forEach((entry) => {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) {
        addresses.push(entry.address);
      }
    });
  });
  return [...new Set(addresses)].sort();
}

function getSubjectAltNames() {
  return [
    "DNS:localhost",
    "IP:127.0.0.1",
    ...getLanIpv4Addresses().map((address) => `IP:${address}`)
  ];
}

function hasFreshServerCertificate(sans) {
  if (!fs.existsSync(CA_CERT_FILE) || !fs.existsSync(SERVER_CERT_FILE) || !fs.existsSync(SERVER_KEY_FILE)) {
    return false;
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, "utf-8"));
    return JSON.stringify(manifest.subject_alt_names) === JSON.stringify(sans);
  } catch {
    return false;
  }
}

function runOpenSsl(args) {
  const result = spawnSync("openssl", args, {
    cwd: ROOT_DIR,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error) {
    throw new Error(`OpenSSL を実行できません: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`OpenSSL が失敗しました:\n${result.stderr || result.stdout}`);
  }
}

function writeOpenSslConfig() {
  fs.writeFileSync(
    OPENSSL_CONFIG_FILE,
    [
      "[req]",
      "distinguished_name=req_distinguished_name",
      "prompt=no",
      "",
      "[req_distinguished_name]",
      "CN=Onkan Local Dev",
      ""
    ].join("\n"),
    "utf-8"
  );
}

function ensureCaCertificate(force) {
  if (!force && fs.existsSync(CA_KEY_FILE) && fs.existsSync(CA_CERT_FILE)) return;
  runOpenSsl([
    "req",
    "-config",
    OPENSSL_CONFIG_FILE,
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-sha256",
    "-days",
    "3650",
    "-keyout",
    CA_KEY_FILE,
    "-out",
    CA_CERT_FILE,
    "-subj",
    "/CN=Onkan Local Dev CA",
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign"
  ]);
  fs.copyFileSync(CA_CERT_FILE, CA_CRT_FILE);
}

function writeServerExtensions(sans) {
  fs.writeFileSync(
    SERVER_EXT_FILE,
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      `subjectAltName=${sans.join(",")}`,
      ""
    ].join("\n"),
    "utf-8"
  );
}

function ensureDevCert(options = {}) {
  const force = Boolean(options.force);
  const sans = getSubjectAltNames();
  fs.mkdirSync(CERT_DIR, { recursive: true });
  writeOpenSslConfig();

  if (!force && hasFreshServerCertificate(sans)) {
    return {
      certFile: SERVER_CERT_FILE,
      keyFile: SERVER_KEY_FILE,
      caFile: CA_CRT_FILE,
      lanUrls: getLanIpv4Addresses().map((address) => `https://${address}:8443/`)
    };
  }

  ensureCaCertificate(force);
  writeServerExtensions(sans);
  runOpenSsl([
    "req",
    "-config",
    OPENSSL_CONFIG_FILE,
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    SERVER_KEY_FILE,
    "-out",
    SERVER_CSR_FILE,
    "-subj",
    "/CN=Onkan Local Dev"
  ]);
  runOpenSsl([
    "x509",
    "-req",
    "-in",
    SERVER_CSR_FILE,
    "-CA",
    CA_CERT_FILE,
    "-CAkey",
    CA_KEY_FILE,
    "-CAcreateserial",
    "-out",
    SERVER_CERT_FILE,
    "-days",
    "825",
    "-sha256",
    "-extfile",
    SERVER_EXT_FILE
  ]);
  fs.writeFileSync(
    MANIFEST_FILE,
    JSON.stringify({
      generated_at: new Date().toISOString(),
      subject_alt_names: sans
    }, null, 2),
    "utf-8"
  );

  return {
    certFile: SERVER_CERT_FILE,
    keyFile: SERVER_KEY_FILE,
    caFile: CA_CRT_FILE,
    lanUrls: getLanIpv4Addresses().map((address) => `https://${address}:8443/`)
  };
}

if (require.main === module) {
  try {
    const result = ensureDevCert({ force: process.argv.includes("--force") });
    console.log(`Dev certificate ready: ${result.certFile}`);
    console.log(`Trust this CA on LAN devices if the browser blocks the certificate: ${result.caFile}`);
    if (result.lanUrls.length) {
      console.log("LAN URLs:");
      result.lanUrls.forEach((url) => console.log(`  ${url}`));
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = {
  certPaths: {
    certFile: SERVER_CERT_FILE,
    keyFile: SERVER_KEY_FILE,
    caFile: CA_CRT_FILE
  },
  ensureDevCert,
  getLanIpv4Addresses
};
