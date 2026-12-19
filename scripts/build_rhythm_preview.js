"use strict";

// サーバー用の CSS と JS をひとつの HTML へ。ゲームの別実装は作らない。
// 外へアクセスしない CSP を埋め込み、file: でも相対パスのモジュール読込を必要としない。
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MODULES = ["ui/rhythm-catalog.js", "ui/rhythm-library.js", "ui/rhythm-score.js", "ui/rhythm-audio.js", "ui/rhythm.js"];
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

function buildRhythmPreview() {
  const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
  const css = read("rhythm.css");
  const script = MODULES.map((file) => read(file)
    .replace(/^import .*? from "\.\/rhythm-[\w-]+\.js";$/gm, "")
    .replace(/^export (?=const|function)/gm, "")).join("\n");
  if (/<\/script/i.test(script) || /<\/style/i.test(css) || /^(?:import|export)\s/m.test(script)) {
    throw new Error("Cannot inline arcade assets");
  }
  const html = read("rhythm.html");
  return html.replace('<html lang="ja">', '<html lang="ja" data-portable>')
    .replace('<meta charset="utf-8">', '<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="' + CSP + '">')
    .replace('<link rel="stylesheet" href="./rhythm.css">', () => '<style>\n' + css + '</style>')
    .replace('<script type="module" src="./ui/rhythm.js"></script>', () => '<script defer type="module">\n' + script + '</script>')
    .replace('id="notebook-link" class="edition" href="./"', 'id="notebook-link" class="edition" hidden');
}

if (require.main === module) {
  const target = path.resolve(process.argv[2] || path.join(ROOT, "dist", "Onkan-Arcade.html"));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, buildRhythmPreview());
  console.log(target);
}

module.exports = { buildRhythmPreview };
