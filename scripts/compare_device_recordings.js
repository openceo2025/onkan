"use strict";

/**
 * 同一演奏を複数端末で同時収録した WAV を比べる、調査専用の道具。
 *
 * 採点はしない。目的は「端末によって届く波形がどう違うか」だけである。
 * 検出率の比較は別の道具 (replay_lab_recordings.js) の仕事で、ここで混ぜると
 * 「端末の差」と「演奏の差」と「判定の差」が一つの数字に潰れて読めなくなる。
 *
 * 録音開始の時刻は端末ごとにばらばらなので、まずエネルギー包絡の相互相関で
 * 頭出しを合わせる。合わせたあとは、同じ実時間の同じ区間どうしを比べる。
 *
 * 使い方: node scripts/compare_device_recordings.js <dir>
 */

const fs = require("node:fs");
const path = require("node:path");

const core = require("../pitch-lab/core.js");
const { decodeWav } = require("./run_pitch_corpus.js");
const { OnkanPitchEngine } = require("../pitch-engine.js");

const T = OnkanPitchEngine.__test;
const SR = 48000;
const FRAME = 4096;
const ENVELOPE_HOP = 480;            // 10ms
const ALIGN_MAX_LAG_S = 30;          // 収録開始の差はこの範囲に収まる想定

// 帯域の切り方。出題音域 C4-E5 は 261-659Hz なので、その下と上を分けて見る。
const BANDS = [
  ["20-60Hz 超低域", 20, 60],
  ["60-120Hz 低域", 60, 120],
  ["120-250Hz 低中域", 120, 250],
  ["250-700Hz 出題音域", 250, 700],
  ["700-2k 倍音", 700, 2000],
  ["2k-6k 高域", 2000, 6000],
  ["6k-15k 超高域", 6000, 15000]
];

function db(x) {
  return x > 1e-12 ? 20 * Math.log10(x) : -240;
}

function rmsOf(buf, from, to) {
  let sum = 0;
  for (let i = from; i < to; i += 1) sum += buf[i] * buf[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** 10ms ごとの RMS 包絡。頭出しにも静音判定にも使う。 */
function envelope(samples) {
  const n = Math.floor(samples.length / ENVELOPE_HOP);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) out[i] = rmsOf(samples, i * ENVELOPE_HOP, (i + 1) * ENVELOPE_HOP);
  return out;
}

/**
 * 包絡の相互相関で遅れを求める。
 * 端末ごとに感度が違うので、正規化してから相関を取る。振幅ではなく形を合わせる。
 */
function findLag(refEnv, otherEnv) {
  const maxLag = Math.floor((ALIGN_MAX_LAG_S * SR) / ENVELOPE_HOP);
  const norm = (e) => {
    const mean = e.reduce((a, b) => a + b, 0) / e.length;
    const centered = Array.from(e, (v) => v - mean);
    const mag = Math.sqrt(centered.reduce((a, b) => a + b * b, 0)) || 1;
    return centered.map((v) => v / mag);
  };
  const a = norm(refEnv);
  const b = norm(otherEnv);
  let best = 0;
  let bestScore = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    const from = Math.max(0, -lag);
    const to = Math.min(a.length, b.length - lag);
    if (to - from < a.length * 0.3) continue;
    for (let i = from; i < to; i += 4) sum += a[i] * b[i + lag];
    if (sum > bestScore) {
      bestScore = sum;
      best = lag;
    }
  }
  return { lagSamples: best * ENVELOPE_HOP, score: bestScore };
}

/** 平均スペクトル (dB)。区間を frame 単位で走査して power 平均を取る。 */
function averageSpectrum(samples, from, to, picker) {
  const analyzer = T.createSpectrumAnalyzer(FRAME, SR);
  const bins = FRAME / 2;
  const acc = new Float64Array(bins);
  let count = 0;
  for (let start = from; start + FRAME <= to; start += FRAME) {
    if (picker && !picker(start)) continue;
    const spec = analyzer.compute(samples.subarray(start, start + FRAME));
    for (let i = 0; i < bins; i += 1) acc[i] += Math.pow(10, spec[i] / 10);
    count += 1;
  }
  if (!count) return null;
  const out = new Float64Array(bins);
  for (let i = 0; i < bins; i += 1) out[i] = 10 * Math.log10(acc[i] / count);
  return { db: out, binHz: analyzer.binHz, frames: count };
}

function bandLevel(spectrum, lowHz, highHz) {
  let sum = 0;
  let n = 0;
  for (let i = Math.ceil(lowHz / spectrum.binHz); i <= Math.floor(highHz / spectrum.binHz); i += 1) {
    if (i <= 0 || i >= spectrum.db.length) continue;
    sum += Math.pow(10, spectrum.db[i] / 10);
    n += 1;
  }
  return n ? 10 * Math.log10(sum / n) : null;
}

/** スペクトルの中で局所的に尖っている山を拾う。定常な共振や電源ハムを見つける。 */
function findPeaks(spectrum, lowHz, highHz, minProminenceDb) {
  const peaks = [];
  const lo = Math.max(2, Math.ceil(lowHz / spectrum.binHz));
  const hi = Math.min(spectrum.db.length - 2, Math.floor(highHz / spectrum.binHz));
  const width = Math.max(6, Math.round(30 / spectrum.binHz));
  for (let i = lo; i <= hi; i += 1) {
    const value = spectrum.db[i];
    if (value < spectrum.db[i - 1] || value < spectrum.db[i + 1]) continue;
    const around = [];
    for (let o = -width * 4; o <= width * 4; o += 1) {
      if (Math.abs(o) <= width) continue;
      const j = i + o;
      if (j > 1 && j < spectrum.db.length) around.push(spectrum.db[j]);
    }
    if (!around.length) continue;
    around.sort((x, y) => x - y);
    const median = around[Math.floor(around.length / 2)];
    if (value - median >= minProminenceDb) {
      peaks.push({ hz: i * spectrum.binHz, db: value, prominence: value - median });
    }
  }
  peaks.sort((a, b) => b.prominence - a.prominence);
  // 近接した山は一つにまとめる。
  const merged = [];
  for (const peak of peaks) {
    if (merged.some((m) => Math.abs(m.hz - peak.hz) < 25)) continue;
    merged.push(peak);
    if (merged.length >= 8) break;
  }
  return merged;
}

function loadRecordings(dir) {
  const files = fs.readdirSync(dir);
  const out = [];
  for (const file of files.filter((f) => f.endsWith(".jsonl"))) {
    const parsed = core.fromJsonl(fs.readFileSync(path.join(dir, file), "utf8"));
    const id = parsed.session.session_id;
    const wav = files.find((f) => f.endsWith(".wav") && f.includes(id));
    if (!wav) continue;
    const decoded = decodeWav(fs.readFileSync(path.join(dir, wav)));
    const ua = parsed.session.browser.user_agent || "";
    const platform = /CrOS/.test(ua) ? "ChromeOS" : (/Windows/.test(ua) ? "Windows" : "Android");
    out.push({
      id,
      label: `${parsed.session.context.device_label} (${platform})`,
      session: parsed.session,
      takes: parsed.takes,
      samples: decoded.samples,
      trackSettings: parsed.session.audio ? parsed.session.audio.track_settings : {}
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

function main(argv) {
  const dir = path.resolve(argv[0] || "data/lab-recordings/test_4device");
  const recordings = loadRecordings(dir);
  if (recordings.length < 2) {
    process.stderr.write("2 本以上の録音が要ります。\n");
    return 1;
  }

  for (const rec of recordings) rec.env = envelope(rec.samples);

  // 頭出し。最初の 1 本を基準にする。
  const ref = recordings[0];
  ref.lag = 0;
  for (const rec of recordings.slice(1)) {
    rec.lag = findLag(ref.env, rec.env).lagSamples;
  }

  process.stdout.write("=== 頭出し (相互相関) ===\n");
  for (const rec of recordings) {
    process.stdout.write(`  ${rec.label.padEnd(24)} 基準との差 ${(rec.lag / SR).toFixed(3)} 秒\n`);
  }

  // 共通区間を取る。全端末が音を持っている範囲だけを比べる。
  let from = 0;
  let to = Infinity;
  for (const rec of recordings) {
    from = Math.max(from, Math.max(0, rec.lag));
    to = Math.min(to, rec.samples.length + Math.min(0, rec.lag));
  }
  const span = to - from;
  process.stdout.write(`  共通区間 ${(span / SR).toFixed(1)} 秒\n\n`);

  // 各端末の同じ実時間の区間を切り出す。
  for (const rec of recordings) {
    rec.slice = rec.samples.subarray(from - rec.lag, to - rec.lag);
    rec.sliceEnv = envelope(rec.slice);
  }

  // 静音フレームは「基準端末で静かだった時刻」で決める。端末ごとに決めると
  // 別々の時刻を比べることになり、雑音の比較にならない。
  const refEnv = ref.sliceEnv;
  const sorted = Array.from(refEnv).sort((a, b) => a - b);
  const quietThreshold = sorted[Math.floor(sorted.length * 0.25)];
  const isQuiet = (start) => {
    const i = Math.floor(start / ENVELOPE_HOP);
    for (let k = i; k < i + FRAME / ENVELOPE_HOP && k < refEnv.length; k += 1) {
      if (refEnv[k] > quietThreshold) return false;
    }
    return true;
  };
  const isLoud = (start) => {
    const i = Math.floor(start / ENVELOPE_HOP);
    let peak = 0;
    for (let k = i; k < i + FRAME / ENVELOPE_HOP && k < refEnv.length; k += 1) {
      if (refEnv[k] > peak) peak = refEnv[k];
    }
    return peak > sorted[Math.floor(sorted.length * 0.9)];
  };

  process.stdout.write("=== 入力レベル ===\n");
  process.stdout.write("  端末                      全体RMS   ピーク  静音時RMS  クリップ  DC offset\n");
  for (const rec of recordings) {
    let peak = 0;
    let sum = 0;
    let clipped = 0;
    let dc = 0;
    for (let i = 0; i < rec.slice.length; i += 1) {
      const v = rec.slice[i];
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a >= 0.999) clipped += 1;
      sum += v * v;
      dc += v;
    }
    rec.rms = Math.sqrt(sum / rec.slice.length);
    const quietSorted = Array.from(rec.sliceEnv).sort((a, b) => a - b);
    rec.quietRms = quietSorted[Math.floor(quietSorted.length * 0.1)];
    process.stdout.write(
      `  ${rec.label.padEnd(24)} ${db(rec.rms).toFixed(1).padStart(7)} `
      + `${db(peak).toFixed(1).padStart(7)} ${db(rec.quietRms).toFixed(1).padStart(9)} `
      + `${String(clipped).padStart(8)} ${(dc / rec.slice.length).toExponential(1).padStart(10)}\n`
    );
  }

  // 帯域別。静音区間と演奏区間の両方を出す。
  for (const [title, picker] of [["静音区間 (演奏していない時刻)", isQuiet], ["演奏区間", isLoud]]) {
    process.stdout.write(`\n=== 平均スペクトル: ${title} [dB] ===\n`);
    process.stdout.write(`  端末                    ${BANDS.map((b) => b[0].padStart(15)).join("")}\n`);
    for (const rec of recordings) {
      const spec = averageSpectrum(rec.slice, 0, rec.slice.length, picker);
      if (!spec) continue;
      rec[picker === isQuiet ? "quietSpec" : "loudSpec"] = spec;
      const cells = BANDS.map(([, lo, hi]) => {
        const v = bandLevel(spec, lo, hi);
        return (v === null ? "-" : v.toFixed(1)).padStart(15);
      });
      process.stdout.write(`  ${rec.label.padEnd(22)}${cells.join("")}\n`);
    }
  }

  // 出題音域の SNR。ここが検出の可否をいちばん素直に表す。
  process.stdout.write("\n=== 出題音域 (250-700Hz) の SNR と、低域の被り ===\n");
  process.stdout.write("  端末                     演奏-静音 SNR   低域(20-120)/音域 比  120-250/音域 比\n");
  for (const rec of recordings) {
    if (!rec.quietSpec || !rec.loudSpec) continue;
    const music = bandLevel(rec.loudSpec, 250, 700);
    const quietMusic = bandLevel(rec.quietSpec, 250, 700);
    const lowLoud = bandLevel(rec.loudSpec, 20, 120);
    const midLoud = bandLevel(rec.loudSpec, 120, 250);
    process.stdout.write(
      `  ${rec.label.padEnd(24)} ${(music - quietMusic).toFixed(1).padStart(9)} dB `
      + `${(lowLoud - music).toFixed(1).padStart(16)} dB ${(midLoud - music).toFixed(1).padStart(14)} dB\n`
    );
  }

  // 定常な山。R5G の「謎の雑音」が端末固有かどうかはここに出る。
  process.stdout.write("\n=== 静音区間に立っている定常な山 (突出 6dB 以上) ===\n");
  for (const rec of recordings) {
    if (!rec.quietSpec) continue;
    const peaks = findPeaks(rec.quietSpec, 20, 1000, 6);
    const text = peaks.length
      ? peaks.map((p) => `${p.hz.toFixed(0)}Hz(+${p.prominence.toFixed(0)})`).join("  ")
      : "なし";
    process.stdout.write(`  ${rec.label.padEnd(24)} ${text}\n`);
  }

  process.stdout.write("\n=== マイク設定 (端末が実際に適用した値) ===\n");
  for (const rec of recordings) {
    const s = rec.trackSettings || {};
    process.stdout.write(
      `  ${rec.label.padEnd(24)} AGC=${s.autoGainControl} NS=${s.noiseSuppression} `
      + `EC=${s.echoCancellation} latency=${s.latency} sampleSize=${s.sampleSize}\n`
    );
  }

  return 0;
}

module.exports = { envelope, findLag, averageSpectrum, bandLevel, findPeaks, loadRecordings };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
