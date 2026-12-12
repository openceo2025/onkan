"use strict";

// 手帳（計画書 D5、WP-4a）の判定と保存。HTTP を通さずに server/notebook.js と server/db.js を呼ぶ。
// HTTP の経路（誰が読めるか、400 の形、いまの画面の形の結果）は tests/notebook-api.test.js。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const notebooks = require("../server/notebook");
const { openDatabase } = require("../server/db");

const ROOT = path.join(__dirname, "..");
const NOTEBOOK_MODULE = path.join(ROOT, "server", "notebook.js");
const DB_MODULE = path.join(ROOT, "server", "db.js");

// 日本時間 2026-12-08 12:00。
const NOON_JST = new Date("2026-12-08T03:00:00.000Z");
// 検査の既定で使う生徒を作った時刻（local_day の下限は、この UTC の日付の前日）。
const STUDENT_CREATED = "2026-09-01T03:00:00.000Z";

let rules;
let tmpDir;

test.before(async () => {
  rules = await notebooks.loadRules();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-notebook-test-"));
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function body(overrides = {}) {
  return {
    client_result_id: "c-0001-abcdef",
    kind: "step",
    step_id: "doremi",
    assignment_id: "",
    mode: "single_notes",
    total_questions: 12,
    correct_count: 11,
    accuracy: 0.917,
    average_reaction_ms: 1200,
    missed_notes: ["C4"],
    weak_notes: ["C4"],
    local_day: "2026-12-08",
    note_stats: { C4: { n: 5, ok: 4, ms: 4000 }, D4: { n: 4, ok: 4, ms: 3000 } },
    sticker_id: "quarter-rose",
    input_counts: { mic: 3, screen: 9, computer: 0 },
    mic_stats: { mode: "full", attacks: 4, resolved: 3, unresolved: 1, clipped: 0 },
    screen: { width: 1280, height: 800 },
    duration_ms: 95000,
    ...overrides
  };
}

function checked(overrides = {}, now = NOON_JST, studentCreatedAt = STUDENT_CREATED) {
  return notebooks.validateResult(rules, body(overrides), now, studentCreatedAt);
}

function apply(notebook, overrides) {
  return notebooks.applyResult(rules, notebook, checked(overrides));
}

function score(correct, total = 12) {
  return { total_questions: total, correct_count: correct, accuracy: Number((correct / total).toFixed(3)) };
}

// ---------------------------------------------------------------------------
// 基準は画面のモジュールから読む
// ---------------------------------------------------------------------------

test("the rules come from ui/curriculum.js, ui/songs.js and ui/marks.js, not from a second copy", async () => {
  const curriculum = await import(pathToFileURL(path.join(ROOT, "ui", "curriculum.js")).href);
  const songs = await import(pathToFileURL(path.join(ROOT, "ui", "songs.js")).href);
  const marks = await import(pathToFileURL(path.join(ROOT, "ui", "marks.js")).href);
  assert.equal(rules.stampAccuracy, curriculum.STAMP_ACCURACY);
  assert.equal(rules.stampsToClear, curriculum.STAMPS_TO_CLEAR);
  assert.deepEqual(rules.stepIds, curriculum.STEPS.map((s) => s.id));
  assert.deepEqual(rules.notes, curriculum.ALL_NOTES);
  assert.deepEqual(rules.songIds, songs.SONGS.map((s) => s.id));
  assert.deepEqual(rules.stickerIds, marks.STICKERS.map((s) => s.id));
  // サーバーのコードに基準の値を書き写していない。
  const source = fs.readFileSync(NOTEBOOK_MODULE, "utf8");
  assert.doesNotMatch(source, /0\.85|"doremi"|"C#4"|"quarter-rose"/);
});

// 子プロセスの中で、ブラウザにしか無いもの（document、localStorage など）に触ると記録する罠を
// globalThis に置いてから読み込む。
const PROBE = `
const touched = [];
const names = ["document", "window", "localStorage", "sessionStorage", "navigator", "location", "history",
  "self", "requestAnimationFrame", "AudioContext", "Audio", "matchMedia", "indexedDB"];
for (const name of names) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get() { touched.push(name); return undefined; },
    set() { touched.push(name + "="); }
  });
}
const target = process.argv[1];
const load = target.endsWith(".mjs") ? import(require("node:url").pathToFileURL(target).href) : require(target).loadRules();
load.then(
  () => process.stdout.write(JSON.stringify({ ok: true, touched })),
  (err) => process.stdout.write(JSON.stringify({ ok: false, touched, error: String(err && err.message) }))
);
`;

function probe(target) {
  const run = spawnSync(process.execPath, ["-e", PROBE, target], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /MODULE_TYPELESS_PACKAGE_JSON/, "ui/ is marked as ES modules (ui/package.json)");
  return JSON.parse(run.stdout);
}

test("loading the rules on the server touches nothing that only a browser has (DOM, localStorage)", () => {
  // 罠が効いていることを先に確かめる（効いていなければ、下の「触っていない」は何も言っていない）。
  const control = path.join(tmpDir, "touches-document.mjs");
  fs.writeFileSync(control, "export const seen = typeof document + typeof localStorage;\n");
  assert.deepEqual(probe(control).touched, ["document", "localStorage"]);

  const result = probe(NOTEBOOK_MODULE);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.touched, [], "ui/curriculum.js, ui/songs.js, ui/marks.js and ui/notation.js touch nothing at load");
});

function writeUi(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), "{\"type\":\"module\"}\n");
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
}

const GOOD_CURRICULUM = `
export const ALL_NOTES = ["C4", "D4"];
export const STEPS = [{ id: "a" }, { id: "b" }];
export const STAMPS_TO_CLEAR = 3;
export const STAMP_ACCURACY = 0.85;
export function stepStatus() { return { stamps: 0, cleared: false }; }
export function currentStep() { return STEPS[0]; }
`;
const GOOD_SONGS = "export const SONGS = [{ id: \"song\" }];\n";
const GOOD_MARKS = "export const STICKERS = [{ id: \"sticker\" }];\n";

test("if the rules cannot be loaded, loadRules fails loudly instead of skipping the stamp judgment", async () => {
  const good = path.join(tmpDir, "ui-good");
  writeUi(good, { "curriculum.js": GOOD_CURRICULUM, "songs.js": GOOD_SONGS, "marks.js": GOOD_MARKS });
  const loaded = await notebooks.loadRules(good);
  assert.equal(loaded.stampAccuracy, 0.85);

  const missing = path.join(tmpDir, "ui-missing");
  writeUi(missing, { "songs.js": GOOD_SONGS, "marks.js": GOOD_MARKS });
  await assert.rejects(notebooks.loadRules(missing), /curriculum\.js/);

  const cases = [
    ["no STAMP_ACCURACY", GOOD_CURRICULUM.replace("export const STAMP_ACCURACY = 0.85;", ""), /STAMP_ACCURACY/],
    ["STAMP_ACCURACY as text", GOOD_CURRICULUM.replace("= 0.85", "= \"0.85\""), /STAMP_ACCURACY/],
    ["STAMPS_TO_CLEAR 0", GOOD_CURRICULUM.replace("= 3;", "= 0;"), /STAMPS_TO_CLEAR/],
    ["no steps", GOOD_CURRICULUM.replace("[{ id: \"a\" }, { id: \"b\" }]", "[]"), /STEPS/],
    ["duplicate steps", GOOD_CURRICULUM.replace("{ id: \"b\" }", "{ id: \"a\" }"), /STEPS/],
    ["no currentStep", GOOD_CURRICULUM.replace("export function currentStep", "function currentStep"), /currentStep/]
  ];
  for (const [name, text, error] of cases) {
    const dir = path.join(tmpDir, `ui-${name.replace(/\W+/g, "-")}`);
    writeUi(dir, { "curriculum.js": text, "songs.js": GOOD_SONGS, "marks.js": GOOD_MARKS });
    await assert.rejects(notebooks.loadRules(dir), error, name);
  }
  const noSongs = path.join(tmpDir, "ui-no-songs");
  writeUi(noSongs, { "curriculum.js": GOOD_CURRICULUM, "songs.js": "export const SONGS = [];\n", "marks.js": GOOD_MARKS });
  await assert.rejects(notebooks.loadRules(noSongs), /SONGS/);
  const noStickers = path.join(tmpDir, "ui-no-stickers");
  writeUi(noStickers, { "curriculum.js": GOOD_CURRICULUM, "songs.js": GOOD_SONGS, "marks.js": "export const STICKERS = [{}];\n" });
  await assert.rejects(notebooks.loadRules(noStickers), /STICKERS/);
});

test("the server loads the rules before it opens the database and listens", () => {
  const source = fs.readFileSync(path.join(ROOT, "server", "server.js"), "utf8");
  const start = source.slice(source.indexOf("async function start()"));
  const loadAt = start.indexOf("rules = await notebooks.loadRules()");
  assert.ok(loadAt > 0, "start() awaits loadRules");
  assert.ok(loadAt < start.indexOf("openDatabase(") && loadAt < start.indexOf(".listen("));
});

// ---------------------------------------------------------------------------
// 端末の日付（local_day）
// ---------------------------------------------------------------------------

test("local_day is kept from the day before the student was made to the server's tomorrow (UTC), including 0-9 o'clock in Japan", () => {
  // 生徒を作ったのは UTC 2026-09-01。下限はその前日の 2026-08-31。
  const accepts = (day, iso) => notebooks.isAcceptableLocalDay(day, new Date(iso), STUDENT_CREATED);
  // 日本時間 12/8 08:00 = UTC 12/7 23:00。端末の日付は 12/8（UTC より 1 日進んでいる）。上限は UTC の翌日 12/8。
  const jst8 = "2026-12-07T23:00:00.000Z";
  assert.equal(accepts("2026-12-08", jst8), true, "the Japanese morning is that day");
  assert.equal(accepts("2026-12-07", jst8), true);
  assert.equal(accepts("2026-12-09", jst8), false, "the day after tomorrow (UTC) is the future");
  // 日本時間 12/8 00:00 と 08:59:59 も同じ。
  for (const iso of ["2026-12-07T15:00:00.000Z", "2026-12-07T23:59:59.999Z"]) {
    assert.equal(accepts("2026-12-08", iso), true, iso);
    assert.equal(accepts("2026-12-09", iso), false, iso);
  }
  // 日本時間 12/8 09:00 = UTC 12/8 00:00。
  const jst9 = "2026-12-08T00:00:00.000Z";
  assert.equal(accepts("2026-12-09", jst9), true);
  assert.equal(accepts("2026-12-10", jst9), false);
  // 遅れて届いた送り直し: 何日前でもよい（生徒を作った日の前日まで）。
  for (const day of ["2026-12-07", "2026-12-05", "2026-11-18", "2026-09-01", "2026-08-31"]) {
    assert.equal(accepts(day, jst9), true, day);
  }
  // 生徒を作る前（時計を戻した端末）。
  assert.equal(accepts("2026-08-30", jst9), false);
  assert.equal(accepts("2025-12-08", jst9), false);
  // 年と月をまたぐ。
  assert.equal(accepts("2027-01-01", "2026-12-31T20:00:00.000Z"), true);
  assert.equal(accepts("2026-02-28", "2026-03-01T01:00:00.000Z"), false, "before the student was made");
  assert.equal(notebooks.isAcceptableLocalDay("2026-02-28", new Date("2026-03-01T01:00:00.000Z"), "2026-02-01T00:00:00.000Z"), true);
  // 形の違うもの、存在しない日付。
  for (const day of ["2026-12-8", "20261208", "2026/12/08", "2026-02-30", "2026-13-01", "2026-12-08T00:00", " 2026-12-08", "", 20261208, null]) {
    assert.equal(accepts(day, jst9), false, String(day));
    assert.equal(notebooks.isLocalDayShape(day), false, String(day));
  }
  assert.equal(notebooks.isLocalDayShape("2026-02-28"), true);
  // 生徒を作った時刻が無ければ、黙って下限を外さない。
  assert.throws(() => notebooks.isAcceptableLocalDay("2026-12-08", new Date(jst9)), TypeError);
  assert.throws(() => notebooks.isAcceptableLocalDay("2026-12-08", new Date(jst9), "not a date"), TypeError);
});

test("a well-formed local_day outside the window is not refused: the result is saved with local_day null and counted on the day it arrived", () => {
  // 3 日前・20 日前（遅れて届いた送り直し）はそのまま残る。
  assert.equal(checked({ local_day: "2026-12-05" }).local_day, "2026-12-05");
  assert.equal(checked({ local_day: "2026-11-18" }).local_day, "2026-11-18");
  // 翌々日（未来）と、生徒を作る前は null。
  for (const day of ["2026-12-10", "2027-06-01", "2026-08-30", "2020-01-01"]) {
    const value = checked({ local_day: day });
    assert.equal(value.local_day, null, day);
    assert.equal(value.step_id, "doremi", "the rest of the result is kept");
    // 手帳には、受け取った日（created_at）の UTC の日付で数え、スタンプも普通に押す。
    const { notebook, outcome } = notebooks.applyResult(rules, null, { ...value, ...score(12), created_at: "2026-12-08T03:00:00.000Z" });
    assert.deepEqual(notebook.days, { "2026-12-08": 1 }, day);
    assert.equal(outcome.stamp_earned, true, day);
    assert.equal(notebook.steps.doremi.stamps, 1);
    assert.equal(notebook.note_stats.C4.n, 5, "the note records are counted");
    assert.deepEqual(notebook.stickers, { "quarter-rose": 1 }, "the sticker is counted");
  }
  // 生徒を作った日が新しければ、3 日前でも幅の外。
  assert.equal(checked({ local_day: "2026-12-05" }, NOON_JST, "2026-12-08T01:00:00.000Z").local_day, null);
  assert.equal(checked({ local_day: "2026-12-07" }, NOON_JST, "2026-12-08T01:00:00.000Z").local_day, "2026-12-07");
  // 練習した日が分からない結果では手帳を書き換えない。
  assert.throws(() => notebooks.applyResult(rules, null, { ...checked({ local_day: "2027-06-01" }), created_at: undefined }), /local_day or created_at/);
  // 生徒を作った時刻を渡し忘れたら検査が例外になる（黙って下限を外さない）。
  assert.throws(() => notebooks.validateResult(rules, body(), NOON_JST), TypeError);
});

test("a future local_day does not take over the end of the teacher's streak", () => {
  const at = (iso) => new Date(iso);
  const now = at("2026-12-08T12:00:00.000Z");
  const result = (localDay, createdAt) => ({ accuracy: 0.9, average_reaction_ms: 1000, missed_notes: [], local_day: localDay, created_at: createdAt });
  // 12/6・12/7・12/8 に練習。どれも端末の日付は正しい。
  const days = [result("2026-12-06", "2026-12-06T10:00:00.000Z"), result("2026-12-07", "2026-12-07T10:00:00.000Z"), result("2026-12-08", "2026-12-08T10:00:00.000Z")];
  assert.equal(notebooks.computeProgress(days, now).streak_days, 3);
  // 時計が進んだ端末から 2027-03-01 と届いた結果は、検査で local_day が null になり、受け取った日に数える。
  const future = checked({ local_day: "2027-03-01" }, at("2026-12-08T11:00:00.000Z"));
  assert.equal(future.local_day, null);
  assert.equal(notebooks.computeProgress([...days, { ...future, created_at: "2026-12-08T11:00:00.000Z" }], now).streak_days, 3);
  // 仮に未来の日付がそのまま残っていたら、そこが「最後の日」になって連続が 1 日に崩れる（守っているもの）。
  assert.equal(notebooks.computeProgress([...days, result("2027-03-01", "2026-12-08T11:00:00.000Z")], now).streak_days, 1);
});

test("assignment_id in a D5 result must be a string when it is not empty", () => {
  for (const value of [0, false, true, 5, {}, [], ["asn_1"]]) {
    for (const kind of ["step", "assignment"]) {
      assert.throws(
        () => checked({ kind, step_id: kind === "step" ? "doremi" : null, assignment_id: value }),
        (err) => err instanceof notebooks.ResultError && err.field === "assignment_id",
        `${kind} ${JSON.stringify(value)}`
      );
      assert.throws(() => notebooks.checkAssignmentIdType({ assignment_id: value }), notebooks.ResultError);
    }
  }
  for (const value of ["", null, undefined]) {
    assert.equal(checked({ assignment_id: value }).assignment_id, "");
    notebooks.checkAssignmentIdType({ assignment_id: value });
  }
  assert.equal(checked({ kind: "assignment", step_id: null, assignment_id: "asn_1" }).assignment_id, "asn_1");
});

// ---------------------------------------------------------------------------
// 結果の検査
// ---------------------------------------------------------------------------

test("a complete D5 result passes the checks unchanged", () => {
  const value = checked();
  assert.equal(value.client_result_id, "c-0001-abcdef");
  assert.equal(value.kind, "step");
  assert.equal(value.step_id, "doremi");
  assert.equal(value.song_id, null);
  assert.equal(value.local_day, "2026-12-08");
  assert.deepEqual(value.note_stats, body().note_stats);
  assert.deepEqual(value.mic_stats, body().mic_stats);
  assert.deepEqual(value.screen, { width: 1280, height: 800 });
  // 省いてよいもの。
  const minimal = notebooks.validateResult(rules, {
    client_result_id: "c-0002-abcdef", kind: "weak", local_day: "2026-12-08", total_questions: 0, correct_count: 0, accuracy: 0
  }, NOON_JST, STUDENT_CREATED);
  assert.deepEqual(minimal.note_stats, {});
  assert.equal(minimal.sticker_id, null);
  assert.equal(minimal.input_counts, null);
  assert.equal(minimal.mic_stats, null);
  assert.equal(minimal.duration_ms, null);
  assert.equal(minimal.mode, "random_notes");
  // 曲と宿題。
  const song = checked({ kind: "song", step_id: null, song_id: rules.songIds[0] });
  assert.equal(song.song_id, rules.songIds[0]);
  const homework = checked({ kind: "assignment", step_id: undefined, assignment_id: "asn_123" });
  assert.equal(homework.assignment_id, "asn_123");
});

test("broken values are refused with the name of the field", () => {
  const song = rules.songIds[0];
  const cases = [
    ["client_result_id", { client_result_id: "short" }],
    ["client_result_id", { client_result_id: "has spaces in it" }],
    ["client_result_id", { client_result_id: 12345678 }],
    ["client_result_id", { client_result_id: "x".repeat(65) }],
    ["kind", { kind: "lesson" }],
    ["kind", { kind: undefined }],
    ["step_id", { step_id: "nope" }],
    ["step_id", { step_id: undefined }],
    ["step_id", { kind: "weak" }],
    ["song_id", { kind: "song", step_id: null, song_id: "nope" }],
    ["song_id", { kind: "song", step_id: null }],
    ["song_id", { song_id: song }],
    ["assignment_id", { kind: "assignment", step_id: null }],
    ["assignment_id", { assignment_id: "asn_123" }],
    ["local_day", { local_day: "2026-02-30" }],
    ["local_day", { local_day: "2026-12-8" }],
    ["local_day", { local_day: "" }],
    ["local_day", { local_day: 20261208 }],
    ["local_day", { local_day: undefined }],
    ["total_questions", { total_questions: -1 }],
    ["total_questions", { total_questions: 1.5 }],
    ["total_questions", { total_questions: 1001 }],
    ["total_questions", { total_questions: "12" }],
    ["correct_count", { correct_count: 13 }],
    ["correct_count", { correct_count: -1 }],
    ["accuracy", { accuracy: 0.5 }],
    ["accuracy", { accuracy: 2 }],
    ["accuracy", { accuracy: "0.917" }],
    ["average_reaction_ms", { average_reaction_ms: -5 }],
    ["average_reaction_ms", { average_reaction_ms: 1e9 }],
    ["mode", { mode: "" }],
    ["mode", { mode: "x".repeat(65) }],
    ["missed_notes", { missed_notes: ["F5"] }],
    ["missed_notes", { missed_notes: ["c4"] }],
    ["missed_notes", { missed_notes: "C4" }],
    ["missed_notes", { missed_notes: Array(1001).fill("C4") }],
    ["weak_notes", { weak_notes: ["H4"] }],
    ["note_stats", { note_stats: { F5: { n: 1, ok: 1, ms: 0 } } }],
    ["note_stats", { note_stats: { C4: [1, 1, 1] } }],
    ["note_stats", { note_stats: [] }],
    ["note_stats", { note_stats: { C4: { n: 1, ok: 1, ms: 0, extra: 1 } } }],
    ["note_stats.C4.ok", { note_stats: { C4: { n: 1, ok: 2, ms: 0 } } }],
    ["note_stats.C4.ms", { note_stats: { C4: { n: 1, ok: 1, ms: 70000 } } }],
    ["note_stats.C4.n", { note_stats: { C4: { n: 10001, ok: 0, ms: 0 } } }],
    ["sticker_id", { sticker_id: "gold-star" }],
    ["sticker_id", { sticker_id: 5 }],
    ["input_counts", { input_counts: { voice: 1 } }],
    ["input_counts", { input_counts: [] }],
    ["input_counts.mic", { input_counts: { mic: -1 } }],
    ["input_counts.mic", { input_counts: { mic: 1.5 } }],
    ["mic_stats.mode", { mic_stats: { mode: "fast" } }],
    ["mic_stats.attacks", { mic_stats: { attacks: -1 } }],
    ["mic_stats", { mic_stats: { device: "pixel" } }],
    ["screen.width", { screen: { width: 0, height: 10 } }],
    ["screen.height", { screen: { width: 10 } }],
    ["screen", { screen: { width: 10, height: 10, dpr: 2 } }],
    ["duration_ms", { duration_ms: -1 }],
    ["duration_ms", { duration_ms: 1e9 }]
  ];
  for (const [field, overrides] of cases) {
    assert.throws(() => checked(overrides), (err) => {
      assert.ok(err instanceof notebooks.ResultError, `${JSON.stringify(overrides)}: ${err}`);
      assert.equal(err.field, field, JSON.stringify(overrides).slice(0, 80));
      return true;
    });
  }
});

test("a result is a notebook result only with a client_result_id, and D5 fields without one are refused", () => {
  assert.equal(notebooks.isNotebookResult({ accuracy: 0.5 }), false, "the current screen's form");
  assert.equal(notebooks.isNotebookResult({ accuracy: 0.5, sticker_id: null, local_day: "" }), false);
  assert.equal(notebooks.isNotebookResult({ client_result_id: "c-0001-abcdef" }), true);
  for (const field of notebooks.NOTEBOOK_FIELDS) {
    assert.throws(() => notebooks.isNotebookResult({ accuracy: 0.5, [field]: body()[field] ?? "x" }), (err) => err.field === "client_result_id", field);
  }
});

// ---------------------------------------------------------------------------
// スタンプと手帳
// ---------------------------------------------------------------------------

test("below 85% there is no stamp; 85% earns one; the third stamp clears the step and opens the next", () => {
  let nb = null;
  let step = apply(nb, score(10)); // 83.3%
  assert.equal(step.outcome.stamp_earned, false);
  assert.equal(step.notebook.steps.doremi.stamps, 0);
  assert.equal(step.notebook.steps.doremi.sessions, 1);
  assert.equal(step.notebook.steps.doremi.best, 0.833);
  nb = step.notebook;

  step = apply(nb, score(17, 20)); // ちょうど 85%
  assert.equal(step.outcome.stamp_earned, true);
  nb = step.notebook;
  assert.equal(notebooks.summarize(rules, nb).current_step_id, "doremi");

  step = apply(nb, score(12));
  assert.equal(step.outcome.step_cleared, false);
  nb = step.notebook;
  assert.equal(notebooks.summarize(rules, nb).current_step_stamps, 2);

  step = apply(nb, score(12));
  assert.equal(step.outcome.stamp_earned, true);
  assert.equal(step.outcome.step_cleared, true, "the third stamp clears the step");
  assert.equal(step.outcome.next_step_id, "five");
  nb = step.notebook;
  assert.deepEqual(nb.steps.doremi, { stamps: 3, best: 1, sessions: 4 });
  const summary = notebooks.summarize(rules, nb);
  assert.equal(summary.current_step_id, "five", "the next step is open");
  assert.equal(summary.cleared_steps, 1);
  assert.equal(summary.stamps_to_clear, 3);

  // 4 つ目のスタンプでは、もう「クリア」と言わない。
  step = apply(nb, score(12));
  assert.equal(step.outcome.stamp_earned, true);
  assert.equal(step.outcome.step_cleared, false);
  assert.equal(step.notebook.steps.doremi.stamps, 4);

  // 最後の段階をクリアしても、次は無い。
  let last = null;
  for (let i = 0; i < 3; i += 1) last = apply(last && last.notebook, { ...score(12), step_id: "sight" });
  assert.equal(last.outcome.step_cleared, true);
  assert.equal(last.outcome.next_step_id, null);
});

test("songs keep the best score, note stats add up, stickers count, and the result does not change its input", () => {
  const song = rules.songIds[1];
  const first = apply(null, { kind: "song", step_id: null, song_id: song, ...score(9) });
  assert.equal(first.outcome.song_best, false, "the first play is not a new best");
  assert.deepEqual(first.notebook.songs[song], { best: 0.75, plays: 1 });
  const better = apply(first.notebook, { kind: "song", step_id: null, song_id: song, ...score(11) });
  assert.equal(better.outcome.song_best, true);
  const worse = apply(better.notebook, { kind: "song", step_id: null, song_id: song, ...score(6) });
  assert.equal(worse.outcome.song_best, false);
  assert.deepEqual(worse.notebook.songs[song], { best: 0.917, plays: 3 });
  assert.equal(worse.notebook.steps.doremi, undefined, "a song does not touch the steps");

  assert.deepEqual(worse.notebook.note_stats.C4, { n: 15, ok: 12, ms: 12000 });
  assert.equal(first.outcome.sticker_new, true);
  assert.equal(better.outcome.sticker_new, false);
  assert.deepEqual(worse.notebook.stickers, { "quarter-rose": 3 });
  assert.deepEqual(worse.notebook.days, { "2026-12-08": 3 });

  const frozen = JSON.stringify(first.notebook);
  apply(first.notebook, {});
  assert.equal(JSON.stringify(first.notebook), frozen, "applyResult copies the notebook");
  // 宿題と苦手な音の練習は段階にも曲にも数えない。
  const weak = apply(null, { kind: "weak", step_id: null });
  assert.deepEqual(weak.notebook.steps, {});
  assert.deepEqual(weak.notebook.songs, {});
});

test("the notebook JSON stays bounded however much is practised", () => {
  let nb = null;
  const start = Date.UTC(2024, 0, 1);
  for (let i = 0; i < 3000; i += 1) {
    const kind = ["step", "song", "weak"][i % 3];
    const note = rules.notes[i % rules.notes.length];
    const result = {
      ...body({
        kind,
        step_id: kind === "step" ? rules.stepIds[i % rules.stepIds.length] : null,
        song_id: kind === "song" ? rules.songIds[i % rules.songIds.length] : null,
        sticker_id: rules.stickerIds[i % rules.stickerIds.length],
        note_stats: { [note]: { n: 3, ok: 2, ms: 2000 } }
      }),
      local_day: new Date(start + (i % 1100) * 86400000).toISOString().slice(0, 10)
    };
    // local_day の幅の検査は validateResult の役目なので、ここでは日付を自由に動かす。
    nb = notebooks.applyResult(rules, nb, { ...result, note_stats: result.note_stats }).notebook;
  }
  assert.ok(Object.keys(nb.steps).every((id) => rules.stepIds.includes(id)));
  assert.ok(Object.keys(nb.songs).every((id) => rules.songIds.includes(id)));
  assert.ok(Object.keys(nb.note_stats).every((note) => rules.notes.includes(note)));
  assert.ok(Object.keys(nb.stickers).every((id) => rules.stickerIds.includes(id)));
  assert.equal(Object.keys(nb.days).length, notebooks.LIMITS.days, "only the newest days are kept");
  assert.equal(Object.keys(nb.days).sort()[0], new Date(start + (1100 - 400) * 86400000).toISOString().slice(0, 10));
  const size = JSON.stringify(nb).length;
  assert.ok(size < 16000, `notebook JSON is ${size} bytes after 3000 practices`);
});

// ---------------------------------------------------------------------------
// 連続日数（先生のノートの「れんぞく」）
// ---------------------------------------------------------------------------

function practice(localDay, createdAt) {
  return { accuracy: 0.9, average_reaction_ms: 1000, missed_notes: [], local_day: localDay, created_at: createdAt };
}

test("a practice at 8 a.m. in Japan counts as that day's practice for the streak", () => {
  // 12/7 20:00 と 12/8 08:00（日本時間）。UTC ではどちらも 12/7。
  const results = [
    practice("2026-12-07", "2026-12-07T11:00:00.000Z"),
    practice("2026-12-08", "2026-12-07T23:00:00.000Z")
  ];
  // 先生が見るのは 12/8 10:00（日本時間）= UTC 12/8 01:00。
  const now = new Date("2026-12-08T01:00:00.000Z");
  assert.equal(notebooks.computeProgress(results, now).streak_days, 2);
  // 端末の日付が無い（いまの画面の形）なら UTC の日付で数えるので、同じ 2 回が 1 日にしかならない。
  const legacy = results.map((r) => ({ ...r, local_day: null }));
  assert.equal(notebooks.computeProgress(legacy, now).streak_days, 1);

  // 5 日続けて朝 8 時に練習し、5 日目の 8 時半（UTC ではまだ前日）に見る。
  const mornings = [4, 5, 6, 7, 8].map((d) => practice(`2026-12-0${d}`, `2026-12-0${d - 1}T23:00:00.000Z`));
  assert.equal(notebooks.computeProgress(mornings, new Date("2026-12-07T23:30:00.000Z")).streak_days, 5);
  assert.equal(notebooks.computeProgress(mornings, new Date("2026-12-08T12:00:00.000Z")).streak_days, 5);
});

test("the streak counts back from the last practice day, allows yesterday, and stops at a gap", () => {
  const at = (iso) => new Date(iso);
  const days = (...list) => list.map((d) => practice(d, `${d}T03:00:00.000Z`));
  assert.equal(notebooks.computeProgress([], at("2026-12-08T03:00:00.000Z")).streak_days, 0);
  assert.equal(notebooks.computeProgress(days("2026-12-06", "2026-12-07"), at("2026-12-08T12:00:00.000Z")).streak_days, 2, "yesterday still counts");
  assert.equal(notebooks.computeProgress(days("2026-12-05", "2026-12-06"), at("2026-12-08T12:00:00.000Z")).streak_days, 0, "two days ago does not");
  assert.equal(notebooks.computeProgress(days("2026-12-01", "2026-12-02", "2026-12-04"), at("2026-12-04T12:00:00.000Z")).streak_days, 1);
  assert.equal(notebooks.computeProgress(days("2026-12-08", "2026-12-08", "2026-12-07"), at("2026-12-08T12:00:00.000Z")).streak_days, 2, "two practices on one day are one day");
  const progress = notebooks.computeProgress([
    { ...practice("2026-12-08", "2026-12-08T03:00:00.000Z"), missed_notes: ["D4", "C4"] },
    { ...practice("2026-12-08", "2026-12-08T04:00:00.000Z"), accuracy: 0.5, missed_notes: ["C4"] }
  ], at("2026-12-08T12:00:00.000Z"));
  assert.equal(progress.sessions, 2);
  assert.equal(progress.average_accuracy, 0.7);
  assert.deepEqual(progress.weak_notes, [{ note: "C4", count: 2 }, { note: "D4", count: 1 }]);
});

// ---------------------------------------------------------------------------
// 保存（server/db.js）: 二重に数えない、別の生徒は別、同時でも食い違わない
// ---------------------------------------------------------------------------

function recordWith(store, studentId, overrides, id) {
  const result = { training_result_id: id, student_id: studentId, created_at: new Date().toISOString(), ...checked(overrides) };
  return store.recordTrainingResult(result, (current) => notebooks.applyResult(rules, current, result));
}

test("the store saves a client_result_id once per student and never answers with another student's notebook", () => {
  const store = openDatabase(":memory:");
  store.seedDemoIfEmpty();
  store.insertStudent({ student_id: "stu_other", teacher_id: "teacher_demo", name: "B", level: "初級", created_at: new Date().toISOString() });

  const first = recordWith(store, "student_demo", score(12), "trn_a1");
  assert.equal(first.duplicate, false);
  assert.equal(first.result.client_result_id, "c-0001-abcdef");
  const again = recordWith(store, "student_demo", score(0), "trn_a2");
  assert.equal(again.duplicate, true);
  assert.equal(again.result.training_result_id, "trn_a1", "the saved result, not the new one");
  assert.deepEqual(again.outcome, first.outcome);
  assert.equal(again.notebook.steps.doremi.stamps, 1, "the stamp is counted once");
  assert.equal(store.listTrainingResultsForStudentInOrder("student_demo").length, 1);

  const other = recordWith(store, "stu_other", score(6), "trn_b1");
  assert.equal(other.duplicate, false, "the same client_result_id from another student is a new result");
  assert.equal(other.result.student_id, "stu_other");
  assert.equal(other.notebook.steps.doremi.stamps, 0);
  assert.doesNotMatch(JSON.stringify(other), /trn_a1/);
  assert.equal(store.notebookFor("student_demo").data.steps.doremi.stamps, 1);
  assert.equal(store.notebookFor("nobody"), null);

  // 結果を保存できなければ、手帳も書き換えない（1 つのトランザクション）。
  assert.throws(() => store.recordTrainingResult(
    { training_result_id: "trn_a1", student_id: "student_demo", created_at: new Date().toISOString(), ...checked({ client_result_id: "c-0009-abcdef", ...score(12) }) },
    (current) => notebooks.applyResult(rules, current, checked(score(12)))
  ), /UNIQUE/);
  assert.equal(store.notebookFor("student_demo").data.steps.doremi.stamps, 1);
  store.close();
});

// 子プロセスで同じ DB を開き、決めた時刻に一斉に結果を保存する。
const RECORD_RACE_CHILD = `
const cfg = JSON.parse(process.argv[1]);
const { openDatabase } = require(cfg.dbModule);
const notebooks = require(cfg.notebookModule);
notebooks.loadRules().then((rules) => {
  const store = openDatabase(cfg.file);
  while (Date.now() < cfg.startAt) { /* 同じ瞬間に始めるため */ }
  const out = [];
  for (const item of cfg.items) {
    const result = { training_result_id: item.id, student_id: "student_demo", created_at: new Date().toISOString(), ...item.result };
    const saved = store.recordTrainingResult(result, (current) => notebooks.applyResult(rules, current, result));
    out.push({ duplicate: saved.duplicate, id: saved.result.training_result_id });
  }
  store.close();
  process.stdout.write(JSON.stringify(out));
}).catch((err) => { process.stderr.write(String(err && err.stack)); process.exit(1); });
`;

async function raceRecords(file, itemsByProcess) {
  const startAt = Date.now() + 1500;
  const runs = itemsByProcess.map((items) => new Promise((resolve, reject) => {
    const config = JSON.stringify({ dbModule: DB_MODULE, notebookModule: NOTEBOOK_MODULE, file, startAt, items });
    const child = spawn(process.execPath, ["-e", RECORD_RACE_CHILD, config], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr))));
  }));
  return Promise.all(runs);
}

test("several processes saving at the same moment neither double-count a result nor lose a notebook update", async () => {
  const file = path.join(tmpDir, "race.sqlite");
  const seeded = openDatabase(file);
  seeded.seedDemoIfEmpty();
  seeded.close();
  const item = (cid, pid, n) => ({ id: `trn_${pid}_${n}`, result: checked({ client_result_id: cid, ...score(12) }) });

  // 6 プロセスが同じ client_result_id を同時に送る（再送が重なった場合）。
  const same = await raceRecords(file, Array.from({ length: 6 }, (_, p) => [item("same-result-0001", p, 0)]));
  const saved = same.flat().filter((r) => !r.duplicate);
  assert.equal(saved.length, 1, "exactly one process saves it");
  assert.equal(new Set(same.flat().map((r) => r.id)).size, 1, "every process answers with the same saved result");

  // 6 プロセスが別々の結果を 8 件ずつ同時に送る（2 台で同時に練習した場合を強めたもの）。
  const distinct = await raceRecords(file, Array.from({ length: 6 }, (_, p) =>
    Array.from({ length: 8 }, (_, n) => item(`p${p}-result-${n}`, p, n + 1))));
  assert.ok(distinct.flat().every((r) => !r.duplicate));

  const store = openDatabase(file);
  const { data } = store.notebookFor("student_demo");
  const results = store.listTrainingResultsForStudentInOrder("student_demo");
  store.close();
  assert.equal(results.length, 1 + 6 * 8);
  assert.deepEqual(data.steps.doremi, { stamps: 49, best: 1, sessions: 49 }, "no update is lost");
  assert.deepEqual(data.note_stats.C4, { n: 5 * 49, ok: 4 * 49, ms: 4000 * 49 });
  assert.equal(data.days["2026-12-08"], 49);
  assert.equal(data.stickers["quarter-rose"], 49);
});
