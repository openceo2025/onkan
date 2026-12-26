// 画面の鍵盤（C4〜E5 の 17 鍵）とピアノの音。
//
// 音は Web Audio で先に全部デコードしておき、押した瞬間に鳴らす。HTMLAudio だと
// 端末によって 100ms 以上遅れ、「押した音と見た音符を結びつける」練習として成り立たない。

import { noteLabel } from "./curriculum.js";

export const KEYS = [
  { note: "C4", code: "KeyA", hint: "A", file: "040.wav" },
  { note: "C#4", code: "KeyW", hint: "W", file: "041.wav", black: true },
  { note: "D4", code: "KeyS", hint: "S", file: "042.wav" },
  { note: "D#4", code: "KeyE", hint: "E", file: "043.wav", black: true },
  { note: "E4", code: "KeyD", hint: "D", file: "044.wav" },
  { note: "F4", code: "KeyF", hint: "F", file: "045.wav" },
  { note: "F#4", code: "KeyT", hint: "T", file: "046.wav", black: true },
  { note: "G4", code: "KeyG", hint: "G", file: "047.wav" },
  { note: "G#4", code: "KeyY", hint: "Y", file: "048.wav", black: true },
  { note: "A4", code: "KeyH", hint: "H", file: "049.wav" },
  { note: "A#4", code: "KeyU", hint: "U", file: "050.wav", black: true },
  { note: "B4", code: "KeyJ", hint: "J", file: "051.wav" },
  { note: "C5", code: "KeyK", hint: "K", file: "052.wav" },
  { note: "C#5", code: "KeyO", hint: "O", file: "053.wav", black: true },
  { note: "D5", code: "KeyL", hint: "L", file: "054.wav" },
  { note: "D#5", code: "KeyP", hint: "P", file: "055.wav", black: true },
  { note: "E5", code: "Semicolon", hint: ";", file: "056.wav" }
];

let ctx = null;
const buffers = new Map();
let loading = null;

export function audioContext() {
  if (!ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { ctx = new AC(); } catch { return null; }
  }
  return ctx;
}

export function preloadSamples() {
  if (loading) return loading;
  const ac = audioContext();
  if (!ac) return Promise.resolve();
  loading = Promise.all(KEYS.map(async (k) => {
    if (buffers.has(k.note)) return;
    try {
      const res = await fetch(`./wav/${k.file}`);
      const data = await res.arrayBuffer();
      buffers.set(k.note, await ac.decodeAudioData(data));
    } catch {
      // 音が無くても練習は続けられる。
    }
  })).finally(() => {
    // 読み込み途中で通信が切れた場合も、次の再生で欠けた鍵だけを読み直す。
    if (buffers.size !== KEYS.length) loading = null;
  });
  return loading;
}

export function playNote(note, { gain = 0.9, length = 2 } = {}) {
  const ac = audioContext();
  const buf = buffers.get(note);
  if (!ac || !buf) return;
  if (ac.state === "suspended") ac.resume().catch(() => {});
  const src = ac.createBufferSource();
  src.buffer = buf;
  const g = ac.createGain();
  g.gain.value = gain;
  src.connect(g).connect(ac.destination);
  src.start();
  // 長く伸ばさない。次の音を聴き分けやすくする。
  g.gain.setValueAtTime(gain, ac.currentTime + length * 0.6);
  g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + length * 0.95);
  src.stop(ac.currentTime + length);
  // 聴きくらべや曲を中断するときは、鳴っている音も次の練習に持ち越さない。
  return () => src.stop();
}

/**
 * 鍵盤を作る。onPress(note) は押された音名を渡す。
 * 白鍵 10 本の上に黒鍵 7 本を重ね、黒鍵の位置は実物のピアノの比率（白鍵幅の 0.58、左右に少しずらす）にする。
 */
export function createKeyboard(container, { onPress, labelStyle = () => null }) {
  const root = document.createElement("div");
  root.className = "keyboard";
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "鍵盤");
  const whites = KEYS.filter((k) => !k.black);
  const whiteIndex = new Map(whites.map((k, i) => [k.note, i]));
  // 黒鍵の中心は白鍵の境目から少しずれる（C#・F# は左、D#・A# は右）。
  const blackShift = { C: -0.07, D: 0.07, F: -0.09, G: 0, A: 0.09 };
  const nodes = new Map();

  KEYS.forEach((k) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `pkey ${k.black ? "black" : "white"}`;
    b.dataset.note = k.note;
    b.setAttribute("aria-label", `${noteLabel(k.note)}（${k.hint} キー）`);
    b.setAttribute("aria-keyshortcuts", k.hint);
    if (k.black) {
      const base = k.note[0];
      const left = whiteIndex.get(`${base}${k.note.slice(-1)}`);
      b.style.setProperty("--x", String(left + 1 + blackShift[base]));
    } else {
      b.style.setProperty("--x", String(whiteIndex.get(k.note) + 0.5));
    }
    const label = document.createElement("span");
    label.className = "pkey-label";
    const hint = document.createElement("span");
    hint.className = "pkey-hint";
    hint.textContent = k.hint;
    b.append(label, hint);
    b.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      press(k.note);
    });
    // 実際の指・マウスは押した瞬間に鳴らす。Enter / Space や読み上げ操作の
    // click も同じ鍵盤を使えるようにし、通常のクリックの二重発音は避ける。
    b.addEventListener("click", (ev) => {
      if (ev.detail === 0) press(k.note);
    });
    // フォーカスした鍵で Enter / Space を押し続けると、ブラウザが自動リピートの click を送り、答えが続けて入る。
    // 押し続けの 2 回目からは既定の動作（click）を止める（ui/rhythm.js と同じ）。
    b.addEventListener("keydown", (ev) => {
      if (ev.repeat && (ev.key === " " || ev.key === "Enter")) ev.preventDefault();
    });
    nodes.set(k.note, b);
    root.appendChild(b);
  });
  root.style.setProperty("--whites", String(whites.length));
  container.replaceChildren(root);

  function refreshLabels() {
    for (const [note, b] of nodes) {
      const text = labelStyle(note);
      b.querySelector(".pkey-label").textContent = text || "";
    }
  }

  function press(note) {
    const b = nodes.get(note);
    if (b) {
      b.classList.remove("down");
      void b.offsetWidth;
      b.classList.add("down");
      setTimeout(() => b.classList.remove("down"), 180);
    }
    onPress(note);
  }

  function flash(note, kind) {
    const b = nodes.get(note);
    if (!b) return;
    b.classList.remove("good", "bad");
    void b.offsetWidth;
    b.classList.add(kind);
    setTimeout(() => b.classList.remove(kind), 700);
  }

  function hintKey(note) {
    for (const b of nodes.values()) b.classList.remove("hint");
    if (note) nodes.get(note)?.classList.add("hint");
  }

  refreshLabels();
  return { press, flash, hintKey, refreshLabels, root };
}

export function keyForCode(code) {
  return KEYS.find((k) => k.code === code) || null;
}
