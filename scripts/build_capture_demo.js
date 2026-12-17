"use strict";
// Optional offline preview. No HTTP server, permissions, recording, or remote assets.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
if (!process.argv[2]) throw new Error("Usage: node scripts/build_capture_demo.js PATH_TO_OUTPUT.html");
const old = execFileSync("git", ["show", "b953ced54b4f747cb4122f9d20d84c5c0b32c644:pitch-engine.js"], { cwd: root, encoding: "utf8" });
const current = fs.readFileSync(path.join(root, "pitch-engine.js"), "utf8");
const pack = (src, name) => "<script>\n" + src.replace(/<\/script/gi, "<\\/script") +
  "\nconst " + name + " = window.OnkanPitchEngine;\n</script>";
const template = fs.readFileSync(path.join(__dirname, "pitch-demo/compare.html"), "utf8");
fs.writeFileSync(path.resolve(process.argv[2]), template.replace("<!-- ENGINES -->", () => pack(old, "oldEngine") + "\n" + pack(current, "currentEngine")));
