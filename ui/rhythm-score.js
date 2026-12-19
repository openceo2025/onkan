import { MELODIES, melodyParts } from "./rhythm-library.js";

// オリジナル譜面。各組は [返す拍, 音名]。呼びかけは必ず 1 拍前。
// 画面のマーカーには音名を含めず、譜面・音源・採点を同じ秒単位の時間軸から作る。
const KEY_ROWS = [
  ["C4", "ド", "A", 60], ["C#4", "ド♯", "W", 61],
  ["D4", "レ", "S", 62], ["D#4", "レ♯", "E", 63],
  ["E4", "ミ", "D", 64], ["F4", "ファ", "F", 65],
  ["F#4", "ファ♯", "T", 66], ["G4", "ソ", "G", 67],
  ["G#4", "ソ♯", "Y", 68], ["A4", "ラ", "H", 69],
  ["A#4", "ラ♯", "U", 70], ["B4", "シ", "J", 71],
  ["C5", "ド", "K", 72], ["C#5", "ド♯", "O", 73],
  ["D5", "レ", "L", 74], ["D#5", "レ♯", "P", 75], ["E5", "ミ", ";", 76], ["F5", "ファ", "I", 77]
];

export const PITCHES = Object.freeze(KEY_ROWS.map(([note, ja, key, midi]) => Object.freeze({
  note, ja, key, midi, code: key === ";" ? "Semicolon" : "Key" + key,
  letter: note.replace("#", "♯"), high: midi >= 72, sharp: note.includes("#")
})));

const ORIGINALS = [
  Object.freeze({
    id: "dawn", number: "01", name: "朝焼けのパルス", subtitle: "DAWN PULSE", bpm: 100, keys: 3,
    description: "ド・レ・ミ。ゆったりしたビート。", bars: 8,
    pattern: Object.freeze([
      [4, "C4"], [6, "E4"], [8, "D4"], [10, "C4"],
      [12, "D4"], [14, "E4"], [16, "D4"], [18, "E4"],
      [20, "C4"], [22, "D4"], [24, "E4"], [26, "D4"],
      [28, "C4"], [30, "E4"], [32, "D4"], [34, "C4"]
    ].map(Object.freeze))
  }),
  Object.freeze({
    id: "orbit", number: "02", name: "星をまわる夜", subtitle: "NIGHT ORBIT", bpm: 124, keys: 5,
    description: "ドからソ。ときどき半拍ずれる。", bars: 12,
    pattern: Object.freeze([
      [4, "G4"], [6, "E4"], [8, "D4"], [9.5, "F4"],
      [12, "E4"], [14, "C4"], [16, "G4"], [18, "F4"],
      [20.5, "D4"], [22, "C4"], [24, "E4"], [26.5, "G4"],
      [28, "F4"], [30, "D4"], [32, "E4"], [34, "F4"],
      [36.5, "G4"], [38, "D4"], [40, "F4"], [42, "C4"],
      [44, "E4"], [46, "D4"], [48.5, "G4"], [50, "C4"]
    ].map(Object.freeze))
  })
];

function fromMelody(melody, i) {
  const phrase = melodyParts(melody.phrase);
  // 短い音符が来ても次の呼びかけが前の許容窓と重ならないよう、曲全体を同じ倍率で伸ばす。
  // 付点や八分の比は保ち、休符の音は出さない。通常の速さの試聴は元の拍で鳴らす。
  const stretch = Math.ceil(3 / phrase.shortestGap - 1e-8) / 2;
  const pattern = phrase.notes.map(({ at, note, length }) => Object.freeze([4 + at * stretch, note, length * stretch]));
  const noteCount = new Set(pattern.map((item) => item[1])).size;
  return Object.freeze({
    ...melody, number: String(i + 3).padStart(2, "0"), keys: noteCount, original: false,
    subtitle: melody.category === "classical" ? "CLASSICS" : melody.category === "japan" ? "日本の唱歌・古謡" : "WORLD SONGS",
    description: melody.composer + " · " + melody.section,
    endBeat: Math.ceil(4 + phrase.total * stretch) + 1,
    pattern: Object.freeze(pattern), preview: Object.freeze(phrase.notes.map(Object.freeze))
  });
}

export const TRACKS = Object.freeze([
  ...ORIGINALS.map((track) => Object.freeze({ ...track, category: "original", composer: "ONKAN", original: true })),
  ...MELODIES.map(fromMelody)
]);

const TRACK_BY_ID = new Map(TRACKS.map((track) => [track.id, track]));
const MIDI_BY_NOTE = new Map(PITCHES.map((pitch) => [pitch.note, pitch.midi]));

const ROUND_SPEEDS = Object.freeze([1, 0.8]);
const RHYTHM_WINDOWS = Object.freeze({ perfect: 0.065, great: 0.125, catch: 0.195 });
const POINTS_PER_HIT = Object.freeze({ perfect: 1000, great: 780, catch: 500 });
const EPSILON = 1e-8;

export function composeRound(trackId, speed = 1) {
  const track = TRACK_BY_ID.get(trackId);
  if (!track || !ROUND_SPEEDS.includes(speed)) throw new RangeError("unknown track or tempo");
  const bpm = Math.round(track.bpm * speed);
  const secondsPerBeat = 60 / bpm;
  const endBeat = track.endBeat ?? 4 + track.bars * 4;
  const used = new Set(track.pattern.map((entry) => entry[1]));
  return {
    track, speed, bpm, secondsPerBeat, endBeat, duration: endBeat * secondsPerBeat,
    pitches: track.original ? PITCHES.filter((pitch) => !pitch.sharp && !pitch.high).slice(0, track.keys)
      : PITCHES.filter((pitch) => used.has(pitch.note)),
    chart: track.pattern.map(([beat, note, held], index) => ({
      index, beat, note, call: (beat - 1) * secondsPerBeat, hit: beat * secondsPerBeat,
      length: held === undefined ? undefined : Math.min(0.62, held * secondsPerBeat * 0.77, secondsPerBeat * 0.90)
    }))
  };
}

export function pitchFrequency(midi) {
  return 440 * 2 ** ((midi - 69) / 12);
}

export function midiForPitch(note) {
  return MIDI_BY_NOTE.get(note);
}

export const DIFFICULTY_LEVELS = Object.freeze([
  [1, "入門", "打つ間隔が広め。打つ音を少しずつ覚えられます。", 28],
  [2, "初級", "近い音を聴き分けながら、少しずつ拍に慣れます。", 40],
  [3, "中級", "使う音や打つ間隔が増え、曲によって半音や裏拍が出てきます。", 50],
  [4, "上級", "細かいリズムや、離れた音・半音の聴き分けが増えます。", 62],
  [5, "達人", "音の選択とタイミングの両方に手ごたえのある譜面です。", Infinity]
].map(([rank, label, detail, limit]) => Object.freeze({ rank, label, detail, limit })));

function sortedQuantile(values, q) {
  const ordered = [...values].sort((a, b) => a - b);
  const i = (ordered.length - 1) * q;
  return ordered[Math.floor(i)] + (ordered[Math.ceil(i)] - ordered[Math.floor(i)]) * (i - Math.floor(i));
}

/** プレイヤーの評価とは別の、実際の出題譜面と再生速度から求める目安。 */
export function difficultyFor(round) {
  if (round.chart.length < 2) throw new RangeError("difficulty needs at least two cues");
  const notes = round.chart.map((cue) => midiForPitch(cue.note));
  const gaps = round.chart.slice(1).map((cue, i) => cue.hit - round.chart[i].hit);
  const jumps = notes.slice(1).map((midi, i) => Math.abs(midi - notes[i]));
  const quickGap = sortedQuantile(gaps, 0.25);
  const medianGap = sortedQuantile(gaps, 0.5);
  const span = Math.max(...notes) - Math.min(...notes);
  const accidentals = round.pitches.filter((pitch) => pitch.sharp).length;
  const jumpRate = jumps.filter((jump) => jump >= 6).length / jumps.length;
  const offbeats = round.chart.filter((cue) => Math.abs(cue.beat - Math.round(cue.beat)) > 0.04).length / round.chart.length;
  const changes = gaps.slice(1).filter((gap, i) => Math.max(gap, gaps[i]) / Math.min(gap, gaps[i]) > 1.18).length
    / Math.max(1, gaps.length - 1);
  const pitchDemand = Math.max(0, round.pitches.length - 3) * 4.5 + span * 0.72 + accidentals * 2
    + jumpRate * 15 + Math.max(0, Math.max(...jumps) - 4) * 0.65;
  const timeDemand = Math.max(0, 1.40 - quickGap) * 14 + Math.max(0, 1.80 - medianGap) * 4
    + Math.max(0, 0.58 - round.secondsPerBeat) * 15 + changes * 12 + offbeats * 8;
  const score = Math.round((pitchDemand + timeDemand) * 10) / 10;
  return Object.freeze({
    level: DIFFICULTY_LEVELS.find((entry) => score < entry.limit), score,
    quickGap, medianGap, span, accidentals, jumpRate, offbeats, changes, pitchDemand, timeDemand
  });
}

/** ミスは「違う音」と「打たなかった」を分ける。判定窓に入った最初の 1 回だけを使う。 */
export function createJudge(round) {
  let index = 0;
  let points = 0;
  let combo = 0;
  let bestCombo = 0;
  const rows = [];
  const maxPoints = round.chart.length * POINTS_PER_HIT.perfect;

  function add(cue, kind, note = null, offset = null) {
    points += POINTS_PER_HIT[kind] || 0;
    combo = POINTS_PER_HIT[kind] ? combo + 1 : 0;
    bestCombo = Math.max(bestCombo, combo);
    const row = { index: cue.index, expected: cue.note, note, kind, offset, combo };
    rows.push(row);
    index += 1;
    return row;
  }

  function advance(at) {
    const elapsed = [];
    if (!Number.isFinite(at)) return elapsed;
    for (let c = round.chart[index]; c && at > c.hit + RHYTHM_WINDOWS.catch + EPSILON; c = round.chart[index]) {
      elapsed.push(add(c, "skip"));
    }
    return elapsed;
  }

  function strike(note, at) {
    if (!Number.isFinite(at) || !round.pitches.some((pitch) => pitch.note === note)) return { elapsed: [], row: null };
    const elapsed = advance(at);
    const cue = round.chart[index];
    if (!cue || at < cue.hit - RHYTHM_WINDOWS.catch - EPSILON) return { elapsed, row: null };
    const offset = at - cue.hit;
    const distance = Math.abs(offset);
    const kind = note !== cue.note ? "wrong"
      : distance <= RHYTHM_WINDOWS.perfect + EPSILON ? "perfect"
      : distance <= RHYTHM_WINDOWS.great + EPSILON ? "great" : "catch";
    return { elapsed, row: add(cue, kind, note, offset) };
  }

  function summary() {
    const counts = { perfect: 0, great: 0, catch: 0, wrong: 0, skip: 0 };
    for (const row of rows) counts[row.kind] += 1;
    const matched = counts.perfect + counts.great + counts.catch;
    const timings = rows.filter((row) => POINTS_PER_HIT[row.kind]).map((row) => Math.abs(row.offset)).sort((a, b) => a - b);
    const middle = Math.floor(timings.length / 2);
    const median = timings.length === 0 ? null
      : Math.round(1000 * (timings.length % 2 ? timings[middle] : (timings[middle - 1] + timings[middle]) / 2));
    return {
      counts, score: Math.round(100000 * points / maxPoints), combo, bestCombo,
      matched, total: round.chart.length, median, rows: rows.slice(),
      grade: points / maxPoints >= 0.95 ? "S" : points / maxPoints >= 0.82 ? "A"
        : points / maxPoints >= 0.62 ? "B" : points / maxPoints >= 0.38 ? "C" : "D"
    };
  }

  return { advance, strike, summary, get index() { return index; } };
}
