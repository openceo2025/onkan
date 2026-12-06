"use strict";

/**
 * 同時収録した複数端末の録音から、実音の回帰フィクスチャを切り出す。
 *
 * 採用するのは「3 台が独立に同じ音名を出した打鍵」だけである。出題列にも
 * 打鍵ミスにも依存しない正解ラベルが、その一致そのものから得られる。
 * 合成音のフィクスチャでは掴めない実マイク・実室内の性質を、係数を触ったときの
 * 退行検出へ持ち込むのが目的である。
 *
 * 生録音は再配布しないので repo へ入れない。ここで切り出す短い抜粋だけを同梱する。
 */

const fs = require("node:fs");
const path = require("node:path");

const replay = require("./replay_lab_recordings.js");
const { decodeWav } = require("./run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");

const REPO_ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(REPO_ROOT, "tests", "fixtures", "pitch");
const SR = 48000;

// 抜粋の長さ。打鍵前は attack 検出が基準レベルを掴むために要る。
// 打鍵後は 2 段階判定の締切 250ms と、最後の窓が要る 85ms を賄う。
const PRE_MS = 300;
const POST_MS = 420;
const MATCH_TOLERANCE_MS = 200;

function encodePcm16(samples, sampleRate) {
  const bytes = samples.length * 2;
  const buffer = Buffer.alloc(44 + bytes);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + bytes, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(bytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    let v = samples[i];
    if (!isFinite(v)) v = 0;
    if (v > 1) v = 1;
    if (v < -1) v = -1;
    buffer.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buffer;
}

function loadDevice(dir, id, label) {
  const files = fs.readdirSync(dir);
  const wav = files.find((f) => f.includes(id) && f.endsWith(".wav"));
  const jsonl = files.find((f) => f.includes(id) && f.endsWith(".jsonl"));
  const decoded = decodeWav(fs.readFileSync(path.join(dir, wav)));
  const parsed = core.fromJsonl(fs.readFileSync(path.join(dir, jsonl), "utf8"));
  const detections = replay.replayStream(decoded.samples, decoded.sampleRate, {}).detections
    .filter((d) => d.lab_event && d.lab_event.raw_note)
    .map((d) => ({
      t: d.attack_time_ms,
      note: d.lab_event.raw_note,
      // 判定の余裕。小さいほど境界に近い＝係数を動かしたときに真っ先に裏返る。
      margin: Math.min(
        typeof d.pitch.margin === "number" ? d.pitch.margin : 1,
        typeof d.pitch.octaveMargin === "number" ? d.pitch.octaveMargin : 1
      )
    }));
  return { label, id, samples: decoded.samples, sampleRate: decoded.sampleRate, detections, parsed };
}

/** 検出時刻そのものから、基準に対する遅れを求める。 */
function bestLag(ref, other) {
  let best = 0;
  let bestHit = -1;
  for (const a of ref.detections) {
    for (const b of other.detections) {
      const lag = b.t - a.t;
      let hit = 0;
      for (const x of ref.detections) {
        if (other.detections.some((y) => Math.abs(y.t - (x.t + lag)) <= MATCH_TOLERANCE_MS)) hit += 1;
      }
      if (hit > bestHit) {
        bestHit = hit;
        best = lag;
      }
    }
  }
  return best;
}

function main(argv) {
  const dir = path.resolve(argv[0] || "data/lab-recordings/test_4device");
  const devices = [
    loadDevice(dir, "233556Z", "p20lite"),
    loadDevice(dir, "233559Z", "R5G"),
    loadDevice(dir, "233601Z", "chromebook")
  ];

  const ref = devices[0];
  ref.lag = 0;
  for (const d of devices.slice(1)) d.lag = bestLag(ref, d);

  // 基準の打鍵ごとに 3 台の音名を集め、全会一致だけを採用する。
  const strikes = [];
  for (const a of ref.detections) {
    const picks = devices.map((d) => {
      if (d === ref) return a;
      const want = a.t + d.lag;
      const m = d.detections
        .filter((y) => Math.abs(y.t - want) <= MATCH_TOLERANCE_MS)
        .sort((x, y) => Math.abs(x.t - want) - Math.abs(y.t - want))[0];
      return m || null;
    });
    if (picks.some((p) => p === null)) continue;
    const note = picks[0].note;
    if (!picks.every((p) => p.note === note)) continue;
    strikes.push({ note, picks });
  }

  // 音名ごとに 1 打鍵。全 17 音を揃えるのが目的で、同じ音を何度も入れない。
  //
  // 選ぶのは「判定の余裕がいちばん小さい」もの。
  //
  // 楽に当たっている打鍵をいくら集めても、係数を動かしたときに裏返らないので
  // 退行を検出できない。実際に「打鍵前がいちばん空いているもの」で作った版は、
  // オクターブ証拠の無効化・即時受理の復活・周期プローブの縮小のいずれも
  // 素通りさせた。境界に近い打鍵だけを残す。
  const marginOf = (strike) => Math.min(...strike.picks.map((p) => p.margin));
  const chosen = new Map();
  for (const s of strikes) {
    const prev = chosen.get(s.note);
    if (!prev || marginOf(s) < marginOf(prev)) chosen.set(s.note, s);
  }
  const notes = [...chosen.keys()].sort((a, b) => core.noteToMidi(a) - core.noteToMidi(b));

  process.stdout.write(`全会一致した打鍵 ${strikes.length} 件 / 採用した音名 ${notes.length} 個\n`);
  process.stdout.write(`  ${notes.join(" ")}\n`);

  const preSamples = Math.round((PRE_MS / 1000) * SR);
  const postSamples = Math.round((POST_MS / 1000) * SR);
  const clipLength = preSamples + postSamples;

  const manifest = { sample_rate: SR, pre_ms: PRE_MS, post_ms: POST_MS, clip_samples: clipLength, devices: [] };

  for (let di = 0; di < devices.length; di += 1) {
    const device = devices[di];
    const merged = new Float32Array(clipLength * notes.length);
    const items = [];
    for (let ni = 0; ni < notes.length; ni += 1) {
      const strike = chosen.get(notes[ni]);
      const at = Math.round((strike.picks[di].t / 1000) * SR);
      const from = at - preSamples;
      if (from < 0 || from + clipLength > device.samples.length) {
        throw new Error(`clip out of range for ${device.label} ${notes[ni]}`);
      }
      merged.set(device.samples.subarray(from, from + clipLength), ni * clipLength);
      items.push({
        note: notes[ni],
        index: ni,
        attack_offset_samples: preSamples,
        margin: Number(strike.picks[di].margin.toFixed(4))
      });
    }
    const file = `device-strikes-${device.label}.wav`;
    fs.writeFileSync(path.join(OUT_DIR, file), encodePcm16(merged, SR));
    manifest.devices.push({ label: device.label, file, items });
    const kb = (fs.statSync(path.join(OUT_DIR, file)).size / 1024).toFixed(0);
    process.stdout.write(`  ${device.label.padEnd(12)} ${file}  ${kb} KB\n`);
  }

  const js = [
    "\"use strict\";",
    "",
    "/**",
    " * 実音の回帰フィクスチャ。",
    " *",
    " * 3 台の端末で同時収録した同じ演奏から、3 台が独立に同じ音名を出した打鍵だけを",
    " * 抜き出したものである。正解ラベルはその一致そのものであり、出題列にも",
    " * 打鍵ミスにも依存しない。合成音では出ない実マイク・実室内の性質を、",
    " * 係数を触ったときの退行検出へ持ち込むために置いてある。",
    " *",
    " * 生成は scripts/build_device_strike_fixture.js。生録音は repo へ入れない。",
    " */",
    "",
    `module.exports = ${JSON.stringify(manifest, null, 2)};`,
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT_DIR, "device-strikes.js"), js, "utf8");
  process.stdout.write(`  manifest tests/fixtures/pitch/device-strikes.js\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
