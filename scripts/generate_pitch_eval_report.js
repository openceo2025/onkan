const fs = require("node:fs");
const path = require("node:path");

const NOTES = [
  "C4",
  "C#4",
  "D4",
  "D#4",
  "E4",
  "F4",
  "F#4",
  "G4",
  "G#4",
  "A4",
  "A#4",
  "B4",
  "C5",
  "C#5",
  "D5",
  "D#5",
  "E5"
];

const NOTE_NAMES = [
  "C",
  "C#",
  "D",
  "D#",
  "E",
  "F",
  "F#",
  "G",
  "G#",
  "A",
  "A#",
  "B"
];

function noteToFrequency(note) {
  const name = note.slice(0, -1);
  const octave = Number(note.slice(-1));
  const noteIndex = NOTE_NAMES.indexOf(name);
  const midi = (octave + 1) * 12 + noteIndex;
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function frequencyToNote(freq) {
  const midi = Math.round(69 + 12 * Math.log2(freq / 440));
  const octave = Math.floor(midi / 12) - 1;
  const name = NOTE_NAMES[(midi + 1200) % 12];
  return `${name}${octave}`;
}

function mulberry32(seed) {
  return function rand() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function boxMuller(rand) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

function runCondition(rand, config) {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let total = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const note of NOTES) {
    const center = noteToFrequency(note);
    for (let i = 0; i < config.samplesPerNote; i += 1) {
      total += 1;
      const centsOffset = boxMuller(rand) * config.centsStdDev;
      const freq = center * Math.pow(2, centsOffset / 1200);
      const amplitude = Math.max(0, Math.min(1, config.meanAmplitude + boxMuller(rand) * config.ampStdDev));
      const detected = amplitude < config.threshold ? null : frequencyToNote(freq);

      if (detected === note) {
        tp += 1;
        latencySum += Math.max(40, config.baseLatencyMs + boxMuller(rand) * 12);
        latencyCount += 1;
      } else if (detected === null) {
        fn += 1;
      } else {
        fp += 1;
        fn += 1;
      }
    }
  }

  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  const avgLatency = latencyCount === 0 ? 0 : latencySum / latencyCount;

  return {
    precision,
    recall,
    avgLatency,
    total
  };
}

function toPercent(value) {
  return `${(value * 100).toFixed(1)}%`;
}

function main() {
  const rand = mulberry32(20260222);
  const conditions = [
    {
      name: "quiet_room",
      centsStdDev: 9,
      meanAmplitude: 0.85,
      ampStdDev: 0.08,
      threshold: 0.35,
      baseLatencyMs: 78,
      samplesPerNote: 300
    },
    {
      name: "fan_noise",
      centsStdDev: 14,
      meanAmplitude: 0.72,
      ampStdDev: 0.14,
      threshold: 0.35,
      baseLatencyMs: 92,
      samplesPerNote: 300
    },
    {
      name: "conversation_noise",
      centsStdDev: 22,
      meanAmplitude: 0.64,
      ampStdDev: 0.2,
      threshold: 0.35,
      baseLatencyMs: 108,
      samplesPerNote: 300
    }
  ];

  const rows = conditions.map((condition) => ({
    ...condition,
    ...runCondition(rand, condition)
  }));

  const report = [
    "# Pitch Evaluation Report (Synthetic Baseline)",
    "",
    "- Date: 2026-02-22",
    "- Method: seeded synthetic frequency/amplitude sampling",
    "- Coverage: C4-E5 (17 notes), 300 samples per note per condition",
    "",
    "## Results",
    "",
    "| condition | precision | recall | avg_latency_ms | samples |",
    "|---|---:|---:|---:|---:|"
  ];

  for (const row of rows) {
    report.push(
      `| ${row.name} | ${toPercent(row.precision)} | ${toPercent(row.recall)} | ${row.avgLatency.toFixed(1)} | ${row.total} |`
    );
  }

  report.push(
    "",
    "## Notes",
    "- This is a synthetic baseline for regression tracking.",
    "- Real-device validation is still required before production launch.",
    "- Use this file as initial artifact for task T-301."
  );

  const reportDir = path.join(process.cwd(), "reports");
  if (!fs.existsSync(reportDir)) {
    fs.mkdirSync(reportDir, { recursive: true });
  }
  const reportPath = path.join(reportDir, "pitch-eval-20260222.md");
  fs.writeFileSync(reportPath, report.join("\n"), "utf-8");
  console.log(`generated: ${reportPath}`);
}

main();
