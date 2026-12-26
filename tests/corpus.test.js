"use strict";

// T-604: 外部コーパスの台帳・分割・リプレイ・レポート命名のテスト。
//
// 生コーパス (data/pitch-eval/raw/) は再配布を避けるため Git に入れない。
// よってここでは「台帳とrunnerのロジック」だけを、その場で作る小さな
// fixture に対して検証する。実音源を流す評価は run_pitch_corpus.js の
// ローカル実行であり、CI のゲートにはしない。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const corpus = require("../scripts/run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");

const REPO_ROOT_FOR_TEST = path.join(__dirname, "..");

// ---- fixture ヘルパー ----

// 作った一時フォルダは、このファイルのテストが全部終わったら消す（WP-5。以前は消しておらず、
// 手元の %TEMP% に onkan-corpus-* が 1,000 個以上たまっていた）。
const createdDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-corpus-"));
  createdDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** 台帳の必須項目をすべて満たす、通るはずのエントリ。 */
function validEntry(overrides) {
  const entry = {
    source_id: "example",
    title: "Example Corpus",
    source_url: "https://example.org/corpus",
    version: "1.0",
    downloaded_at: "2026-08-12",
    sha256: "0".repeat(64),
    archive_file: "example.tar.gz",
    license_id: "CC-BY-4.0",
    license_version: "4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    license_proof_path: "data/pitch-eval/proof/example.html",
    license_proof_captured_at: "2026-08-12",
    attribution_text: "Example Author, CC BY 4.0",
    attribution_display_location: "reports/ and docs/LICENSE_POLICY.md",
    modification_notice: "none",
    commercial_use_allowed: true,
    redistribution_allowed: true,
    derivatives_allowed: true,
    usage_scope: "local_evaluation",
    conversion_notes: "none",
    additional_restrictions_added: false,
    corpus: {
      kind: "tinysol",
      audio_root: ".",
      metadata_file: "TinySOL_metadata.csv",
      split_policy: { unit: "instrument", holdout: ["Flute"] }
    }
  };
  return Object.assign(entry, overrides || {});
}

function writeLedger(dir, entries) {
  const file = path.join(dir, "sources.json");
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, sources: entries }, null, 2), "utf8");
  return file;
}

// ---- 台帳の検証 ----

test("the capture-rate holdout source outside the sources list passes the same ledger check", () => {
  // PR #3 が足した CC0 の項目（scripts/bench_upright_holdout.js が読む）は sources の外にあるので、
  // 台帳の検査を通らないまま残っていた（PR #3 の確認で見つかった点）。
  const ledger = require("../data/pitch-eval/sources.json");
  assert.ok(ledger.capture_rate_holdout, "capture_rate_holdout is present");
  assert.doesNotThrow(() => corpus.validateEntry(ledger.capture_rate_holdout));
});

test("ledger entry missing a required license field is rejected", () => {
  for (const field of [
    "source_url", "sha256", "license_id", "license_url",
    "license_proof_path", "license_proof_captured_at",
    "attribution_text", "modification_notice", "usage_scope", "conversion_notes"
  ]) {
    const entry = validEntry();
    delete entry[field];
    assert.throws(
      () => corpus.validateEntry(entry),
      new RegExp(field),
      `missing ${field} must be rejected`
    );
  }
});

test("ledger entry with additional restrictions on CC material is rejected", () => {
  assert.throws(
    () => corpus.validateEntry(validEntry({ additional_restrictions_added: true })),
    /additional_restrictions_added/
  );
});

test("a ci_fixture entry must be redistributable", () => {
  assert.throws(
    () => corpus.validateEntry(validEntry({ usage_scope: "ci_fixture", redistribution_allowed: false })),
    /redistribution/
  );
  assert.doesNotThrow(() => corpus.validateEntry(validEntry({ usage_scope: "ci_fixture" })));
});

test("non-commercial data cannot be used for anything but reference", () => {
  // docs/LICENSE_POLICY.md: NC-only data must not drive tuning, gates, CI or claims.
  assert.throws(
    () => corpus.validateEntry(validEntry({
      license_id: "CC-BY-NC-SA-4.0",
      commercial_use_allowed: false,
      usage_scope: "local_evaluation"
    })),
    /non-commercial/i
  );
  assert.doesNotThrow(() => corpus.validateEntry(validEntry({
    license_id: "CC-BY-NC-SA-4.0",
    commercial_use_allowed: false,
    redistribution_allowed: false,
    usage_scope: "reference_only"
  })));
});

test("loadLedger rejects duplicate source ids", () => {
  const dir = tempDir();
  const file = writeLedger(dir, [validEntry(), validEntry()]);
  assert.throws(() => corpus.loadLedger(file), /duplicate/i);
});

// ---- checksum ゲート ----

test("an archive whose sha256 does not match the ledger is never read", () => {
  const dir = tempDir();
  const archive = path.join(dir, "example.tar.gz");
  fs.writeFileSync(archive, "not the archive the ledger describes");
  assert.throws(
    () => corpus.verifySourceFile(validEntry(), archive),
    /sha256/
  );
});

test("verifySourceFile accepts the archive recorded in the ledger", () => {
  const dir = tempDir();
  const archive = path.join(dir, "example.tar.gz");
  const bytes = Buffer.from("deterministic archive bytes");
  fs.writeFileSync(archive, bytes);
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  assert.doesNotThrow(() => corpus.verifySourceFile(validEntry({ sha256 }), archive));
});

// ---- train / holdout 分割 ----

test("split is assigned per recording group, never per frame", () => {
  const policy = { unit: "instrument", holdout: ["Flute", "Violin"] };
  assert.equal(corpus.assignSplit({ instrument: "Flute", item_id: "a" }, policy), "holdout");
  assert.equal(corpus.assignSplit({ instrument: "Flute", item_id: "b" }, policy), "holdout");
  assert.equal(corpus.assignSplit({ instrument: "Oboe", item_id: "c" }, policy), "train");
});

test("no recording group appears on both sides of the split", () => {
  const items = [
    { item_id: "1", instrument: "Flute", expected_midi: 60 },
    { item_id: "2", instrument: "Flute", expected_midi: 61 },
    { item_id: "3", instrument: "Oboe", expected_midi: 60 },
    { item_id: "4", instrument: "Oboe", expected_midi: 61 }
  ];
  const policy = { unit: "instrument", holdout: ["Flute"] };
  const groups = new Map();
  for (const item of items) {
    const split = corpus.assignSplit(item, policy);
    const key = corpus.groupKey(item, policy);
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key).add(split);
  }
  for (const [key, splits] of groups) {
    assert.equal(splits.size, 1, `group ${key} leaked across the split`);
  }
});

test("a holdout name that matches no recording group is an error", () => {
  // 綴り間違いで holdout が空になり、全部 train になる事故を塞ぐ。
  assert.throws(
    () => corpus.checkSplitPolicy(
      [{ item_id: "1", instrument: "Oboe" }],
      { unit: "instrument", holdout: ["Fluet"] }
    ),
    /Fluet/
  );
});

// ---- レポート命名 ----

test("report name carries timestamp, engine id and dirty marker", () => {
  const clean = corpus.buildReportBaseName({
    timestamp: "20260812T091500",
    engineId: "abc123def456",
    dirty: false
  });
  const dirty = corpus.buildReportBaseName({
    timestamp: "20260812T091500",
    engineId: "abc123def456",
    dirty: true
  });
  assert.match(clean, /20260812T091500/);
  assert.match(clean, /abc123def456/);
  assert.doesNotMatch(clean, /dirty/);
  assert.match(dirty, /dirty/);
  assert.notEqual(clean, dirty);
});

test("two runs in the same day do not overwrite each other", () => {
  const first = corpus.buildReportBaseName({ timestamp: "20260812T091500", engineId: "aaaaaaaaaaaa", dirty: false });
  const second = corpus.buildReportBaseName({ timestamp: "20260812T140000", engineId: "aaaaaaaaaaaa", dirty: false });
  assert.notEqual(first, second);
});

test("engine id changes when the engine changes", () => {
  const dir = tempDir();
  const a = path.join(dir, "a.js");
  const b = path.join(dir, "b.js");
  fs.writeFileSync(a, "var x = 1;");
  fs.writeFileSync(b, "var x = 2;");
  const idA = corpus.computeEngineId(a);
  const idB = corpus.computeEngineId(b);
  assert.equal(idA.length, 12);
  assert.notEqual(idA, idB);
  assert.equal(corpus.computeEngineId(a), idA, "engine id must be deterministic");
});

test("writing a report does not by itself mark the next report dirty", () => {
  // dirty marker が答えるのは「このコードはコミット済みか」であって
  // 「出力ファイルがあるか」ではない。reports/ を数えると1回書いた時点で
  // 以後すべてのレポートが dirty になり、marker が意味を失う。
  const before = corpus.isWorktreeDirty();
  const dir = path.join(REPO_ROOT_FOR_TEST, "reports", "corpus");
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, ".dirty-marker-probe.tmp");
  fs.writeFileSync(probe, "probe");
  try {
    assert.equal(corpus.isWorktreeDirty(), before, "an untracked report must not change the marker");
  } finally {
    fs.unlinkSync(probe);
  }
});

// ---- WAV 読み込み ----

test("decodeWav round-trips the lab encoder", () => {
  const samples = new Float32Array(1000);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5;
  }
  const wav = core.encodeWav(samples, 44100);
  const decoded = corpus.decodeWav(Buffer.from(wav));
  assert.equal(decoded.sampleRate, 44100);
  assert.equal(decoded.sample_format, "float32");
  assert.equal(decoded.samples.length, samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    // float32 の往復なのでビット単位で一致する。
    assert.equal(decoded.samples[i], samples[i]);
  }
});

test("decodeWav still reads the 16-bit corpus format", () => {
  // 外部コーパスは 16bit PCM のまま置いてある。lab を float32 にしても読めること。
  const frames = 500;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + frames * 2, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(44100, 24);
  header.writeUInt32LE(44100 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(frames * 2, 40);
  const body = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    body.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5 * 32767), i * 2);
  }

  const decoded = corpus.decodeWav(Buffer.concat([header, body]));
  assert.equal(decoded.sampleRate, 44100);
  assert.equal(decoded.sample_format, "pcm16");
  assert.equal(decoded.samples.length, frames);
});

test("decodeWav refuses a format it cannot read losslessly", () => {
  const bogus = Buffer.alloc(64);
  bogus.write("RIFF", 0, "ascii");
  bogus.write("WAVE", 8, "ascii");
  assert.throws(() => corpus.decodeWav(bogus), /wav|fmt|pcm|float/i);
});

// ---- 助走区間 ----

test("lead-in is long enough for the engine's startup calibration", () => {
  // 起動後 750ms の静音校正より短いと、校正が音そのものをノイズフロアとして
  // 学習し、全件 no-output になる。この不等式が崩れたら気付けるようにする。
  const defaults = require("../pitch-engine.js").OnkanPitchEngine.__test.defaults;
  const calibrationMs = defaults.calibrationMs !== undefined ? defaults.calibrationMs : 750;
  assert.ok(
    corpus.LEAD_IN_MS > calibrationMs,
    `lead-in ${corpus.LEAD_IN_MS}ms must exceed calibration ${calibrationMs}ms`
  );
});

test("lead-in is deterministic and leaves the original PCM untouched", () => {
  const samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
  const a = corpus.withLeadIn(samples, 1000, 10);
  const b = corpus.withLeadIn(samples, 1000, 10);
  assert.equal(a.leadSamples, 10);
  assert.deepEqual(Array.from(a.buffer), Array.from(b.buffer), "same input must give the same buffer");
  assert.deepEqual(
    Array.from(a.buffer.subarray(a.leadSamples)),
    Array.from(samples),
    "the corpus samples themselves must not be altered"
  );
  for (let i = 0; i < a.leadSamples; i += 1) {
    assert.ok(Math.abs(a.buffer[i]) <= corpus.LEAD_IN_AMPLITUDE);
  }
});

test("truncation fades the cut so it cannot fake an attack", () => {
  const samples = new Float32Array(2000).fill(0.5);
  const cut = corpus.withLeadIn(samples, 1000, 0, 1.0); // 1000 サンプルで切る
  assert.equal(cut.truncated, true);
  assert.equal(cut.usedSamples, 1000);
  assert.ok(
    Math.abs(cut.buffer[cut.buffer.length - 1]) < 0.01,
    "the last sample must be faded, otherwise the cut is a step edge"
  );

  const whole = corpus.withLeadIn(samples, 1000, 0, 10);
  assert.equal(whole.truncated, false);
  assert.equal(whole.buffer[whole.buffer.length - 1], 0.5, "an untruncated item must not be faded");
});

test("the analysis window outlives the decision deadline", () => {
  // 打ち切りが判定より先に来たら terminal pitch が timeout に化ける。
  // 上限は締切より十分長いこと。実コーパス136件での実測差は0件だった。
  const defaults = require("../pitch-engine.js").OnkanPitchEngine.__test.defaults;
  assert.ok(
    corpus.ANALYSIS_SECONDS * 1000 > defaults.pitchDecisionDeadlineMs * 2,
    `analysis window ${corpus.ANALYSIS_SECONDS}s must comfortably exceed the ` +
    `${defaults.pitchDecisionDeadlineMs}ms decision deadline`
  );
});

// ---- engine から lab 語彙への写像 ----

test("terminal pitch events are scored through the lab vocabulary", () => {
  // engine は camelCase、lab は snake_case。写像が壊れると検出が当たっていても
  // no_output に化けるので、その化け方を固定する。
  const resolved = corpus.toLabPitchEvent({
    status: "resolved",
    rawNote: "C4",
    rawMidi: 60,
    effectiveNote: "C4",
    rawInTargetRange: true,
    rejectReason: null,
    ambiguous: false,
    clipping: false
  });
  assert.equal(core.classifyDetection("C4", resolved), "exact");
  assert.equal(core.classifyDetection("C5", resolved), "octave_error");
  assert.equal(core.classifyDetection("D4", resolved), "other_error");

  assert.equal(core.classifyDetection("C4", corpus.toLabPitchEvent(null)), "no_output");

  const ambiguous = corpus.toLabPitchEvent({
    status: "timeout", rawNote: null, rawMidi: null, rejectReason: "ambiguous", ambiguous: true
  });
  assert.equal(core.classifyDetection("C4", ambiguous), "ambiguous");
});

// ---- baseline との比較 ----

test("compareRuns reports the confusion matrix and the worst group", () => {
  const baseline = {
    items: [
      { item_id: "1", group: "Flute", expected_note: "C4", result: "exact" },
      { item_id: "2", group: "Flute", expected_note: "C4", result: "exact" },
      { item_id: "3", group: "Oboe", expected_note: "D4", result: "exact" },
      { item_id: "4", group: "Oboe", expected_note: "D4", result: "exact" }
    ]
  };
  const candidate = {
    items: [
      { item_id: "1", group: "Flute", expected_note: "C4", result: "octave_error", detected_note: "C5" },
      { item_id: "2", group: "Flute", expected_note: "C4", result: "exact" },
      { item_id: "3", group: "Oboe", expected_note: "D4", result: "exact" },
      { item_id: "4", group: "Oboe", expected_note: "D4", result: "exact" }
    ]
  };
  const diff = corpus.compareRuns(baseline, candidate);
  assert.equal(diff.regressions.length, 1);
  assert.equal(diff.regressions[0].item_id, "1");
  assert.equal(diff.improvements.length, 0);
  assert.equal(diff.worst_group.group, "Flute");
  assert.equal(diff.confusion["C4"]["C5"], 1);
});

test("compareRuns refuses to compare different item sets", () => {
  // 分割や台帳が変わったのに「改善した」と言えてしまう逃げ道を塞ぐ。
  const baseline = { items: [{ item_id: "1", group: "g", expected_note: "C4", result: "exact" }] };
  const candidate = { items: [{ item_id: "2", group: "g", expected_note: "C4", result: "exact" }] };
  assert.throws(() => corpus.compareRuns(baseline, candidate), /item set/i);
});

// ---- 実コーパス無しでも壊れないこと ----

test("the runner reports a missing corpus instead of silently evaluating nothing", () => {
  const dir = tempDir();
  const file = writeLedger(dir, [validEntry()]);
  assert.throws(
    () => corpus.collectItems(corpus.loadLedger(file), { workDir: path.join(dir, "missing") }),
    /not prepared|missing/i
  );
});
