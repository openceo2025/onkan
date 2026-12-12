const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
// T-604: engine ID と dirty marker の求め方を2箇所に書かない。
// 合成レポートと外部コーパスレポートで同じ ID が出ることに意味がある。
const { computeEngineId, jstTimestamp, isWorktreeDirty } = require("./run_pitch_corpus.js");

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const NOTES = Array.from({ length: 17 }, (_, index) => OnkanPitchEngine.midiToName(60 + index));
const FRAME_SIZE = 4096;
const SPEC_BINS = FRAME_SIZE / 2;
const OPTIONS = { ...OnkanPitchEngine.__test.defaults };

function mulberry32(seed) {
  return function random() {
    let value = (seed += 0x6d2b79f5);
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function noteToFrequency(note) {
  const match = note.match(/^([A-G]#?)(-?\d+)$/);
  const midi = (Number(match[2]) + 1) * 12 + NOTE_NAMES.indexOf(match[1]);
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function frequencyToNote(frequency) {
  const midi = Math.round(69 + 12 * Math.log2(frequency / 440));
  return OnkanPitchEngine.midiToName(midi);
}

function addPeak(spectrum, frequency, db, binHz) {
  const center = Math.round(frequency / binHz);
  for (let offset = -1; offset <= 1; offset += 1) {
    const index = center + offset;
    if (index >= 0 && index < spectrum.length) {
      spectrum[index] = Math.max(spectrum[index], db - Math.abs(offset) * 6);
    }
  }
}

function makeCase(random, note, sampleRate, condition) {
  const cents = (random() * 2 - 1) * condition.detuneCents;
  const baseFrequency = noteToFrequency(note) * Math.pow(2, cents / 1200);
  const harmonics = condition.harmonics.map((value) => Math.max(0, value * (0.88 + random() * 0.24)));
  const frame = new Float32Array(FRAME_SIZE);
  for (let index = 0; index < frame.length; index += 1) {
    let value = 0;
    for (let harmonic = 0; harmonic < harmonics.length; harmonic += 1) {
      value += harmonics[harmonic] * Math.sin(
        2 * Math.PI * baseFrequency * (harmonic + 1) * index / sampleRate + harmonic * 0.19
      );
    }
    value *= condition.level;
    value += (random() * 2 - 1) * condition.timeNoise;
    frame[index] = value;
  }

  const spectrum = new Float32Array(SPEC_BINS);
  spectrum.fill(condition.noiseDb);
  const binHz = (sampleRate / 2) / spectrum.length;
  const strongest = Math.max(...harmonics, 1e-6);
  harmonics.forEach((amplitude, index) => {
    if (!(amplitude > 0)) return;
    let db = -30 + 20 * Math.log10(amplitude / strongest);
    if (index === 0) db += condition.fundamentalExtraDb;
    addPeak(spectrum, baseFrequency * (index + 1), db, binHz);
  });
  return { frame, spectrum, binHz };
}

function isAccepted(pitch) {
  if (!pitch || pitch.ambiguous) return false;
  const strongPeriodic = pitch.clarity >= 0.90 && pitch.margin >= 0.08 && pitch.octaveMargin >= 0.08;
  return pitch.clarity >= OPTIONS.clarityStart &&
    pitch.score >= OPTIONS.pitchScoreStart &&
    pitch.margin >= OPTIONS.candidateMarginStart &&
    pitch.octaveMargin >= OPTIONS.octaveMarginStart &&
    (!pitch.hasSpectrum || pitch.spectralConfidence >= OPTIONS.spectralStartMin || strongPeriodic);
}

function evaluateCondition(random, condition) {
  const result = { total: 0, exact: 0, rejected: 0, octaveErrors: 0, otherErrors: 0 };
  for (const sampleRate of [44100, 48000]) {
    for (const note of NOTES) {
      for (let take = 0; take < 4; take += 1) {
        const fixture = makeCase(random, note, sampleRate, condition);
        const pitch = OnkanPitchEngine.__test.analyzePitchFrame(
          fixture.frame,
          sampleRate,
          fixture.spectrum,
          fixture.binHz,
          OPTIONS,
          "db"
        );
        result.total += 1;
        if (!isAccepted(pitch)) {
          result.rejected += 1;
          continue;
        }
        const detected = frequencyToNote(pitch.frequency);
        if (detected === note) {
          result.exact += 1;
        } else {
          const expectedMidi = Math.round(OnkanPitchEngine.frequencyToMidi(noteToFrequency(note)));
          const detectedMidi = Math.round(OnkanPitchEngine.frequencyToMidi(pitch.frequency));
          if (Math.abs(detectedMidi - expectedMidi) % 12 === 0) result.octaveErrors += 1;
          else result.otherErrors += 1;
        }
      }
    }
  }
  return result;
}

function evaluateOutOfRange(random) {
  const notes = ["C3", "E3", "G3", "C6", "E6"];
  let total = 0;
  let foldedIntoLesson = 0;
  for (const note of notes) {
    for (let take = 0; take < 8; take += 1) {
      const fixture = makeCase(random, note, 48000, {
        harmonics: [1, 0.58, 0.34, 0.21, 0.13],
        fundamentalExtraDb: 0,
        level: 0.10,
        timeNoise: 0.0015,
        noiseDb: -88,
        detuneCents: 5
      });
      const pitch = OnkanPitchEngine.__test.analyzePitchFrame(
        fixture.frame, 48000, fixture.spectrum, fixture.binHz, OPTIONS, "db"
      );
      total += 1;
      if (pitch && isAccepted(pitch)) {
        const midi = Math.round(OnkanPitchEngine.frequencyToMidi(pitch.frequency));
        if (midi >= OPTIONS.minMidi && midi <= OPTIONS.maxMidi) foldedIntoLesson += 1;
      }
    }
  }
  return { total, foldedIntoLesson };
}

function percent(numerator, denominator) {
  return denominator ? `${(100 * numerator / denominator).toFixed(1)}%` : "-";
}

// ---- T-605: 二段階検出の自動KPI ----
//
// 打鍵位置が既知の合成 PCM を createProcessor へ流し、
// attack 時刻の誤差と、attack から terminal pitch までの遅延を測る。
// 実機での可視遅延は T-609 の責務であり、この数字は退行防止のためのもの。

function renderTwoStagePcm(notes, sampleRate) {
  const lengthMs = notes[notes.length - 1].startMs + notes[notes.length - 1].durationMs + 400;
  const length = Math.round((lengthMs / 1000) * sampleRate);
  const pcm = new Float32Array(length);
  const random = mulberry32(20260810);
  for (let i = 0; i < length; i += 1) pcm[i] = (random() * 2 - 1) * 0.0006;

  for (const note of notes) {
    const start = Math.round((note.startMs / 1000) * sampleRate);
    const end = Math.min(length, start + Math.round((note.durationMs / 1000) * sampleRate));
    const attackSamples = Math.max(1, Math.round(0.004 * sampleRate));
    const decaySamples = Math.max(1, Math.round(0.9 * sampleRate));
    const harmonics = [1, 0.55, 0.32, 0.2, 0.12];
    for (let i = start; i < end; i += 1) {
      const since = i - start;
      const time = since / sampleRate;
      const envelope = (since < attackSamples ? since / attackSamples : 1) * Math.exp(-since / decaySamples);
      let value = 0;
      for (let h = 0; h < harmonics.length; h += 1) {
        value += harmonics[h] * Math.sin(2 * Math.PI * note.frequency * (h + 1) * time + h * 0.19);
      }
      pcm[i] += value * 0.22 * envelope;
    }
  }
  return pcm;
}

function evaluateTwoStage(sampleRate) {
  const notes = NOTES.map((note, index) => ({
    startMs: 300 + index * 700,
    durationMs: 500,
    frequency: noteToFrequency(note),
    expected: note
  }));
  const pcm = renderTwoStagePcm(notes, sampleRate);

  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    onEvent: (event) => events.push(event)
  });
  processor.pushSamples(pcm, 0);
  processor.flush();

  const attacks = events.filter((event) => event.type === "attack");
  const terminals = events.filter((event) => event.type === "pitch");
  const resolved = terminals.filter((event) => event.status === "resolved");

  const attackErrors = attacks
    .map((attack, index) => (notes[index] ? attack.timestamp_ms - notes[index].startMs : null))
    .filter((value) => value !== null);
  const latencies = terminals.map((event) => event.latencyMs);
  const correct = resolved.filter((event, index) => notes[index] && event.rawNote === notes[index].expected);
  const orphaned = attacks.filter((attack) => !terminals.some((t) => t.attack_id === attack.attack_id));
  const deadline = OPTIONS.pitchDecisionDeadlineMs + (OPTIONS.pitchDeadlineExtensionMs || 0);

  return {
    sampleRate,
    expectedAttacks: notes.length,
    attacks: attacks.length,
    terminals: terminals.length,
    orphanedAttacks: orphaned.length,
    overDeadline: latencies.filter((value) => value > deadline).length,
    maxAttackErrorMs: attackErrors.length ? Math.max(...attackErrors.map(Math.abs)) : null,
    maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
    resolved: resolved.length,
    correct: correct.length
  };
}

function formatMs(value) {
  return value === null ? "-" : `${value.toFixed(1)} ms`;
}

// ---- T-606: 音色別のオクターブ誤検出 ----
//
// tests/fixtures/pitch/octave-cases.js の 6 音色を createProcessor へ流す。
// 上の 4 condition は 1 フレームだけを analyzePitchFrame へ渡す評価なので、
// 状態機械と二段階確定を通した音色別の結果はここでしか見えない。
// 係数は偶数 MIDI (train) だけで選び、奇数 MIDI (holdout) で採否を判定した。

function evaluateOctaveCorpus() {
  const { listCases, renderCase } = require("../tests/fixtures/pitch/octave-cases.js");
  const byTimbre = new Map();
  const splits = { train: { total: 0, exact: 0 }, holdout: { total: 0, exact: 0 } };

  for (const sampleRate of [44100, 48000]) {
    for (const testCase of listCases()) {
      const events = [];
      const processor = OnkanPitchEngine.createProcessor({
        sampleRate,
        twoStage: true,
        emitObservations: false,
        calibrationMs: 0,
        onEvent: (event) => events.push(event)
      });
      processor.pushSamples(renderCase(testCase.timbre, testCase.note, sampleRate), 0);
      processor.flush();

      const terminal = events.find((event) => event.type === "pitch");
      const expectedMidi = Math.round(OnkanPitchEngine.frequencyToMidi(noteToFrequency(testCase.note)));
      let outcome = "no_output";
      if (terminal && terminal.status === "resolved") {
        if (terminal.rawMidi === expectedMidi) outcome = "exact";
        else outcome = Math.abs(terminal.rawMidi - expectedMidi) % 12 === 0 ? "octave" : "other";
      }

      if (!byTimbre.has(testCase.timbreId)) {
        byTimbre.set(testCase.timbreId, {
          label: testCase.label, control: testCase.control,
          total: 0, exact: 0, accepted: 0, octave: 0, other: 0, noOutput: 0
        });
      }
      const row = byTimbre.get(testCase.timbreId);
      row.total += 1;
      if (outcome === "no_output") row.noOutput += 1;
      else row.accepted += 1;
      if (outcome === "exact") row.exact += 1;
      if (outcome === "octave") row.octave += 1;
      if (outcome === "other") row.other += 1;

      const split = expectedMidi % 2 === 0 ? splits.train : splits.holdout;
      split.total += 1;
      if (outcome === "exact") split.exact += 1;
    }
  }
  return { rows: [...byTimbre.entries()], splits };
}

// ---- T-607: 無音・雑音・減衰・連打の自動KPI ----
//
// tests/fixtures/pitch/noise-cases.js の 10 シーンを createProcessor へ流す。
// 採点は tests/helpers/noise-kpi.js を共有し、tests/noise.test.js と同じ数え方にする。
// 期待音は検出器へ渡さず、PCM を流し終えたあとに突き合わせるだけである。

function evaluateNoiseScenes() {
  const { runScene, sceneIds } = require("../tests/helpers/noise-kpi.js");
  const rows = [];
  const gated = { attacks: 0, accepted: 0, minutes: 0 };
  const positive = { intended: 0, exact: 0, noOutput: 0, duplicates: 0 };
  const attackErrors = [];

  for (const id of sceneIds()) {
    const runs = [44100, 48000].map((rate) => runScene(id, rate));
    const sum = (pick) => runs.reduce((total, run) => total + pick(run), 0);
    const row = {
      id,
      label: runs[0].label,
      kind: runs[0].kind,
      gatesFalseAttack: runs[0].gatesFalseAttack,
      minutes: sum((run) => run.minutes),
      intended: sum((run) => run.intended),
      attacks: sum((run) => run.attacks),
      detected: sum((run) => run.detected),
      exact: sum((run) => run.exact),
      noOutput: sum((run) => run.noOutput),
      duplicates: sum((run) => run.duplicates),
      falseAttacks: sum((run) => run.falseAttacks),
      falseAccepted: sum((run) => run.falseAccepted),
      calibrations: runs[0].calibrations.map((event) => event.status)
    };
    rows.push(row);

    if (row.kind === "negative" && row.gatesFalseAttack) {
      gated.attacks += row.falseAttacks;
      gated.accepted += row.falseAccepted;
      gated.minutes += row.minutes;
    }
    if (row.kind === "positive") {
      positive.intended += row.intended;
      positive.exact += row.exact;
      positive.noOutput += row.noOutput;
      positive.duplicates += row.duplicates;
      for (const run of runs) {
        for (const note of run.notes) {
          if (note.attackErrorMs !== null) attackErrors.push(Math.abs(note.attackErrorMs));
        }
      }
    }
  }

  attackErrors.sort((a, b) => a - b);
  const quantile = (ratio) =>
    attackErrors.length ? attackErrors[Math.min(attackErrors.length - 1, Math.floor(attackErrors.length * ratio))] : null;

  return {
    rows,
    gated,
    positive,
    attackP50: quantile(0.5),
    attackP95: quantile(0.95)
  };
}

function main() {
  const random = mulberry32(20260719);
  const conditions = [
    {
      name: "clean_harmonic",
      harmonics: [1, 0.52, 0.31, 0.20, 0.13],
      fundamentalExtraDb: 0,
      level: 0.10,
      timeNoise: 0.0008,
      noiseDb: -92,
      detuneCents: 5
    },
    {
      name: "dominant_second_harmonic",
      harmonics: [0.42, 1, 0.70, 0.46, 0.25],
      fundamentalExtraDb: -18,
      level: 0.075,
      timeNoise: 0.0015,
      noiseDb: -88,
      detuneCents: 7
    },
    {
      name: "quiet_distant_input",
      harmonics: [1, 0.48, 0.28, 0.17],
      fundamentalExtraDb: 0,
      level: 0.020,
      timeNoise: 0.0025,
      noiseDb: -72,
      detuneCents: 8
    },
    {
      name: "nearly_missing_fundamental",
      harmonics: [0.05, 1, 0.66, 0.43, 0.25],
      fundamentalExtraDb: -32,
      level: 0.070,
      timeNoise: 0.0018,
      noiseDb: -84,
      detuneCents: 8
    }
  ];
  const rows = conditions.map((condition) => ({ condition: condition.name, ...evaluateCondition(random, condition) }));
  const outOfRange = evaluateOutOfRange(random);
  const twoStage = [44100, 48000].map((rate) => evaluateTwoStage(rate));
  const octaveCorpus = evaluateOctaveCorpus();
  const noise = evaluateNoiseScenes();
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date()).replaceAll("-", "");
  const timestamp = jstTimestamp();
  const engineId = computeEngineId();
  const dirty = isWorktreeDirty();
  const report = [
    "# Pitch Detection Regression Report",
    "",
    `- Date: ${date}`,
    `- Run: ${timestamp} JST`,
    `- Engine: \`pitch-engine.js\` sha256 ${engineId}${dirty ? " (**worktree dirty**)" : ""}`,
    "- Detector under test: `OnkanPitchEngine.__test.analyzePitchFrame` (actual MPM + spectral candidate code)",
    "- Sample rates: 44.1 kHz and 48 kHz",
    "- Coverage: C4-E5, 4 takes per note/rate/condition",
    "",
    "| condition | exact recall | safe rejection | octave error | other error | frames |",
    "|---|---:|---:|---:|---:|---:|",
    ...rows.map((row) => `| ${row.condition} | ${percent(row.exact, row.total)} | ${percent(row.rejected, row.total)} | ${percent(row.octaveErrors, row.total)} | ${percent(row.otherErrors, row.total)} | ${row.total} |`),
    "",
    `Out-of-range octave fold check: **${outOfRange.foldedIntoLesson}/${outOfRange.total}** C3-E3/C6-E6 probes were incorrectly folded into the accepted C4-E5 lesson range.`,
    "",
    "## Two-stage detection (T-605)",
    "",
    `Ascending C4-E5 sweep pushed through \`OnkanPitchEngine.createProcessor({ twoStage: true })\`. Decision deadline: ${OPTIONS.pitchDecisionDeadlineMs} ms after the attack, extended once by ${OPTIONS.pitchDeadlineExtensionMs || 0} ms for strikes whose last window already met the acceptance gates.`,
    "",
    "| sample rate | attacks | orphaned attacks | max attack error | max terminal latency | over deadline | terminal note correct |",
    "|---|---:|---:|---:|---:|---:|---:|",
    ...twoStage.map((row) => [
      `| ${row.sampleRate} Hz`,
      `${row.attacks} / ${row.expectedAttacks}`,
      `${row.orphanedAttacks}`,
      formatMs(row.maxAttackErrorMs),
      formatMs(row.maxLatencyMs),
      `${row.overDeadline}`,
      `${row.correct} / ${row.expectedAttacks} |`
    ].join(" | ")),
    "",
    "- Orphaned attacks must stay 0: every attack has to produce exactly one terminal pitch.",
    "- Attack error is measured against the synthetic keystroke position, so it excludes microphone and OS latency. Live visible latency is a T-609 measurement.",
    "",
    "## Octave corpus by timbre (T-606)",
    "",
    "`tests/fixtures/pitch/octave-cases.js` pushed through `createProcessor({ twoStage: true })`, 17 semitones x 2 sample rates per timbre.",
    "",
    "| timbre | exact recall | accepted accuracy | coverage | octave error | other error |",
    "|---|---:|---:|---:|---:|---:|",
    ...octaveCorpus.rows.map(([id, row]) => [
      `| \`${id}\`${row.control ? " (control)" : ""}`,
      percent(row.exact, row.total),
      percent(row.exact, row.accepted),
      percent(row.accepted, row.total),
      `${row.octave}`,
      `${row.other} |`
    ].join(" | ")),
    "",
    `Train (even MIDI) exact recall: **${percent(octaveCorpus.splits.train.exact, octaveCorpus.splits.train.total)}**. ` +
    `Holdout (odd MIDI) exact recall: **${percent(octaveCorpus.splits.holdout.exact, octaveCorpus.splits.holdout.total)}**. ` +
    "Coefficients were selected on train only; holdout decided acceptance.",
    "",
    "- Octave error must stay 0 for every timbre, control and non-control alike.",
    "- The three non-control timbres are the ones that reproduced the reported one-octave-high failure before T-606.",
    "- This corpus is 100% synthetic. Passing it is regression evidence, not proof on a real electronic piano; that is T-609.",
    "",
    "## Noise, decay and repeated strikes (T-607)",
    "",
    "`tests/fixtures/pitch/noise-cases.js` pushed through `createProcessor({ twoStage: true })`, " +
    "each scene at 44.1 kHz and 48 kHz. Counts below are the sum of both rates.",
    "",
    "| scene | kind | intended | attacks | exact | no-output | duplicate | false attack | false accepted |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|",
    ...noise.rows.map((row) => [
      `| \`${row.id}\``,
      row.kind === "negative" ? (row.gatesFalseAttack ? "negative (gated)" : "negative (measured)") : "positive",
      row.kind === "negative" ? "-" : `${row.intended}`,
      `${row.attacks}`,
      row.kind === "negative" ? "-" : `${row.exact}`,
      row.kind === "negative" ? "-" : `${row.noOutput}`,
      row.kind === "negative" ? "-" : `${row.duplicates}`,
      `${row.falseAttacks}`,
      `${row.falseAccepted} |`
    ].join(" | ")),
    "",
    `Gated negative corpus: **${noise.gated.attacks} false attacks** and **${noise.gated.accepted} false accepted** ` +
    `over ${noise.gated.minutes.toFixed(2)} minutes ` +
    `= ${(noise.gated.attacks / noise.gated.minutes).toFixed(3)}/min and ` +
    `${(noise.gated.accepted / noise.gated.minutes).toFixed(3)}/min ` +
    "(limits 0.1/min and 0.05/min).",
    "",
    `Intended strikes: **${noise.positive.exact}/${noise.positive.intended} exact**, ` +
    `no-output ${percent(noise.positive.noOutput, noise.positive.intended)} (limit 2%), ` +
    `duplicate ${percent(noise.positive.duplicates, noise.positive.intended)} (limit 0.1%). ` +
    `Attack timestamp error p50 ${formatMs(noise.attackP50)}, p95 ${formatMs(noise.attackP95)} ` +
    "(limits 8 ms and 20 ms).",
    "",
    "- `speech_nearby` is measured but not gated on false attack. A syllable onset is a real acoustic onset, " +
    "and the completion plan section 3.2 only promises suppression of steady noise and short impacts. " +
    "What is gated for speech is that it never becomes an answerable C4-E5 pitch.",
    "- `environment_surge` produces one attack at the moment the air conditioner ramps up (flux 6.4 dB). " +
    "The weakest real strike in this corpus has flux 8.2 dB, so raising `attackFluxDb` would leave only 1 dB of " +
    "headroom against soft restrikes. The gate stays at 6.0 dB and this attack is a recorded limitation; " +
    "it produces no answerable pitch, and a recalibration request follows 1.2 s later.",
    "- The noise floor never learns a held note or its release tail, so a decaying note cannot raise the gate " +
    "that the next quiet strike has to clear.",
    "- These scenes are 100% synthetic. Live household noise is a T-609 measurement.",
    "",
    "## Interpretation",
    "",
    "- This report now executes the real detector. The 2026-02-22 report only rounded generated frequencies and is retained as historical data, not detector evidence.",
    "- Safe rejection is intentional for acoustically ambiguous frames; it is preferable to consuming a lesson question with a guessed octave.",
    "- Unit tests separately cover the 17 bundled WAV samples, display-rate-independent onset timing, octave-change hysteresis, and shared-engine-copy equality.",
    "- Synthetic results are regression evidence only. Commercial readiness still requires the mobile/electronic-piano recording matrix in `docs/PITCH_EVAL_PLAN.md`.",
    ""
  ].join("\n");
  const reportDir = path.join(process.cwd(), "reports");
  fs.mkdirSync(reportDir, { recursive: true });
  // T-604: 同日に2回走らせても上書きしない。係数を動かした前後を並べて見るため、
  // 名前に engine ID と dirty marker を入れて「どのコードの結果か」を残す。
  const reportPath = path.join(reportDir, `pitch-eval-${timestamp}-${engineId}${dirty ? "-dirty" : ""}.md`);
  fs.writeFileSync(reportPath, report, "utf8");
  console.log(report);
  console.log(`Report written: ${reportPath}`);
}

main();
