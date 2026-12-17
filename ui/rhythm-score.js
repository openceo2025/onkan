// オリジナル譜面。各組は [返す拍, 音名]。呼びかけは必ず 1 拍前。
// 画面のマーカーには音名を含めず、譜面・音源・採点を同じ秒単位の時間軸から作る。
export const PITCHES = Object.freeze([
  { note: "C4", ja: "ド", letter: "C", code: "KeyA", key: "A", midi: 60 },
  { note: "D4", ja: "レ", letter: "D", code: "KeyS", key: "S", midi: 62 },
  { note: "E4", ja: "ミ", letter: "E", code: "KeyD", key: "D", midi: 64 },
  { note: "F4", ja: "ファ", letter: "F", code: "KeyF", key: "F", midi: 65 },
  { note: "G4", ja: "ソ", letter: "G", code: "KeyG", key: "G", midi: 67 }
].map(Object.freeze));

export const TRACKS = Object.freeze([
  Object.freeze({
    id: "dawn", number: "01", name: "朝焼けのパルス", subtitle: "DAWN PULSE", bpm: 100, keys: 3,
    level: "はじめて", description: "ド・レ・ミ。ゆったりしたビート。", bars: 8,
    pattern: Object.freeze([
      [4, "C4"], [6, "E4"], [8, "D4"], [10, "C4"],
      [12, "D4"], [14, "E4"], [16, "D4"], [18, "E4"],
      [20, "C4"], [22, "D4"], [24, "E4"], [26, "D4"],
      [28, "C4"], [30, "E4"], [32, "D4"], [34, "C4"]
    ].map(Object.freeze))
  }),
  Object.freeze({
    id: "orbit", number: "02", name: "星をまわる夜", subtitle: "NIGHT ORBIT", bpm: 124, keys: 5,
    level: "チャレンジ", description: "ドからソ。ときどき半拍ずれる。", bars: 12,
    pattern: Object.freeze([
      [4, "G4"], [6, "E4"], [8, "D4"], [9.5, "F4"],
      [12, "E4"], [14, "C4"], [16, "G4"], [18, "F4"],
      [20.5, "D4"], [22, "C4"], [24, "E4"], [26.5, "G4"],
      [28, "F4"], [30, "D4"], [32, "E4"], [34, "F4"],
      [36.5, "G4"], [38, "D4"], [40, "F4"], [42, "C4"],
      [44, "E4"], [46, "D4"], [48.5, "G4"], [50, "C4"]
    ].map(Object.freeze))
  })
]);

const ROUND_SPEEDS = Object.freeze([1, 0.8]);
const RHYTHM_WINDOWS = Object.freeze({ perfect: 0.065, great: 0.125, catch: 0.195 });
const POINTS_PER_HIT = Object.freeze({ perfect: 1000, great: 780, catch: 500 });
const EPSILON = 1e-8;

export function composeRound(trackId, speed = 1) {
  const track = TRACKS.find((entry) => entry.id === trackId);
  if (!track || !ROUND_SPEEDS.includes(speed)) throw new RangeError("unknown track or tempo");
  const bpm = Math.round(track.bpm * speed);
  const secondsPerBeat = 60 / bpm;
  const endBeat = 4 + track.bars * 4;
  return {
    track, speed, bpm, secondsPerBeat, endBeat, duration: endBeat * secondsPerBeat,
    pitches: PITCHES.slice(0, track.keys),
    chart: track.pattern.map(([beat, note], index) => ({
      index, beat, note, call: (beat - 1) * secondsPerBeat, hit: beat * secondsPerBeat
    }))
  };
}

export function pitchFrequency(midi) {
  return 440 * 2 ** ((midi - 69) / 12);
}

export function midiForPitch(note) {
  return PITCHES.find((pitch) => pitch.note === note)?.midi;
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
