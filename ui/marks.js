// 先生が楽譜に描くしるしと、練習カードに貼るシール。
//
// はなまるは「中心のうずまき」から一筆で外側の花びらへつながる。ペンを離さずに描かれる
// ことが本物らしさの芯なので、一本の path にして描き順どおりに伸ばす。

import { el } from "./notation.js";

/** はなまる。size は外径（px 相当のユーザー単位）。 */
export function hanamaru(size = 120, { petals = 7, animate = true } = {}) {
  const c = size / 2;
  const pts = [];
  // うずまき（内側から 2.3 周）
  const spiralTurns = 2.3;
  const r0 = size * 0.03;
  const r1 = size * 0.26;
  const n1 = 90;
  for (let i = 0; i <= n1; i += 1) {
    const t = i / n1;
    const a = -Math.PI / 2 + t * spiralTurns * Math.PI * 2;
    const r = r0 + (r1 - r0) * t;
    pts.push([c + r * Math.cos(a), c + r * Math.sin(a) * 0.96]);
  }
  // 花びら（外周を一周と少し）
  const startA = -Math.PI / 2 + spiralTurns * Math.PI * 2;
  const base = size * 0.34;
  const amp = size * 0.12;
  const n2 = 220;
  for (let i = 1; i <= n2; i += 1) {
    const t = i / n2;
    const a = startA + t * Math.PI * 2 * 1.06;
    const lobe = Math.abs(Math.sin(((a - startA) * petals) / 2));
    const grow = Math.min(1, t * 6);
    const r = r1 + (base + amp * Math.pow(lobe, 0.8) - r1) * grow;
    pts.push([c + r * Math.cos(a), c + r * Math.sin(a) * 0.96]);
  }
  const d = "M" + pts.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L");
  const path = el("path", { d, class: "hanamaru-path", pathLength: 1000 });
  const svg = el("svg", { viewBox: `0 0 ${size} ${size}`, class: `hanamaru${animate ? " draw" : ""}`, "aria-hidden": "true" }, [path]);
  return svg;
}

/** 「よくできました」などのゴム印。 */
export function stamp(text, tone = "vermilion") {
  const wrap = document.createElement("div");
  wrap.className = `rubber-stamp tone-${tone}`;
  wrap.textContent = text;
  return wrap;
}

// シール。練習の結果で 1 枚もらえる。音楽の記号をメダルにしたもの。
export const STICKERS = [
  { id: "gclef-gold", glyph: "\u{1D11E}", name: "金のト音記号", tone: "gold", rare: 3 },
  { id: "quarter-rose", glyph: "♩", name: "ばら色の四分音符", tone: "rose", rare: 1 },
  { id: "eighth-sky", glyph: "♪", name: "空色の八分音符", tone: "sky", rare: 1 },
  { id: "beam-mint", glyph: "♫", name: "ミントの連桁", tone: "mint", rare: 1 },
  { id: "sharp-violet", glyph: "♯", name: "すみれのシャープ", tone: "violet", rare: 2 },
  { id: "fermata-gold", glyph: "\u{1D110}", name: "金のフェルマータ", tone: "gold", rare: 3 },
  { id: "fclef-ink", glyph: "\u{1D122}", name: "墨のヘ音記号", tone: "ink", rare: 2 },
  { id: "half-lemon", glyph: "\u{1D15E}", name: "レモンの二分音符", tone: "lemon", rare: 1 },
  { id: "whole-pearl", glyph: "\u{1D15D}", name: "真珠の全音符", tone: "pearl", rare: 2 },
  { id: "segno-rose", glyph: "\u{1D10B}", name: "ばらのセーニョ", tone: "rose", rare: 2 },
  { id: "coda-sky", glyph: "\u{1D10C}", name: "空のコーダ", tone: "sky", rare: 2 },
  { id: "repeat-mint", glyph: "\u{1D107}", name: "ミントのくり返し", tone: "mint", rare: 1 }
];

export function stickerById(id) {
  return STICKERS.find((s) => s.id === id) || STICKERS[0];
}

/** シールを 1 枚描く。scallop（ギザギザ縁）は CSS の mask ではなく SVG で描く。 */
export function sticker(def, { size = 72, earned = true } = {}) {
  const wrap = document.createElement("div");
  wrap.className = `sticker tone-${def.tone}${earned ? "" : " locked"}`;
  wrap.style.setProperty("--size", `${size}px`);
  const n = 18;
  const pts = [];
  for (let i = 0; i < n * 2; i += 1) {
    const a = (i / (n * 2)) * Math.PI * 2;
    const r = i % 2 === 0 ? 50 : 46;
    pts.push(`${(50 + r * Math.cos(a)).toFixed(2)},${(50 + r * Math.sin(a)).toFixed(2)}`);
  }
  const svg = el("svg", { viewBox: "0 0 100 100", class: "sticker-edge", "aria-hidden": "true" }, [
    el("polygon", { points: pts.join(" "), class: "sticker-rim" }),
    el("circle", { cx: 50, cy: 50, r: 40, class: "sticker-face" }),
    el("circle", { cx: 50, cy: 50, r: 36, class: "sticker-ring" })
  ]);
  const glyph = document.createElement("span");
  glyph.className = "sticker-glyph";
  glyph.textContent = def.glyph;
  wrap.append(svg, glyph);
  wrap.title = earned ? def.name : "まだ";
  wrap.setAttribute("role", "img");
  wrap.setAttribute("aria-label", earned ? def.name : "まだもらっていないシール");
  return wrap;
}

/** 結果に応じてシールを 1 枚選ぶ。良い結果ほど珍しいシールが出やすい。 */
export function drawSticker(accuracy, owned) {
  const weight = (s) => {
    const rareBoost = accuracy >= 0.95 ? [0, 1, 2, 4] : accuracy >= 0.85 ? [0, 2, 2, 1] : [0, 4, 1, 0.2];
    const fresh = owned.includes(s.id) ? 0.35 : 1;
    return rareBoost[s.rare] * fresh;
  };
  const total = STICKERS.reduce((a, s) => a + weight(s), 0);
  let r = Math.random() * total;
  for (const s of STICKERS) {
    r -= weight(s);
    if (r <= 0) return s;
  }
  return STICKERS[1];
}
