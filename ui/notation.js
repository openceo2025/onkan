// 譜面の彫版。紙の楽譜と同じ約束事で描く。
//
// 単位はすべて「譜線の間隔 (staff space)」で考え、SVG では 1 間 = S ユーザー単位にする。
// 太さや長さは SMuFL の推奨値に寄せてある（譜線 0.13 / 符幹 0.12 / 加線 0.16 間、
// 符幹の長さ 3.5 間、符頭の幅 1.18 間）。音符を記号として軽く扱わないための最低限である。

const SVG_NS = "http://www.w3.org/2000/svg";
export const S = 10;

const LINE_W = 0.13 * S;
const STEM_W = 0.12 * S;
const LEDGER_W = 0.16 * S;
const STEM_LEN = 3.5 * S;
const HEAD_RX = 0.64 * S;
const HEAD_RY = 0.44 * S;
const HEAD_ROT = -20;
const HEAD_HALF = 0.59 * S; // 回転後の符頭の半幅（符幹の取り付け位置）

const LETTERS = ["C", "D", "E", "F", "G", "A", "B"];

export function parseNote(note) {
  const m = /^([A-G])(#?)(-?\d)$/.exec(note);
  if (!m) throw new Error(`bad note ${note}`);
  return { letter: m[1], sharp: m[2] === "#", octave: Number(m[3]) };
}

/** 下第1線（E4）を 0 とした五線上の段。線と間を 1 ずつ数える。 */
export function stepOf(note) {
  const { letter, octave } = parseNote(note);
  return octave * 7 + LETTERS.indexOf(letter) - (4 * 7 + 2);
}

export function el(tag, attrs, children) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  if (children) for (const c of children) if (c) node.appendChild(c);
  return node;
}

/** 回転した楕円を 2 本の円弧で描く。evenodd で中抜きの符頭にも使う。 */
function ellipsePath(cx, cy, rx, ry, rot) {
  const a = (rot * Math.PI) / 180;
  const dx = rx * Math.cos(a);
  const dy = rx * Math.sin(a);
  const p1 = `${(cx - dx).toFixed(3)} ${(cy - dy).toFixed(3)}`;
  const p2 = `${(cx + dx).toFixed(3)} ${(cy + dy).toFixed(3)}`;
  return `M${p1}A${rx} ${ry} ${rot} 1 0 ${p2}A${rx} ${ry} ${rot} 1 0 ${p1}Z`;
}

/** シャープ。2 本の縦線と、右上がりの太い横棒 2 本。 */
function sharpPath(cx, cy) {
  const u = S;
  const t = 0.16 * u; // 縦線
  const b = 0.44 * u; // 横棒の太さ
  const w = 0.62 * u; // 横棒の半幅
  const rise = 0.28 * u;
  const parts = [];
  const v = (x, y0, y1) => `M${cx + x - t / 2} ${cy + y0}h${t}v${y1 - y0}h${-t}Z`;
  parts.push(v(-0.24 * u, -1.25 * u, 1.45 * u));
  parts.push(v(0.24 * u, -1.45 * u, 1.25 * u));
  const bar = (yc) =>
    `M${cx - w} ${cy + yc + rise / 2 - b / 2}L${cx + w} ${cy + yc - rise / 2 - b / 2}` +
    `L${cx + w} ${cy + yc - rise / 2 + b / 2}L${cx - w} ${cy + yc + rise / 2 + b / 2}Z`;
  parts.push(bar(-0.5 * u));
  parts.push(bar(0.5 * u));
  return parts.join("");
}

/**
 * 五線の一段を描く。
 *
 * items: [{ note, kind: "quarter" | "whole" }]
 * options:
 *   clef: true      ト音記号
 *   time: "4/4"     拍子記号（最初の段だけに書く）
 *   barline: "single" | "final" | "none"
 *   spacing: 音符どうしの間隔（間）
 */
export function engrave(items, options = {}) {
  const opts = { clef: true, time: null, barline: "single", spacing: 4.6, padRight: 1.6, ...options };
  const top = 4.5 * S; // 第5線の y。上に加線と記号の余白を取る
  const bottomLine = top + 4 * S;
  const yOfStep = (step) => bottomLine - (step * S) / 2;

  let x = 0.8 * S;
  const staffStart = 0;
  const group = el("g", { class: "score-ink" });
  const glyphs = el("g", { class: "score-glyphs" });

  if (opts.clef) {
    // ト音記号のうずまきの中心を G 線（下から 2 本目）に合わせる。Noto Music の gClef は
    // 基準線から上へ 5.3 間・下へ 1.7 間あるので、0.92 間下げると SMuFL（Bravura）と同じ
    // 「上へ 4.4 間・下へ 2.6 間」になる（実測、font-size = 4 間）。
    glyphs.appendChild(el("text", {
      x: x - 0.1 * S, y: yOfStep(2) + 0.92 * S, class: "glyph clef", "font-size": 4 * S
    }, [document.createTextNode("\u{1D11E}")]));
    x += 3.4 * S;
  }
  if (opts.time) {
    const [n, d] = opts.time.split("/");
    const tx = x + 0.9 * S;
    glyphs.appendChild(el("text", { x: tx, y: yOfStep(6), class: "glyph time", "font-size": 2.2 * S, "text-anchor": "middle", "dominant-baseline": "central" }, [document.createTextNode(n)]));
    glyphs.appendChild(el("text", { x: tx, y: yOfStep(2), class: "glyph time", "font-size": 2.2 * S, "text-anchor": "middle", "dominant-baseline": "central" }, [document.createTextNode(d)]));
    x += 2.6 * S;
  }

  x += 1.2 * S;
  const noteNodes = [];
  items.forEach((item, index) => {
    const { sharp } = parseNote(item.note);
    if (sharp) x += 1.0 * S;
    const cx = x + HEAD_HALF;
    const step = stepOf(item.note);
    const cy = yOfStep(step);
    const g = el("g", { class: "note", "data-index": index, "data-note": item.note });

    // 読む位置の目印（背景の帯）。状態に応じて CSS で出し入れする。
    g.appendChild(el("rect", {
      class: "note-focus", x: cx - 1.25 * S, y: top - 2.4 * S, width: 2.5 * S, height: 8.8 * S, rx: 1.25 * S
    }));

    // 加線
    const ledgers = [];
    for (let s = -2; s >= step; s -= 2) ledgers.push(s);
    for (let s = 10; s <= step; s += 2) ledgers.push(s);
    for (const s of ledgers) {
      const w = (item.kind === "whole" ? 1.0 : 0.82) * S;
      g.appendChild(el("rect", { class: "ledger", x: cx - w - 0.1 * S, y: yOfStep(s) - LEDGER_W / 2, width: 2 * w + 0.2 * S, height: LEDGER_W }));
    }
    if (sharp) g.appendChild(el("path", { class: "accidental", d: sharpPath(cx - 1.75 * S, cy) }));

    if (item.kind === "whole") {
      g.appendChild(el("path", {
        class: "head", "fill-rule": "evenodd",
        d: ellipsePath(cx, cy, 0.78 * S, 0.5 * S, 0) + ellipsePath(cx, cy, 0.36 * S, 0.27 * S, 58)
      }));
    } else {
      g.appendChild(el("path", { class: "head", d: ellipsePath(cx, cy, HEAD_RX, HEAD_RY, HEAD_ROT) }));
      // 第3線（B4）以上は下向き、それより下は上向き。
      if (step >= 4) {
        g.appendChild(el("rect", { class: "stem", x: cx - HEAD_HALF, y: cy + 0.15 * S, width: STEM_W, height: STEM_LEN }));
      } else {
        g.appendChild(el("rect", { class: "stem", x: cx + HEAD_HALF - STEM_W, y: cy - STEM_LEN, width: STEM_W, height: STEM_LEN - 0.15 * S }));
      }
    }
    g.appendChild(el("g", { class: "marks" }));
    noteNodes.push({ g, cx, cy, step, note: item.note });
    group.appendChild(g);
    x += opts.spacing * S;
  });

  x += opts.padRight * S - opts.spacing * S + 1.6 * S;
  const staffEnd = x;
  const lines = el("g", { class: "staff-lines" });
  for (let i = 0; i < 5; i += 1) {
    lines.appendChild(el("rect", { x: staffStart, y: top + i * S - LINE_W / 2, width: staffEnd - staffStart, height: LINE_W }));
  }
  if (opts.barline !== "none") {
    if (opts.barline === "final") {
      lines.appendChild(el("rect", { x: staffEnd - 1.0 * S, y: top - LINE_W / 2, width: 0.16 * S, height: 4 * S + LINE_W }));
      lines.appendChild(el("rect", { x: staffEnd - 0.5 * S, y: top - LINE_W / 2, width: 0.5 * S, height: 4 * S + LINE_W }));
    } else {
      lines.appendChild(el("rect", { x: staffEnd - 0.16 * S, y: top - LINE_W / 2, width: 0.16 * S, height: 4 * S + LINE_W }));
    }
  }

  const height = top + 4 * S + 4.5 * S;
  const svg = el("svg", {
    viewBox: `${-0.2 * S} 0 ${staffEnd + 0.4 * S} ${height}`,
    class: "score-svg",
    role: "img",
    "aria-label": `譜表: ${items.map((i) => i.note).join(" ")}`
  }, [lines, glyphs, group]);
  // space を渡すと 1 間の大きさ（px）で描く。譜例は器に合わせて伸ばさず、紙の上の大きさを保つ。
  if (opts.space) applySpace(svg, staffEnd, opts.space);
  return { svg, notes: noteNodes, yOfStep, top, bottomLine, width: staffEnd, height };
}

/** space（1 間の px）を SVG の幅へ写す。engrave / engraveBars / fitScore が同じ式を使う。 */
function applySpace(svg, staffEnd, space) {
  svg.classList.add("fixed");
  svg.style.width = `${((staffEnd + 0.6 * S) * space) / S}px`;
}

/**
 * 彫った譜面を、box（{ width, height } px）に収まる最も大きい space で置き直す。
 * 描き直さずに SVG の幅だけを変えるので、赤ペンの丸・薄く書いた音符・いま読む音符はそのまま残る。
 * 1 間は maxSpace（px）を超えない。戻り値は画面上の 1 間の px。
 *
 * 高さは viewBox の縦横比から決まる（space を渡したときと同じ）。器の幅いっぱいに伸ばす
 * 作り（width: 100%）は幅の広い画面ほど背が高くなり、鍵盤が画面の外へ落ちるので使わない。
 */
export function fitScore(score, box, maxSpace = Infinity) {
  const viewWidth = score.width + 0.4 * S;
  const pxPerSpace = (score.width + 0.6 * S) / S; // space を 1px 増やしたときの SVG の幅（px）
  let space = Math.min(
    box.width / pxPerSpace,
    (box.height * viewWidth) / (pxPerSpace * score.height),
    (maxSpace * viewWidth) / (pxPerSpace * S)
  );
  space = Math.max(1, Math.floor(space * 100) / 100);
  applySpace(score.svg, score.width, space);
  return (pxPerSpace * space * S) / viewWidth;
}

/** 弾かれた音を、同じ段の隣に薄く書き添える（どこを読み違えたかを見せるため）。 */
export function ghostHead(score, index, playedNote) {
  const target = score.notes[index];
  if (!target) return null;
  const step = stepOf(playedNote);
  const cx = target.cx + 1.7 * S;
  const cy = score.yOfStep(step);
  const g = el("g", { class: "ghost" });
  for (let s = -2; s >= step; s -= 2) {
    g.appendChild(el("rect", { class: "ledger", x: cx - 0.92 * S, y: score.yOfStep(s) - LEDGER_W / 2, width: 1.84 * S, height: LEDGER_W }));
  }
  for (let s = 10; s <= step; s += 2) {
    g.appendChild(el("rect", { class: "ledger", x: cx - 0.92 * S, y: score.yOfStep(s) - LEDGER_W / 2, width: 1.84 * S, height: LEDGER_W }));
  }
  if (parseNote(playedNote).sharp) g.appendChild(el("path", { class: "accidental", d: sharpPath(cx - 1.5 * S, cy) }));
  g.appendChild(el("path", { class: "head", d: ellipsePath(cx, cy, HEAD_RX, HEAD_RY, HEAD_ROT) }));
  target.g.querySelector(".marks").appendChild(g);
  return g;
}

/** 先生の赤ペンの丸。正解の音符を囲む。stroke-dashoffset で描き順を見せる。 */
export function redCircle(score, index) {
  const t = score.notes[index];
  const r = 1.25 * S;
  // 少し歪んだ手描きの丸。始点と終点を重ねて、ペンを離す位置を上に置く。
  const pts = [];
  const turns = 1.12;
  for (let i = 0; i <= 44; i += 1) {
    const a = -Math.PI / 2 - 0.35 + (i / 44) * turns * Math.PI * 2;
    const rr = r * (1 + 0.06 * Math.sin(a * 2 + 0.7));
    pts.push(`${(t.cx + rr * Math.cos(a) * 1.05).toFixed(2)} ${(t.cy + rr * Math.sin(a) * 0.95).toFixed(2)}`);
  }
  const path = el("path", { class: "pen-circle", d: `M${pts.join("L")}`, pathLength: 100 });
  t.g.querySelector(".marks").appendChild(path);
  return path;
}

/** 読み違えの印。符頭の右上に小さなレ点を入れる。 */
export function redTick(score, index) {
  const t = score.notes[index];
  const x = t.cx + 0.3 * S;
  const y = score.top - 1.4 * S;
  const path = el("path", { class: "pen-tick", d: `M${x} ${y}l${0.5 * S} ${0.7 * S}l${1.3 * S} ${-1.6 * S}`, pathLength: 100 });
  t.g.querySelector(".marks").appendChild(path);
  return path;
}

// ---------------------------------------------------------------------------
// 曲の譜面。長さの違う音符・休符・付点・連桁・臨時記号・調号・小節線を描く。
// ---------------------------------------------------------------------------

const DURATION_BEATS = { w: 4, "h.": 3, h: 2, "q.": 1.5, q: 1, "e.": 0.75, e: 0.5, s: 0.25 };
const KEY_SHARPS = { C: [], G: ["F"], D: ["F", "C"] };
const KEY_SHARP_STEPS = { F: 8, C: 5 }; // ト音記号の調号の位置（第5線の F、第3間の C）
const BEAM_T = 0.5 * S;
const BEAM_GAP = 0.75 * S;

/** ナチュラル。左の縦線は上へ、右の縦線は下へ伸び、2 本の横棒は右上がり。 */
function naturalPath(cx, cy) {
  const t = 0.15 * S;
  const b = 0.38 * S;
  const w = 0.3 * S;
  const rise = 0.22 * S;
  const v = (x, y0, y1) => `M${cx + x - t / 2} ${cy + y0}h${t}v${y1 - y0}h${-t}Z`;
  const bar = (yc) =>
    `M${cx - w} ${cy + yc + rise / 2 - b / 2}L${cx + w} ${cy + yc - rise / 2 - b / 2}` +
    `L${cx + w} ${cy + yc - rise / 2 + b / 2}L${cx - w} ${cy + yc + rise / 2 + b / 2}Z`;
  return v(-w + t / 2, -1.4 * S, 0.62 * S) + v(w - t / 2, -0.62 * S, 1.4 * S) + bar(-0.42 * S) + bar(0.42 * S);
}

/** 符尾（旗）。符幹の先から右へ垂れる。down なら上へ反る。 */
function flagPath(x, y, down) {
  const k = down ? -1 : 1;
  return `M${x} ${y}` +
    `C${x + 0.05 * S} ${y + k * 1.0 * S} ${x + 1.25 * S} ${y + k * 1.3 * S} ${x + 1.0 * S} ${y + k * 2.9 * S}` +
    `C${x + 0.95 * S} ${y + k * 1.9 * S} ${x + 0.35 * S} ${y + k * 1.55 * S} ${x} ${y + k * 1.35 * S}Z`;
}

/** 音価に応じた横の間隔。長い音ほど広いが、比例ではなく平方根で伸ばす（版下の慣習）。 */
function advanceOf(beats) {
  return (1.9 + 2.5 * Math.sqrt(beats)) * S;
}

/**
 * 小節の並びを一段に彫る。
 *
 * bars: [[{ note, dur } | { rest: true, dur }]]   dur は w / h / h. / q / q. / e / e. / s
 * options:
 *   clef, time（書く拍子。null なら書かない）, meter（連桁の単位を決める拍子）,
 *   key: "C" | "G", final: 最後の小節線を終止線にする, space: 1 間の px
 */
export function engraveBars(bars, options = {}) {
  const opts = { clef: true, time: null, meter: null, key: "C", final: false, space: null, ...options };
  const top = 4.5 * S;
  const bottomLine = top + 4 * S;
  const yOfStep = (step) => bottomLine - (step * S) / 2;
  const keySharps = KEY_SHARPS[opts.key] || [];
  const [tn, td] = (opts.meter || opts.time || "4/4").split("/").map(Number);
  // 連桁は x/4 なら四分音符 1 拍ごと、x/8 なら小節ごとにまとめる。
  const beamUnit = td === 8 ? (tn * 4) / td : 1;

  const lines = el("g", { class: "staff-lines" });
  const glyphs = el("g", { class: "score-glyphs" });
  const group = el("g", { class: "score-ink" });
  const beams = el("g", { class: "beams" });
  let x = 0.8 * S;

  if (opts.clef) {
    glyphs.appendChild(el("text", {
      x: x - 0.1 * S, y: yOfStep(2) + 0.92 * S, class: "glyph clef", "font-size": 4 * S
    }, [document.createTextNode("\u{1D11E}")]));
    x += 3.4 * S;
  }
  if (keySharps.length) {
    x += 0.2 * S;
    for (const letter of keySharps) {
      glyphs.appendChild(el("path", { class: "accidental key", d: sharpPath(x + 0.6 * S, yOfStep(KEY_SHARP_STEPS[letter])) }));
      x += 1.3 * S;
    }
    x += 0.3 * S;
  }
  if (opts.time) {
    const tx = x + 0.9 * S;
    const [n, d] = opts.time.split("/");
    glyphs.appendChild(el("text", { x: tx, y: yOfStep(6), class: "glyph time", "font-size": 2.2 * S, "text-anchor": "middle", "dominant-baseline": "central" }, [document.createTextNode(n)]));
    glyphs.appendChild(el("text", { x: tx, y: yOfStep(2), class: "glyph time", "font-size": 2.2 * S, "text-anchor": "middle", "dominant-baseline": "central" }, [document.createTextNode(d)]));
    x += 2.6 * S;
  }

  const noteNodes = [];
  const barlineXs = [];
  for (const bar of bars) {
    x += 1.5 * S;
    const altered = new Map(); // この小節で臨時記号が付いた音（文字 + オクターブ → ♯ か）
    let beat = 0;
    const placed = [];
    let lastRight = x;
    for (const item of bar) {
      const beats = DURATION_BEATS[item.dur] || 1;
      const base = item.dur.replace(".", "");
      const dotted = item.dur.endsWith(".");
      if (item.rest) {
        const cx = x + HEAD_HALF;
        const cy = yOfStep(4);
        const g = el("g", { class: "rest" });
        // 休符は Noto Music の字形を使う。字形の墨の範囲は実測（font-size = 4 間で、四分休符は
        // 基準線の上 0.6〜3.6 間、八分は 1.2〜2.9 間、十六分は 0.7〜3.4 間。左端から 0.2 間）。
        // 四分休符は中央の線に中心を、八分・十六分は上端を第4線に合わせる。
        const restGlyph = { q: ["𝄽", cy + 2.1 * S, 0.7], e: ["𝄾", yOfStep(6) + 2.9 * S, 0.7], s: ["𝄿", yOfStep(6) + 3.4 * S, 0.8] }[base];
        if (restGlyph) {
          g.appendChild(el("text", { x: cx - restGlyph[2] * S, y: restGlyph[1], class: "glyph rest-glyph", "font-size": 4 * S }, [document.createTextNode(restGlyph[0])]));
        } else if (base === "h") g.appendChild(el("rect", { class: "rest-glyph", x: cx - 0.6 * S, y: yOfStep(4) - 0.5 * S, width: 1.2 * S, height: 0.5 * S }));
        else g.appendChild(el("rect", { class: "rest-glyph", x: cx - 0.6 * S, y: yOfStep(6), width: 1.2 * S, height: 0.5 * S }));
        group.appendChild(g);
        placed.push({ rest: true, beat, beats });
        lastRight = cx + 0.8 * S;
      } else {
        const { letter, sharp, octave } = parseNote(item.note);
        const id = `${letter}${octave}`;
        const current = altered.has(id) ? altered.get(id) : keySharps.includes(letter);
        const accidental = current === sharp ? null : sharp ? "sharp" : "natural";
        altered.set(id, sharp);
        if (accidental) x += 1.0 * S;
        const cx = x + HEAD_HALF;
        const step = stepOf(item.note);
        const cy = yOfStep(step);
        const g = el("g", { class: "note", "data-index": noteNodes.length, "data-note": item.note });
        g.appendChild(el("rect", { class: "note-focus", x: cx - 1.25 * S, y: top - 2.4 * S, width: 2.5 * S, height: 8.8 * S, rx: 1.25 * S }));
        const ledgerW = (base === "w" ? 1.0 : 0.82) * S;
        for (let s = -2; s >= step; s -= 2) g.appendChild(el("rect", { class: "ledger", x: cx - ledgerW - 0.1 * S, y: yOfStep(s) - LEDGER_W / 2, width: 2 * ledgerW + 0.2 * S, height: LEDGER_W }));
        for (let s = 10; s <= step; s += 2) g.appendChild(el("rect", { class: "ledger", x: cx - ledgerW - 0.1 * S, y: yOfStep(s) - LEDGER_W / 2, width: 2 * ledgerW + 0.2 * S, height: LEDGER_W }));
        if (accidental === "sharp") g.appendChild(el("path", { class: "accidental", d: sharpPath(cx - 1.75 * S, cy) }));
        if (accidental === "natural") g.appendChild(el("path", { class: "accidental", d: naturalPath(cx - 1.55 * S, cy) }));
        if (base === "w") {
          g.appendChild(el("path", { class: "head", "fill-rule": "evenodd", d: ellipsePath(cx, cy, 0.78 * S, 0.5 * S, 0) + ellipsePath(cx, cy, 0.36 * S, 0.27 * S, 58) }));
        } else if (base === "h") {
          g.appendChild(el("path", { class: "head", "fill-rule": "evenodd", d: ellipsePath(cx, cy, HEAD_RX, HEAD_RY, HEAD_ROT) + ellipsePath(cx, cy, 0.5 * S, 0.19 * S, -32) }));
        } else {
          g.appendChild(el("path", { class: "head", d: ellipsePath(cx, cy, HEAD_RX, HEAD_RY, HEAD_ROT) }));
        }
        if (dotted) {
          const dy = step % 2 === 0 ? yOfStep(step + 1) : cy; // 線の上の音符は、点を上の間へ
          g.appendChild(el("circle", { class: "dot", cx: cx + HEAD_HALF + 0.6 * S, cy: dy, r: 0.2 * S }));
        }
        g.appendChild(el("g", { class: "marks" }));
        group.appendChild(g);
        const node = { g, cx, cy, step, note: item.note };
        noteNodes.push(node);
        placed.push({ node, base, beat, beats });
        lastRight = cx + HEAD_HALF + (dotted ? 0.9 * S : 0);
      }
      beat += beats;
      x += advanceOf(beats);
    }

    // 符幹・旗・連桁。拍の単位ごとに、休符をはさまない八分・十六分をまとめる。
    const groups = [];
    let run = [];
    const flush = () => { if (run.length > 1) groups.push(run); run = []; };
    for (const p of placed) {
      const beamable = !p.rest && (p.base === "e" || p.base === "s");
      if (!beamable) { flush(); continue; }
      if (run.length && Math.floor((run[0].beat + 1e-6) / beamUnit) !== Math.floor((p.beat + 1e-6) / beamUnit)) flush();
      run.push(p);
    }
    flush();
    const inBeam = new Set(groups.flat());
    const addToNote = (node, child) => node.g.insertBefore(child, node.g.querySelector(".marks"));
    for (const p of placed) {
      if (p.rest || p.base === "w" || inBeam.has(p)) continue;
      const { cx, cy, step } = p.node;
      const flags = p.base === "e" ? 1 : p.base === "s" ? 2 : 0;
      const len = STEM_LEN + (flags === 2 ? 0.5 * S : 0);
      // 第3線（B4）以上は下向き、それより下は上向き。
      if (step >= 4) {
        const sx = cx - HEAD_HALF;
        addToNote(p.node, el("rect", { class: "stem", x: sx, y: cy + 0.15 * S, width: STEM_W, height: len - 0.15 * S }));
        for (let f = 0; f < flags; f += 1) addToNote(p.node, el("path", { class: "stem flag", d: flagPath(sx + STEM_W, cy + len - f * 0.8 * S, true) }));
      } else {
        const sx = cx + HEAD_HALF - STEM_W;
        addToNote(p.node, el("rect", { class: "stem", x: sx, y: cy - len, width: STEM_W, height: len - 0.15 * S }));
        for (let f = 0; f < flags; f += 1) addToNote(p.node, el("path", { class: "stem flag", d: flagPath(sx + STEM_W, cy - len + f * 0.8 * S, false) }));
      }
    }
    for (const r of groups) {
      const steps = r.map((p) => p.node.step);
      // 中央の線から最も遠い音符が上にあれば符幹は下向き。
      const down = Math.max(...steps) - 4 >= 4 - Math.min(...steps);
      const sign = down ? 1 : -1;
      const stemX = (p) => (down ? p.node.cx - HEAD_HALF : p.node.cx + HEAD_HALF - STEM_W);
      const first = r[0];
      const last = r[r.length - 1];
      const x0 = stemX(first);
      const x1 = stemX(last) + STEM_W;
      // 傾きは音の動きの半分、最大でも 1 間。
      const rawSlope = (last.node.cy - first.node.cy) / (x1 - x0);
      const limit = S / (x1 - x0);
      const slope = Math.max(-limit, Math.min(limit, rawSlope * 0.5));
      const minLen = (r.some((p) => p.base === "s") ? 3.25 : 3.0) * S;
      let y0 = first.node.cy + sign * STEM_LEN;
      const beamY = (xx) => y0 + slope * (xx - x0);
      for (const p of r) {
        const need = p.node.cy + sign * minLen;
        const have = beamY(stemX(p));
        if (down ? have < need : have > need) y0 += need - have;
      }
      for (const p of r) {
        const sx = stemX(p);
        const yb = beamY(sx + STEM_W / 2);
        const y1 = down ? p.node.cy + 0.15 * S : yb;
        const y2 = down ? yb : p.node.cy - 0.15 * S;
        addToNote(p.node, el("rect", { class: "stem", x: sx, y: y1, width: STEM_W, height: Math.max(0, y2 - y1) }));
      }
      const beamPoly = (xa, xb, offset) => {
        const ya = beamY(xa) - sign * offset;
        const yb = beamY(xb) - sign * offset;
        const t = -sign * BEAM_T;
        return `M${xa} ${ya}L${xb} ${yb}L${xb} ${yb + t}L${xa} ${ya + t}Z`;
      };
      beams.appendChild(el("path", { class: "beam", d: beamPoly(x0, x1, 0) }));
      // 十六分の 2 本目。続く十六分どうしはつなぎ、ひとつだけなら短い棒を付ける。
      for (let i = 0; i < r.length; i += 1) {
        if (r[i].base !== "s" || (i > 0 && r[i - 1].base === "s")) continue;
        let j = i;
        while (j + 1 < r.length && r[j + 1].base === "s") j += 1;
        let xa = stemX(r[i]);
        let xb = stemX(r[j]) + STEM_W;
        if (i === j) {
          if (i === 0) xb = xa + 1.1 * S;
          else xa = xb - 1.1 * S;
        }
        beams.appendChild(el("path", { class: "beam", d: beamPoly(xa, xb, BEAM_GAP) }));
      }
    }

    // 小節線は、最後の音符（付点を含む）から少なくとも 1.4 間あける。
    const barX = Math.max(lastRight + 1.4 * S, x - 1.6 * S);
    barlineXs.push(barX);
    x = barX;
  }

  const lastBar = barlineXs.length ? barlineXs[barlineXs.length - 1] : x;
  const staffEnd = lastBar + 0.16 * S;
  for (let i = 0; i < 5; i += 1) {
    lines.appendChild(el("rect", { x: 0, y: top + i * S - LINE_W / 2, width: staffEnd, height: LINE_W }));
  }
  barlineXs.forEach((bx, i) => {
    if (i === barlineXs.length - 1 && opts.final) {
      lines.appendChild(el("rect", { x: bx - 0.84 * S, y: top - LINE_W / 2, width: 0.16 * S, height: 4 * S + LINE_W }));
      lines.appendChild(el("rect", { x: bx - 0.34 * S, y: top - LINE_W / 2, width: 0.5 * S, height: 4 * S + LINE_W }));
    } else {
      lines.appendChild(el("rect", { x: bx, y: top - LINE_W / 2, width: 0.16 * S, height: 4 * S + LINE_W }));
    }
  });

  const height = top + 4 * S + 4.5 * S;
  const svg = el("svg", {
    viewBox: `${-0.2 * S} 0 ${staffEnd + 0.4 * S} ${height}`,
    class: "score-svg",
    role: "img",
    "aria-label": `譜表: ${noteNodes.map((n) => n.note).join(" ")}`
  }, [lines, glyphs, group, beams]);
  if (opts.space) applySpace(svg, staffEnd, opts.space);
  return { svg, notes: noteNodes, yOfStep, top, bottomLine, width: staffEnd, height };
}
