// 読譜の道のり。ト音記号の C4〜E5（判定器が受け付ける 17 半音）の中で、
// ピアノ教室の導入と同じ順に「読める音」を増やしていく。
//
// 一音ずつ読む段階（全音符）→ 小節を左から右へ読む段階（四分音符 4 つ）の順。
// 小節読みは、紙の楽譜を読むのと同じく「次の音は前の音からどれだけ動いたか」を
// 目で追う練習になる。音符は流さない。1 小節を読み終えたらページをめくる。

export const NATURALS = ["C4", "D4", "E4", "F4", "G4", "A4", "B4", "C5", "D5", "E5"];
export const ALL_NOTES = ["C4", "C#4", "D4", "D#4", "E4", "F4", "F#4", "G4", "G#4", "A4", "A#4", "B4", "C5", "C#5", "D5", "D#5", "E5"];

export const STEPS = [
  {
    id: "doremi", no: 1, title: "ド・レ・ミ", lead: "中央のドから、はじめの三つ。", notes: ["C4", "D4", "E4"], mode: "single",
    tip: "ドは五線の下にはみ出した短い線（加線）の上。レは第1線のすぐ下、ミは第1線の上です。"
  },
  {
    id: "five", no: 2, title: "ドからソまで", lead: "右手の五本の指で届く音。", notes: ["C4", "D4", "E4", "F4", "G4"], mode: "single",
    tip: "ソはト音記号のうずまきが巻きついている第2線。ト音記号の「ト」はソのことです。"
  },
  {
    id: "lines", no: 3, title: "線の上の音", lead: "ミ・ソ・シ・レ。線を数えて読む。", notes: ["E4", "G4", "B4", "D5"], mode: "single",
    tip: "線の音は一つおき。下から ミ・ソ・シ・レ・ファ と覚えます。"
  },
  {
    id: "spaces", no: 4, title: "間の音", lead: "ファ・ラ・ド・ミ。線と線のあいだ。", notes: ["F4", "A4", "C5", "E5"], mode: "single",
    tip: "間の音も一つおき。下から ファ・ラ・ド・ミ。線の音と交互に並んでいます。"
  },
  {
    id: "staff", no: 5, title: "ト音記号の全部", lead: "ドから上のミまで、十の音。", notes: NATURALS, mode: "single",
    tip: "迷ったら、知っている音（ソの第2線、中央のド）から数えましょう。"
  },
  {
    id: "steps", no: 6, title: "となりへ動く", lead: "一小節を左から右へ。音は階段のように動く。", notes: NATURALS, mode: "measure", motion: "step",
    tip: "線から間へ、間から線へ。となりの音は一つ上か下です。一つずつ名前を読まずに、動いた幅で読みましょう。"
  },
  {
    id: "leaps", no: 7, title: "とんで動く", lead: "三度・四度・五度のとび。", notes: NATURALS, mode: "measure", motion: "leap",
    tip: "線から線（または間から間）へ動くのは三度。形で覚えると一瞬で読めます。"
  },
  {
    id: "sharps", no: 8, title: "シャープ", lead: "半音上げる印 ♯ がついた音。", notes: ALL_NOTES, mode: "single", sharpBias: 0.5,
    tip: "♯ は音符の左に書かれ、同じ高さの音を半音上げます。黒鍵を使います。"
  },
  {
    id: "sight", no: 9, title: "はじめての初見", lead: "♯ も含めて一小節を読み通す。", notes: ALL_NOTES, mode: "measure", motion: "mixed", sharpBias: 0.2,
    tip: "止まらずに、次の音を先に目で拾っておくのが初見のコツです。"
  }
];

export const STAMPS_TO_CLEAR = 3;
export const STAMP_ACCURACY = 0.85;

export function stepById(id) {
  return STEPS.find((s) => s.id === id) || STEPS[0];
}

export function stepStatus(progress, step) {
  const rec = progress.steps[step.id] || { stamps: 0, best: 0, sessions: 0 };
  const index = STEPS.indexOf(step);
  const prev = index > 0 ? STEPS[index - 1] : null;
  const prevRec = prev ? progress.steps[prev.id] || { stamps: 0 } : null;
  const unlocked = !prev || prevRec.stamps >= STAMPS_TO_CLEAR;
  const cleared = rec.stamps >= STAMPS_TO_CLEAR;
  return { ...rec, unlocked, cleared };
}

export function currentStep(progress) {
  for (const step of STEPS) {
    const st = stepStatus(progress, step);
    if (st.unlocked && !st.cleared) return step;
  }
  return STEPS[STEPS.length - 1];
}

/** 課題の note_range（例 "C4-G4"）から読む音の一覧を作る。 */
export function notesForRange(range, includeSharps = false) {
  const [a, b] = String(range || "C4-E5").split("-");
  const pool = includeSharps ? ALL_NOTES : NATURALS;
  const i = pool.indexOf(a);
  const j = pool.indexOf(b);
  if (i < 0 || j < i) return pool.slice();
  return pool.slice(i, j + 1);
}

/**
 * 出題を組む。苦手な音ほど出やすくするが、同じ音は続けない。
 * 小節読みでは「動き方」を段階ごとに変える。
 */
export function buildSession(config, stats) {
  const notes = config.notes.slice();
  const weight = (note) => {
    const s = stats[note];
    if (!s || s.n < 2) return 1.4;
    const err = 1 - s.ok / s.n;
    const slow = s.ok ? Math.min(1, Math.max(0, (s.ms / s.ok - 1400) / 2000)) : 0.5;
    let w = 1 + err * 4 + slow;
    if (/#/.test(note) && config.sharpBias) w *= 1 + config.sharpBias * 3;
    return w;
  };
  const pick = (exclude) => {
    const pool = notes.filter((n) => n !== exclude);
    const total = pool.reduce((a, n) => a + weight(n), 0);
    let r = Math.random() * total;
    for (const n of pool) {
      r -= weight(n);
      if (r <= 0) return n;
    }
    return pool[pool.length - 1];
  };

  if (config.mode === "single") {
    const out = [];
    let prev = null;
    for (let i = 0; i < (config.count || 12); i += 1) {
      const n = notes.length > 1 ? pick(prev) : notes[0];
      out.push([n]);
      prev = n;
    }
    return out; // ページ（= 1 問）ごとの配列
  }

  // 小節読み: 4 小節 × 4 拍
  const measures = [];
  const measuresCount = config.measures || 4;
  // 同じ音を両端にした宿題。別の音を選ぶ候補がなくても、4 拍を正しく作る。
  if (notes.length === 1) return Array.from({ length: measuresCount }, () => Array(4).fill(notes[0]));
  const naturals = notes.filter((n) => !n.includes("#"));
  let prev = naturals[Math.floor(Math.random() * naturals.length)];
  for (let m = 0; m < measuresCount; m += 1) {
    const bar = [];
    for (let b = 0; b < 4; b += 1) {
      let next;
      if (m === 0 && b === 0) {
        next = pick(null);
      } else if (config.motion === "step" || config.motion === "leap" || config.motion === "mixed") {
        const i = naturals.indexOf(prev.replace("#", ""));
        const moves = config.motion === "step" ? [-1, 1, -1, 1, -2, 2]
          : config.motion === "leap" ? [-2, 2, -3, 3, -4, 4]
            : [-1, 1, -2, 2, -3, 3, -4, 4];
        let tries = 0;
        do {
          const d = moves[Math.floor(Math.random() * moves.length)];
          const j = i + d;
          next = naturals[j];
          tries += 1;
        } while ((!next || next === prev) && tries < 20);
        if (!next) next = pick(prev);
        if (config.sharpBias && Math.random() < config.sharpBias) {
          const sharp = next.replace(/^([A-G])/, "$1#");
          if (notes.includes(sharp)) next = sharp;
        }
      } else {
        next = pick(prev);
      }
      bar.push(next);
      prev = next;
    }
    measures.push(bar);
  }
  return measures;
}

// ---- 音名 ----

export const DOREMI = { C: "ド", D: "レ", E: "ミ", F: "ファ", G: "ソ", A: "ラ", B: "シ" };

export function noteLabel(note, style = "doremi") {
  const m = /^([A-G])(#?)(\d)$/.exec(note);
  if (!m) return note;
  if (style === "abc") return `${m[1]}${m[2] ? "♯" : ""}${m[3]}`;
  const base = DOREMI[m[1]];
  const high = Number(m[3]) >= 5 ? "高い" : "";
  return `${high}${base}${m[2] ? "♯" : ""}`;
}

export function midiOf(note) {
  const m = /^([A-G])(#?)(\d)$/.exec(note);
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
  return (Number(m[3]) + 1) * 12 + base + (m[2] ? 1 : 0);
}

// 読み直すときの手がかり。出題や採点には使わない。♯ では音の高さと、
// 五線の上での位置（元の白鍵と同じ）を区別する。
export function readingCue(expected, played) {
  const natural = expected.replace("#", "");
  const staff = [
    "五線の下の短い線の上", "いちばん下の線のすぐ下", "いちばん下の線の上",
    "下から 1 番目の間", "下から 2 本目の線の上", "下から 2 番目の間",
    "真ん中の線の上", "下から 3 番目の間", "下から 4 本目の線の上", "いちばん上の間"
  ][NATURALS.indexOf(natural)];
  const distance = midiOf(expected) - midiOf(played);
  const higher = distance > 0;
  const where = higher ? "高い" : "低い";
  const side = higher ? "右" : "左";
  let hint = `楽譜はもっと${where}音です。`;
  if (Math.abs(distance) === 12) hint = `同じ名前で、1 オクターブ${where}音です。`;
  if (Math.abs(distance) === 1) hint = `${side}となりの鍵盤です。`;
  if (natural === played.replace("#", "")) {
    hint = expected.includes("#") ? "♯ は、右となりの黒鍵です。" : "♯ はありません。左となりの白鍵です。";
  }
  return { hint, position: staff + (expected.includes("#") ? "に ♯" : "") };
}
