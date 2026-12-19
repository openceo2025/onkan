"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const core = require("../pitch-lab/core.js");
const replay = require("../scripts/replay_lab_recordings.js");
const { renderNotes } = require("./helpers/tone.js");

const SAMPLE_RATE = 48000;

function frequencyOf(note) {
  return 440 * Math.pow(2, (core.noteToMidi(note) - 69) / 12);
}

// 作った一時フォルダは、このファイルのテストが全部終わったら消す（WP-5。以前は消しておらず、
// 手元の %TEMP% に onkan-replay-* が 1,000 個以上たまっていた）。
const createdDirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-replay-"));
  createdDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * 打鍵列を PCM へ描き、同じ PCM を検出器へ流して「ライブでこう見えたはず」の
 * take 列を作る。ライブ実行そのものを再現できないので、ライブ側の正本は
 * 検出器の出力とし、期待音と operator 操作だけをこちらで与える。
 */
function buildRecording(plan, options) {
  const opts = options || {};
  const notes = plan.map((item, index) => ({
    startMs: 500 + index * 2000,
    durationMs: 1200,
    frequency: frequencyOf(item.played),
    amplitude: 0.24
  }));
  const samples = renderNotes(notes, { sampleRate: SAMPLE_RATE });
  const anchor = opts.anchor === undefined ? 96000 : opts.anchor;
  const offsetMs = anchor === null ? 0 : (anchor / SAMPLE_RATE) * 1000;

  const detections = replay.replayStream(samples, SAMPLE_RATE, {}).detections;

  const takes = [];
  let detectionIndex = 0;
  plan.forEach((item, index) => {
    const detection = item.silent ? null : detections[detectionIndex++] || null;
    const labEvent = detection ? detection.lab_event : null;
    const result = item.invalid_reason
      ? "invalid"
      : core.classifyDetection(item.expected, labEvent);
    takes.push({
      record_type: "take",
      session_id: opts.sessionId || "session-test",
      trial_id: `trial-${index + 1}`,
      take_id: `take-${index + 1}`,
      trial_index: index,
      attempt_index: 0,
      is_primary: item.invalid_reason ? false : true,
      expected_note: item.expected,
      expected_midi: core.noteToMidi(item.expected),
      attack_time_ms: detection ? detection.attack_time_ms + offsetMs : null,
      result: result,
      raw_detected_note: labEvent ? labEvent.raw_note : null,
      invalid_reason: item.invalid_reason || null
    });
  });

  const session = {
    record_type: "session",
    session_id: opts.sessionId || "session-test",
    mode: "quick_sweep",
    comparable: true,
    capability: { mode: "full" },
    context: {
      instrument: "electronic_piano",
      timbre: opts.timbre || "electronic_piano_1",
      dynamics: "mf",
      distance_m: 0.5,
      environment: "home_living",
      device_label: opts.device || "R5G"
    },
    engine_options: null,
    recording: {
      file_name: `onkan-lab-${opts.sessionId || "session-test"}-${SAMPLE_RATE}hz.wav`,
      sample_format: "float32",
      sample_rate: SAMPLE_RATE,
      start_sample_index: anchor,
      sample_count: samples.length,
      truncated: false
    }
  };

  return { session, takes, samples, detections };
}

function writeRecording(dir, built) {
  const wavName = built.session.recording.file_name;
  fs.writeFileSync(path.join(dir, wavName), Buffer.from(core.encodeWav(built.samples, SAMPLE_RATE)));
  const jsonl = [JSON.stringify(built.session)]
    .concat(built.takes.map((take) => JSON.stringify(take)))
    .join("\n");
  fs.writeFileSync(path.join(dir, `pitch-lab-${built.session.session_id}.jsonl`), `${jsonl}\n`, "utf8");
  return dir;
}

// ---- 入力の組 ----

test("recordings are paired by the session_id inside the jsonl, not by file name", () => {
  const dir = tempDir();
  const built = buildRecording([{ expected: "C4", played: "C4" }], { sessionId: "session-abc" });
  writeRecording(dir, built);
  // 端末側の保存で名前が変わっても拾えること。
  fs.renameSync(
    path.join(dir, built.session.recording.file_name),
    path.join(dir, "onkan-lab-session-abc-48000hz (1).wav")
  );

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  assert.equal(paired.recordings.length, 1);
  assert.equal(paired.recordings[0].session_id, "session-abc");
  assert.match(paired.recordings[0].wav_file, /session-abc/);
});

// ---- 突き合わせ ----

test("the recording anchor lines the replay up with the live takes sample-exactly", () => {
  const dir = tempDir();
  const built = buildRecording([
    { expected: "C4", played: "C4" },
    { expected: "C#4", played: "C#4" },
    { expected: "D4", played: "D4" }
  ]);
  writeRecording(dir, built);

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  const evaluated = replay.evaluateRecording(paired.recordings[0], {});

  assert.equal(evaluated.alignment_method, "window");
  assert.equal(evaluated.anchor_present, true);
  assert.equal(evaluated.rows.length, 3);
  for (const row of evaluated.rows) {
    assert.equal(row.match, "window", `${row.take_id} should land inside its own window`);
    assert.equal(row.strikes, 1, `${row.take_id} was struck once`);
    assert.equal(row.live_replay_agrees, true, `${row.take_id} live and replay must agree on the same PCM`);
  }
});

test("a trial that was struck several times is scored on the answerable strike", () => {
  // 実測では 1 take に最大 5 打鍵、最初の attack から採点された pitch まで 12 秒あった。
  // 検出されなければ同じ音を弾き直すからである。ここで「最初の attack に一番近い検出」を
  // 採ると、拾われなかった打鍵や物音の側を採点してしまう。
  const detections = [
    { attack_time_ms: 500, lab_event: { raw_note: null } },                 // 拾われなかった打鍵
    { attack_time_ms: 1400, lab_event: { raw_note: null } },                // 物音
    { attack_time_ms: 2200, lab_event: { raw_note: "C4" } },                // 弾き直して拾われた
    { attack_time_ms: 4500, lab_event: { raw_note: "C#4" } }
  ];
  const takes = [
    { expected_note: "C4", attack_time_ms: 500, take_id: "t1" },
    { expected_note: "C#4", attack_time_ms: 4500, take_id: "t2" }
  ];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.method, "window");
  assert.equal(aligned.pairs.length, 2);
  assert.equal(aligned.pairs[0].detection.lab_event.raw_note, "C4");
  assert.equal(aligned.pairs[0].strikes, 3, "all three strikes belong to the first trial");
  assert.equal(aligned.pairs[0].skipped_before, 2);
  assert.equal(aligned.pairs[1].detection.lab_event.raw_note, "C#4");
  assert.equal(aligned.extras.length, 0);
});

test("an out-of-range detection is reported instead of collapsing to no_output", () => {
  // 期待音域の外を掴んだ take を no_output に丸めると、オクターブ下の取り違えが
  // 「何も鳴らなかった」に化けて、失敗の正体が見えなくなる。
  const detections = [
    { attack_time_ms: 500, lab_event: { raw_note: null } },
    { attack_time_ms: 900, lab_event: { raw_note: "C3", raw_in_target_range: false } }
  ];
  const takes = [{ expected_note: "C4", attack_time_ms: 500, take_id: "t1" }];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.pairs[0].detection.lab_event.raw_note, "C3");
  assert.equal(replay.scorePair(aligned.pairs[0]).replay_result, "out_of_range");
});

test("a trial with no sound keeps its place instead of stealing the next detection", () => {
  const detections = [
    { attack_time_ms: 500, lab_event: { raw_note: "C4" } },
    { attack_time_ms: 4500, lab_event: { raw_note: "D4" } }
  ];
  const takes = [
    { expected_note: "C4", attack_time_ms: 500, take_id: "t1" },
    { expected_note: "C#4", attack_time_ms: null, take_id: "t2" },
    { expected_note: "D4", attack_time_ms: 4500, take_id: "t3" }
  ];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.pairs[1].detection, null);
  assert.equal(aligned.pairs[1].match, "no_detection_in_window");
  assert.equal(aligned.pairs[2].detection.lab_event.raw_note, "D4");
});

test("without an anchor the order alignment still survives an inserted strike", () => {
  const detections = [
    { attack_time_ms: 500, lab_event: { raw_note: "C4" } },
    { attack_time_ms: 1400, lab_event: { raw_note: "G4" } },
    { attack_time_ms: 2500, lab_event: { raw_note: "C#4" } },
    { attack_time_ms: 4500, lab_event: { raw_note: "D4" } }
  ];
  const takes = [
    { expected_note: "C4", take_id: "t1" },
    { expected_note: "C#4", take_id: "t2" },
    { expected_note: "D4", take_id: "t3" }
  ];

  const aligned = replay.alignByOrder(takes, detections);
  assert.equal(aligned.method, "order");
  assert.equal(aligned.pairs.length, 3);
  assert.deepEqual(
    aligned.pairs.map((pair) => (pair.detection ? pair.detection.lab_event.raw_note : null)),
    ["C4", "C#4", "D4"]
  );
});

// ---- 押しミスの扱い ----

test("a neighbouring wrong note is queued for review, never auto-excused", () => {
  assert.equal(replay.looksLikeMishit("other_error", "C4", "C#4", {}), true);
  assert.equal(replay.looksLikeMishit("other_error", "C4", "D4", {}), true);
  // 3半音以上離れた誤りは指の滑りとして扱わない。
  assert.equal(replay.looksLikeMishit("other_error", "C4", "E4", {}), false);
  // オクターブ誤りは検出器側の典型的な失敗なので、距離にかかわらず候補にしない。
  assert.equal(replay.looksLikeMishit("octave_error", "C4", "C5", {}), false);
  // あいまい判定が付いた検出は、そもそも検出器が自信を持てていない。
  assert.equal(replay.looksLikeMishit("other_error", "C4", "C#4", { ambiguous: true }), false);
  assert.equal(replay.looksLikeMishit("exact", "C4", "C4", {}), false);
});

test("an unadjudicated mishit candidate still counts as an error", () => {
  // 未裁定を無罪にすると、レビューを溜めるほど数字が良く見える誘因が生まれる。
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "other_error", suspected_mishit: true, live_invalid_reason: null
    }
  ], { version: 1, entries: {} });

  assert.equal(rows[0].excluded_from_kpi, false);
  assert.equal(rows[0].needs_review, true);

  const tally = replay.summarize(rows);
  assert.equal(tally.scored, 1);
  assert.equal(tally.other_error, 1);
  assert.equal(tally.needs_review, 1);
  assert.equal(tally.exact_recall_pct, 0);
});

test("a take adjudicated as a human mishit leaves the KPI denominator", () => {
  const ledger = { version: 1, entries: { "s1:t1": { verdict: "human_mishit" } } };
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "other_error", suspected_mishit: true, live_invalid_reason: null
    },
    {
      session_id: "s1", take_id: "t2", is_primary: true, expected_note: "C#4",
      replay_result: "exact", suspected_mishit: false, live_invalid_reason: null
    }
  ], ledger);

  assert.equal(rows[0].excluded_from_kpi, true);
  assert.equal(rows[0].exclusion_reason, "adjudicated:human_mishit");
  assert.equal(rows[0].needs_review, false);

  const tally = replay.summarize(rows);
  assert.equal(tally.scored, 1, "only the clean take stays in the denominator");
  assert.equal(tally.excluded, 1);
  assert.equal(tally.exact_recall_pct, 100);
});

test("a take adjudicated as a detector error stays an error", () => {
  const ledger = { version: 1, entries: { "s1:t1": { verdict: "detector_error" } } };
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "other_error", suspected_mishit: true, live_invalid_reason: null
    }
  ], ledger);

  assert.equal(rows[0].excluded_from_kpi, false);
  assert.equal(replay.summarize(rows).scored, 1);
});

test("operator-marked invalid takes never reach the KPI", () => {
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: false, expected_note: "C4",
      replay_result: "other_error", suspected_mishit: false, live_invalid_reason: "wrong_key_pressed"
    }
  ], { version: 1, entries: {} });

  assert.equal(rows[0].excluded_from_kpi, true);
  assert.equal(rows[0].exclusion_reason, "operator:wrong_key_pressed");
  assert.equal(replay.summarize(rows).scored, 0);
});

test("diagnostic retry takes do not enter the denominator", () => {
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "exact", suspected_mishit: false, live_invalid_reason: null
    },
    {
      session_id: "s1", take_id: "t2", is_primary: false, expected_note: "C4",
      replay_result: "exact", suspected_mishit: false, live_invalid_reason: null
    }
  ], { version: 1, entries: {} });

  assert.equal(replay.summarize(rows).scored, 1);
});

// ---- 台帳 ----

test("the ledger round-trips and refuses a verdict it does not know", () => {
  const dir = tempDir();
  const file = path.join(dir, "adjudications.json");

  replay.runAdjudications(file, ["s1:t1=human_mishit", "s1:t2=detector_error"]);
  const ledger = replay.loadLedger(file);
  assert.equal(ledger.entries["s1:t1"].verdict, "human_mishit");
  assert.equal(ledger.entries["s1:t2"].verdict, "detector_error");
  assert.ok(ledger.entries["s1:t1"].decided_at);

  assert.throws(() => replay.runAdjudications(file, ["s1:t3=probably_fine"]), /unknown verdict/);
  assert.throws(() => replay.runAdjudications(file, ["nonsense"]), /expects/);

  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { "s1:t9": { verdict: "maybe" } } }), "utf8");
  assert.throws(() => replay.loadLedger(file), /unknown verdict/);
});

test("a decision made once keeps applying to later runs", () => {
  const dir = tempDir();
  const built = buildRecording([
    { expected: "C4", played: "C4" },
    { expected: "C#4", played: "D4" },   // 人間の押しミス
    { expected: "D4", played: "D4" }
  ], { sessionId: "session-mishit" });
  writeRecording(dir, built);

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  const evaluated = replay.evaluateRecording(paired.recordings[0], {});

  const before = replay.applyAdjudications(evaluated.rows, { version: 1, entries: {} });
  const flagged = before.filter((row) => row.needs_review);
  assert.equal(flagged.length, 1, "the wrong note should be queued for review");
  assert.equal(flagged[0].expected_note, "C#4");
  assert.equal(flagged[0].replay_detected_note, "D4");
  assert.equal(replay.summarize(before).scored, 3);

  const file = path.join(dir, "adjudications.json");
  replay.runAdjudications(file, [`${flagged[0].session_id}:${flagged[0].take_id}=human_mishit`]);
  const after = replay.applyAdjudications(evaluated.rows, replay.loadLedger(file));

  const tally = replay.summarize(after);
  assert.equal(tally.scored, 2);
  assert.equal(tally.excluded, 1);
  assert.equal(tally.needs_review, 0);
  assert.equal(tally.exact_recall_pct, 100);
});

// ---- 集計と比較 ----

test("groups keep every device and timbre separate so a bad pair cannot hide", () => {
  const rows = [
    { group: { device: "R5G", timbre: "grand_piano_1", instrument: "electronic_piano", dynamics: "mf", distance_m: "0.5", environment: "home_living", device_timbre: "R5G / grand_piano_1" },
      expected_note: "C4", is_primary: true, replay_result: "exact", excluded_from_kpi: false, needs_review: false },
    { group: { device: "chromebook", timbre: "strings", instrument: "electronic_piano", dynamics: "mf", distance_m: "0.5", environment: "home_living", device_timbre: "chromebook / strings" },
      expected_note: "C4", is_primary: true, replay_result: "octave_error", excluded_from_kpi: false, needs_review: false }
  ];

  const groups = replay.summarizeGroups(rows);
  assert.equal(groups.device.R5G.exact_recall_pct, 100);
  assert.equal(groups.device.chromebook.exact_recall_pct, 0);
  assert.equal(groups.timbre.strings.octave_error, 1);
  assert.equal(groups.expected_note.C4.scored, 2);

  const worst = replay.worstGroups(groups, 1);
  assert.equal(worst[0].exact_recall_pct, 0);
});

test("the paired comparison names what got better and what got worse", () => {
  const baseline = [
    { session_id: "s1", take_id: "t1", expected_note: "C4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "octave_error", replay_detected_note: "C5" },
    { session_id: "s1", take_id: "t2", expected_note: "D4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "exact", replay_detected_note: "D4" },
    { session_id: "s1", take_id: "t3", expected_note: "E4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "exact", replay_detected_note: "E4" }
  ];
  const candidate = [
    { session_id: "s1", take_id: "t1", expected_note: "C4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "exact", replay_detected_note: "C4" },
    { session_id: "s1", take_id: "t2", expected_note: "D4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "no_output", replay_detected_note: null },
    { session_id: "s1", take_id: "t3", expected_note: "E4", group: {}, is_primary: true, excluded_from_kpi: false, replay_result: "exact", replay_detected_note: "E4" }
  ];

  const comparison = replay.compareRuns(baseline, candidate);
  assert.equal(comparison.improved.length, 1);
  assert.equal(comparison.improved[0].take_id, "t1");
  assert.equal(comparison.regressed.length, 1);
  assert.equal(comparison.regressed[0].take_id, "t2");
  assert.equal(comparison.unchanged, 1);
});

test("adding a second recording extends the corpus without touching the first", () => {
  const dir = tempDir();
  writeRecording(dir, buildRecording(
    [{ expected: "C4", played: "C4" }, { expected: "C#4", played: "C#4" }],
    { sessionId: "session-one", device: "R5G", timbre: "grand_piano_1" }
  ));
  const first = replay.pairRecordings(replay.listFilesRecursive(dir));
  assert.equal(first.recordings.length, 1);

  const second = path.join(dir, "chromebook");
  fs.mkdirSync(second);
  writeRecording(second, buildRecording(
    [{ expected: "D4", played: "D4" }],
    { sessionId: "session-two", device: "chromebook", timbre: "strings" }
  ));

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  assert.equal(paired.recordings.length, 2);

  const rows = replay.applyAdjudications(
    paired.recordings.flatMap((entry) => replay.evaluateRecording(entry, {}).rows),
    { version: 1, entries: {} }
  );
  const groups = replay.summarizeGroups(rows);
  assert.ok(groups.device.R5G.scored >= 2);
  assert.ok(groups.device.chromebook.scored >= 1);
});

test("a sample rate that disagrees with the jsonl stops the run instead of scoring", () => {
  const dir = tempDir();
  const built = buildRecording([{ expected: "C4", played: "C4" }], { sessionId: "session-rate" });
  built.session.recording.sample_rate = 44100;
  writeRecording(dir, built);

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  assert.throws(() => replay.evaluateRecording(paired.recordings[0], {}), /sample rate mismatch/);
});

// ---- 収録そのもののずれ ----

test("a session that is uniformly an octave off is called out, not scored as detector error", () => {
  // 楽器のトランスポーズ設定に気づかないまま採点すると、実際には当たっている検出を
  // 0% と読み、直す必要のない係数を触ることになる。実際にそれを一度やった。
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    rows.push({ is_primary: true, semitone_error: i < 16 ? -12 : 0 });
  }
  const offset = replay.detectSystematicOffset(rows);
  assert.equal(offset.semitones, -12);
  assert.equal(offset.takes, 16);
  assert.equal(offset.share_pct, 80);
});

test("scattered errors are not mistaken for a transposed instrument", () => {
  // 検出器の誤りは音や強弱でばらつく。ここで警告を出すと、本物の失敗を
  // 「収録のせい」として片付けてしまう。
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    rows.push({ is_primary: true, semitone_error: i < 3 ? -12 : (i < 6 ? 1 : 0) });
  }
  assert.equal(replay.detectSystematicOffset(rows), null);
});

test("too few takes never trigger the transposed-instrument warning", () => {
  const rows = [{ is_primary: true, semitone_error: -12 }, { is_primary: true, semitone_error: -12 }];
  assert.equal(replay.detectSystematicOffset(rows), null);
});

test("an underscore folder is skipped so retired recordings stop polluting the KPI", () => {
  // 採点対象から外す判断は人間が行い、その痕跡はフォルダ名として残す。
  // 判定側で自動的に外すと、本物の失敗まで「収録のせい」で消えてしまう。
  const dir = tempDir();
  writeRecording(dir, buildRecording([{ expected: "C4", played: "C4" }], { sessionId: "session-live" }));
  const retired = path.join(dir, "_octave-offset");
  fs.mkdirSync(retired);
  writeRecording(retired, buildRecording([{ expected: "C4", played: "C4" }], { sessionId: "session-retired" }));

  const paired = replay.pairRecordings(replay.listFilesRecursive(dir));
  assert.deepEqual(paired.recordings.map((entry) => entry.session_id), ["session-live"]);
});

test("a strike a few milliseconds before its own window start is not stolen by the previous trial", () => {
  // live は worklet の 128 標本ブロック、replay は 4096 標本チャンクで進むので、
  // 同じ打鍵でも時刻が数 ms ずれる。実測では 3ms 早くなった打鍵が前の take へ落ち、
  // その take が無検出、前の take が二打鍵と読まれた。
  const detections = [
    { attack_time_ms: 1000, lab_event: { raw_note: "C4" } },
    { attack_time_ms: 2497, lab_event: { raw_note: "C#4" } }   // live より 3ms 早い
  ];
  const takes = [
    { expected_note: "C4", attack_time_ms: 1000, take_id: "t1" },
    { expected_note: "C#4", attack_time_ms: 2500, take_id: "t2" }
  ];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.pairs[0].strikes, 1, "the first trial keeps only its own strike");
  assert.equal(aligned.pairs[1].detection.lab_event.raw_note, "C#4");
  assert.equal(aligned.pairs[1].strikes, 1);
});

test("a trial left empty by a late window boundary reclaims the strike that belongs to it", () => {
  // live は前の take を確定してから次の take を開くので、打鍵が区間の始まりより
  // 前に記録されることがある（実測で最大 40ms）。固定の余裕だけでは取りこぼし、
  // その take が無検出、前の take が二打鍵と読まれる。
  const detections = [
    { attack_time_ms: 1000, lab_event: { raw_note: "C4" } },
    { attack_time_ms: 2400, lab_event: { raw_note: "C#4" } }   // live の記録より 100ms 早い
  ];
  const takes = [
    { expected_note: "C4", attack_time_ms: 1000, take_id: "t1" },
    { expected_note: "C#4", attack_time_ms: 2500, take_id: "t2" }
  ];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.pairs[0].strikes, 1);
  assert.equal(aligned.pairs[1].match, "window_repaired");
  assert.equal(aligned.pairs[1].detection.lab_event.raw_note, "C#4");
});

test("a genuine re-strike stays with the trial that produced it", () => {
  // 弾き直しは自分の take のものである。無検出の隣へ機械的に渡すと、
  // 実際には鳴らなかった take に音があったことにしてしまう。
  const detections = [
    { attack_time_ms: 1000, lab_event: { raw_note: null } },
    { attack_time_ms: 1200, lab_event: { raw_note: "C4" } }
  ];
  const takes = [
    { expected_note: "C4", attack_time_ms: 1000, take_id: "t1" },
    { expected_note: "C#4", attack_time_ms: 5000, take_id: "t2" }
  ];

  const aligned = replay.alignByWindow(takes, detections, { offsetMs: 0 });
  assert.equal(aligned.pairs[0].strikes, 2);
  assert.equal(aligned.pairs[1].detection, null, "the empty trial stays empty");
});

// ---- 期待音が実際に鳴ったか ----

test("a trial where the expected note never sounded leaves the KPI as a performance miss", () => {
  // 弾かれた音はその基音が打鍵で立ち上がる。弾かれていない音は立ち上がらない。
  // オクターブ往復 295 打鍵の実測では、正解した 101 件でこの判定が出たのは 0 件、
  // オクターブ誤りとされた 89 件のうち 72 件で出た。意見ではなく測定なので、
  // ここだけは裁定を待たずに分母から外す。
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "octave_error", suspected_mishit: false, live_invalid_reason: null,
      expected_not_sounded: true
    },
    {
      session_id: "s1", take_id: "t2", is_primary: true, expected_note: "C#4",
      replay_result: "octave_error", suspected_mishit: false, live_invalid_reason: null,
      expected_not_sounded: false
    }
  ], { version: 1, entries: {} });

  assert.equal(rows[0].excluded_from_kpi, true);
  assert.equal(rows[0].exclusion_reason, "measured:expected_not_sounded");
  assert.equal(rows[1].excluded_from_kpi, false, "a real detector error stays in the denominator");

  const tally = replay.summarize(rows);
  assert.equal(tally.scored, 1);
  assert.equal(tally.octave_error, 1);
  assert.equal(tally.not_sounded, 1);
});

test("a human verdict of detector_error overrides the measurement", () => {
  // 測定も万能ではない。基音の弱い音色では立ち上がりが小さく出うるので、
  // 人間が「これは検出器の誤り」と裁定したらそちらを優先する。
  const ledger = { version: 1, entries: { "s1:t1": { verdict: "detector_error" } } };
  const rows = replay.applyAdjudications([
    {
      session_id: "s1", take_id: "t1", is_primary: true, expected_note: "C4",
      replay_result: "octave_error", suspected_mishit: false, live_invalid_reason: null,
      expected_not_sounded: true
    }
  ], ledger);
  assert.equal(rows[0].excluded_from_kpi, false);
  assert.equal(replay.summarize(rows).octave_error, 1);
});

test("the rise measurement needs both notes present in the audio", () => {
  // 材料が足りないときに勝手な数字を作らない。測れないなら null を返す。
  const context = {
    filtered: new Float32Array(1000),
    sampleRate: 48000,
    frameSize: 4096,
    analyzer: { binHz: 5.86, compute: () => new Float32Array(2048) }
  };
  assert.equal(replay.expectedSoundedEvidence(context, 10, "C4", "C5"), null);
  assert.equal(replay.expectedSoundedEvidence(null, 10, "C4", "C5"), null);
  assert.equal(replay.expectedSoundedEvidence(context, null, "C4", "C5"), null);
});

test("a note that clearly sounded is never called a performance miss", () => {
  // 差だけで外していた頃の失敗。検出音の方がよく立ち上がっていても、
  // 期待音自身が立ち上がっているなら、その音は鳴っている。
  // 検出音の周波数は検出器が選んだものなので、差だけの判定は検出器の誤りを
  // そのまま追認し、端末の周波数特性が傾いているほど誤りが無罪になる。
  const margin = replay.EXPECTED_SOUNDED_MARGIN_DB;
  assert.equal(
    replay.expectedNotSounded({ rise_expected_db: margin + 5, advantage_db: margin + 10 }, "octave_error"),
    false,
    "the expected note rose well above the floor, so it sounded"
  );
  assert.equal(
    replay.expectedNotSounded({ rise_expected_db: 1.2, advantage_db: margin + 10 }, "octave_error"),
    true,
    "the expected note did not rise while the detected one did"
  );
  assert.equal(
    replay.expectedNotSounded({ rise_expected_db: 1.2, advantage_db: margin - 1 }, "octave_error"),
    false,
    "the detected note must win by the stated margin"
  );
  // exact の行は測るだけで、分母からは外さない。
  assert.equal(
    replay.expectedNotSounded({ rise_expected_db: 1.2, advantage_db: margin + 10 }, "exact"),
    false
  );
  assert.equal(replay.expectedNotSounded(null, "octave_error"), false);
});

test("a long run of octave errors is read as a drifted sequence, not as detector errors", () => {
  // octave alternation は隣の問が必ずオクターブ違いなので、端末が 1 打鍵を
  // 取りこぼして試行カウンタが 1 問ぶんずれると、以降が全部オクターブ誤りに見える。
  // 実測では chromebook の 1 セッションが 100 take 中 92 件のオクターブ誤りを
  // わずか 5 つの連として出していた。連は帳簿のずれ、単発は本物の誤りである。
  const notes = ["C4", "C5"];
  const rows = [];
  for (let i = 0; i < 60; i += 1) {
    const expected = notes[i % 2];
    // 20..39 の区間だけ、次の問の音が鳴っている（位相が +1 ずれている）。
    const drifted = i >= 20 && i < 40;
    let detected = drifted ? notes[(i + 1) % 2] : expected;
    // 位相が合っている区間に、本物の単発誤りを 1 件だけ混ぜる。
    if (i === 5) detected = "C5";
    rows.push({
      take_id: `t${i}`, trial_index: i, is_primary: true,
      expected_note: expected, replay_detected_note: detected
    });
  }
  const phase = replay.detectSequencePhase(rows);

  // 連の端は近傍の多数決でぼける。中心が捕まっていればよい。
  for (let i = 24; i < 36; i += 1) {
    assert.equal(phase.get(`t${i}`), 1, `take ${i} is inside the drifted run`);
  }
  assert.equal(phase.has("t5"), false, "an isolated error must stay a detector error");
  assert.equal(phase.has("t0"), false);
  assert.equal(phase.has("t50"), false);
  assert.ok(phase.size >= 12 && phase.size <= 24, `only the drifted run is flagged, got ${phase.size}`);
});
