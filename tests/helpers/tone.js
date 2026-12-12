"use strict";

// 合成トーンとスペクトルのテスト用ヘルパー。
// 検出器へ期待音を渡さないため、ここでは「音の作り方」だけを提供する。

const SAMPLE_RATE = 44100;
const FRAME_SIZE = 4096;
const SPEC_BINS = FRAME_SIZE / 2;
const SPEC_BIN_HZ = (SAMPLE_RATE / 2) / SPEC_BINS;
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function noteToFrequency(note) {
  const match = note.match(/^([A-G]#?)(-?\d+)$/);
  if (!match) throw new Error(`invalid note: ${note}`);
  const midi = (Number(match[2]) + 1) * 12 + NOTE_NAMES.indexOf(match[1]);
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function frequencyToNote(freq) {
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  return `${NOTE_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

function makeTone(frequency, harmonicAmps = [1, 0.45, 0.25, 0.18], sampleRate = SAMPLE_RATE) {
  const frame = new Float32Array(FRAME_SIZE);
  for (let i = 0; i < frame.length; i += 1) {
    const time = i / sampleRate;
    let value = 0;
    for (let h = 0; h < harmonicAmps.length; h += 1) {
      value += harmonicAmps[h] * Math.sin(2 * Math.PI * frequency * (h + 1) * time + h * 0.17);
    }
    frame[i] = value * 0.16;
  }
  return frame;
}

// 0dB に張り付いた入力。実機の入力過大を模す。
function makeClippedTone(frequency, gain = 8) {
  const frame = makeTone(frequency);
  const clipped = new Float32Array(frame.length);
  for (let i = 0; i < frame.length; i += 1) {
    clipped[i] = Math.max(-1, Math.min(1, frame[i] * gain));
  }
  return clipped;
}

function addSpecPeak(spec, frequency, db, binHz = SPEC_BIN_HZ) {
  const index = Math.round(frequency / binHz);
  for (let offset = -1; offset <= 1; offset += 1) {
    const at = index + offset;
    if (at >= 0 && at < spec.length) spec[at] = Math.max(spec[at], db - Math.abs(offset) * 6);
  }
}

function makeSpectrum(peaks, bins = SPEC_BINS, binHz = SPEC_BIN_HZ) {
  const spec = new Float32Array(bins);
  spec.fill(-96);
  for (const [frequency, db] of peaks) addSpecPeak(spec, frequency, db, binHz);
  return spec;
}

// 基音と 2/3/4 次を持つ、素直に検出できるはずのスペクトル。
function makeHarmonicSpectrum(frequency) {
  return makeSpectrum([
    [frequency, -30],
    [frequency * 2, -38],
    [frequency * 3, -46],
    [frequency * 4, -54]
  ]);
}

function makeSilence() {
  return new Float32Array(FRAME_SIZE);
}

// ---- 連続 PCM（T-604/T-605 の processor 用） ----
//
// createProcessor は「窓」ではなく途切れない PCM を受ける。
// ここでは打鍵ごとの立ち上がりと減衰を持つ信号を作るだけで、
// 期待音そのものは検出器へ渡さない（呼び出し側がアサートに使う）。

const DEFAULT_HARMONICS = [1, 0.55, 0.32, 0.2, 0.12];

// 決定的な擬似乱数。seed を固定するので実行ごとに同じ雑音になる。
function makeRandom(seed = 12345) {
  let state = seed >>> 0;
  return function next() {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296 - 0.5;
  };
}

/**
 * 打鍵列を連続 PCM へ描画する。
 * note: { startMs, durationMs, frequency, amplitude?, harmonics?, attackMs?, decayMs? }
 */
function renderNotes(notes, {
  sampleRate = SAMPLE_RATE,
  totalMs = null,
  noiseAmplitude = 0.0006,
  seed = 20260810
} = {}) {
  const lastEnd = notes.reduce((max, n) => Math.max(max, n.startMs + n.durationMs), 0);
  const lengthMs = totalMs === null ? lastEnd + 400 : totalMs;
  const length = Math.round((lengthMs / 1000) * sampleRate);
  const pcm = new Float32Array(length);
  const random = makeRandom(seed);

  for (let i = 0; i < length; i += 1) pcm[i] = random() * 2 * noiseAmplitude;

  for (const note of notes) {
    const harmonics = note.harmonics || DEFAULT_HARMONICS;
    const amplitude = note.amplitude === undefined ? 0.22 : note.amplitude;
    const attackMs = note.attackMs === undefined ? 4 : note.attackMs;
    const decayMs = note.decayMs === undefined ? 900 : note.decayMs;
    const start = Math.round((note.startMs / 1000) * sampleRate);
    const end = Math.min(length, start + Math.round((note.durationMs / 1000) * sampleRate));
    const attackSamples = Math.max(1, Math.round((attackMs / 1000) * sampleRate));
    const decaySamples = Math.max(1, Math.round((decayMs / 1000) * sampleRate));
    for (let i = Math.max(0, start); i < end; i += 1) {
      const sinceStart = i - start;
      const time = sinceStart / sampleRate;
      const attackGain = sinceStart < attackSamples ? sinceStart / attackSamples : 1;
      const decayGain = Math.exp(-sinceStart / decaySamples);
      let value = 0;
      for (let h = 0; h < harmonics.length; h += 1) {
        value += harmonics[h] * Math.sin(2 * Math.PI * note.frequency * (h + 1) * time + h * 0.19);
      }
      pcm[i] += value * amplitude * attackGain * decayGain;
    }
  }
  return pcm;
}

/** 音程を持たない広帯域ノイズのバースト。無音/雑音と「音」の切り分け用。 */
function renderNoiseBurst({
  sampleRate = SAMPLE_RATE,
  totalMs = 900,
  startMs = 300,
  durationMs = 200,
  amplitude = 0.18,
  seed = 777
} = {}) {
  const length = Math.round((totalMs / 1000) * sampleRate);
  const pcm = new Float32Array(length);
  const random = makeRandom(seed);
  const start = Math.round((startMs / 1000) * sampleRate);
  const end = Math.min(length, start + Math.round((durationMs / 1000) * sampleRate));
  for (let i = 0; i < length; i += 1) {
    pcm[i] = random() * 2 * 0.0006;
    if (i >= start && i < end) pcm[i] += random() * 2 * amplitude;
  }
  return pcm;
}

/** 固定 seed の不規則な chunk 長で PCM を切り出す。chunk 境界不変性の検証用。 */
function irregularChunks(pcm, seed = 4242) {
  const random = makeRandom(seed);
  const chunks = [];
  let offset = 0;
  while (offset < pcm.length) {
    const size = Math.max(1, Math.round(1 + Math.abs(random()) * 2 * 2000));
    chunks.push(pcm.subarray(offset, Math.min(pcm.length, offset + size)));
    offset += size;
  }
  return chunks;
}

function fixedChunks(pcm, size) {
  const chunks = [];
  for (let offset = 0; offset < pcm.length; offset += size) {
    chunks.push(pcm.subarray(offset, Math.min(pcm.length, offset + size)));
  }
  return chunks;
}

module.exports = {
  SAMPLE_RATE,
  FRAME_SIZE,
  SPEC_BINS,
  SPEC_BIN_HZ,
  NOTE_NAMES,
  noteToFrequency,
  frequencyToNote,
  makeTone,
  makeClippedTone,
  addSpecPeak,
  makeSpectrum,
  makeHarmonicSpectrum,
  makeSilence,
  makeRandom,
  renderNotes,
  renderNoiseBurst,
  irregularChunks,
  fixedChunks
};
