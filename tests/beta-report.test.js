// βの数字（scripts/beta_report.js、計画書 6 章、WP-6）。
//
// 完了条件「手元の DB に複数の先生と生徒、4 週間ぶんの練習を作り、beta_report.js の数字が手計算と合う」を固定する。
// 下の seed のコメントに、手で数えた値を書いてある。テストはその値と、計算の結果・CLI の Markdown の両方を比べる。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { openDatabase } = require("../server/db");
const { computeBetaReport, screenClass } = require("../scripts/beta_report");
const { baseEnv } = require("./helpers/onkan-server");

const SCRIPT = path.join(__dirname, "..", "scripts", "beta_report.js");
const AS_OF = "2026-11-30";

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const TABLET = { width: 768, height: 1024 };

let tmpDir;
let dbFile;
test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-beta-report-"));
  dbFile = path.join(tmpDir, "beta.sqlite");
  seed(dbFile);
});
test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// 手計算（基準日 2026-11-30。1 日目 = 最初の練習の日。対象 = 基準日 − 最初の日 ≥ 28。続いている = 22〜28 日目に 2 日以上）
//
// A 先生
//   a1: 11-01(1) 11-02 11-08 11-15 11-22(22 日目) 11-25(25 日目。local_day が無く、受け取った時刻の UTC の日付で数える)
//       12-01 は基準日より後なので数えない。→ 6 日、経過 29、対象、22〜28 日目 2 日 → 続いている。週あたり 6 ÷ (30/7) = 1.40
//   a2: 11-01 11-03 11-23(23 日目) → 3 日、経過 29、対象、22〜28 日目 1 日 → 続いていない。週あたり 3 ÷ (30/7) = 0.70
//       （11-03 は 2 回練習しているが 1 日）
//   a3: 練習なし
//   → 対象 2、続いている 1、継続率 50.0%
// B 先生
//   b1: 11-10 11-12 11-20 11-25 → 4 日、経過 20、対象の前。週あたり 4 ÷ (21/7) = 1.33
//   b2: 10-20(1) 11-10(22 日目) 11-16(28 日目) 11-17(29 日目。窓の外) → 4 日、経過 41、対象、22〜28 日目 2 日 → 続いている。
//       週あたり 4 ÷ (42/7) = 0.67。11-16 は local_day が 11-16、受け取った時刻は 11-15T20:00Z（日本の朝 5 時）で、端末の日付で数える。
//   → 対象 1、続いている 1、継続率 100.0%
// 全体: 先生 2、生徒 5（練習したことがある 4）、対象 3、続いている 2、継続率 66.7%
//   週あたりの中央値: 0.667, 0.70, 1.333, 1.40 → (0.70 + 1.333) / 2 = 1.02。分布: 1 日未満 2 人、1〜2 日 2 人
// マイク（基準日までの練習は 18 回: a1 6・a2 4・b1 4・b2 4。b2 の 11-17 は 22〜28 日目の外だが、基準日より前なので数える）
//   答え方の記録があるのは a1 の 5 回（11-25 は WP-4b より前の形で記録なし）と b2 の 11-10 の 1 回 = 6 回。端末はパソコン（1280×800）・スマホ（390×844）・タブレット（768×1024）。マイクで答えたのは
//   a1 の 11-01・11-02 と b2 の 11-10 = 3 回 → 50.0%。記録の無い 12 回は除く。
//   聴き取れなかった: a1 11-01（二段階・スマホ）1/10、a1 11-02（二段階・パソコン）5/20、b2 11-10（かんたん・タブレット）0/5
//   → 6 / 35 = 17.1%
function seed(file) {
  const store = openDatabase(file);
  let n = 0;
  const teacher = (id, email, name) => store.insertTeacher({ teacher_id: id, email, name, plan: "beta", created_at: "2026-10-01T00:00:00.000Z" });
  const student = (id, teacherId) => store.insertStudent({ student_id: id, teacher_id: teacherId, name: `呼び名${id}`, level: "初級", created_at: "2026-10-01T00:00:00.000Z" });
  const practice = (studentId, day, extra = {}) => {
    n += 1;
    store.insertTrainingResult({
      training_result_id: `res_${n}`, student_id: studentId, assignment_id: "", mode: "single_notes",
      total_questions: 10, correct_count: 9, accuracy: 0.9, average_reaction_ms: 900, weak_notes: [], missed_notes: [],
      created_at: `${day}T03:00:00.000Z`, local_day: day, ...extra
    });
  };
  const mic = (mic, stats, screen) => ({
    input_counts: { mic, screen: 10 - mic, computer: 0 },
    mic_stats: stats,
    screen
  });
  teacher("tch_a", "a@example.test", "A 先生");
  teacher("tch_b", "b@example.test", "B 先生");
  student("stu_a1aaaaaaaa", "tch_a");
  student("stu_a2aaaaaaaa", "tch_a");
  student("stu_a3aaaaaaaa", "tch_a");
  student("stu_b1bbbbbbbb", "tch_b");
  student("stu_b2bbbbbbbb", "tch_b");

  practice("stu_a1aaaaaaaa", "2026-11-01", mic(3, { attacks: 10, resolved: 9, unresolved: 1, clipped: 0, mode: "full" }, PHONE));
  practice("stu_a1aaaaaaaa", "2026-11-02", mic(4, { attacks: 20, resolved: 15, unresolved: 5, clipped: 0, mode: "full" }, DESKTOP));
  practice("stu_a1aaaaaaaa", "2026-11-08", mic(0, null, PHONE));
  practice("stu_a1aaaaaaaa", "2026-11-15", mic(0, null, PHONE));
  practice("stu_a1aaaaaaaa", "2026-11-22", mic(0, null, PHONE));
  practice("stu_a1aaaaaaaa", "2026-11-25", { local_day: null });
  practice("stu_a1aaaaaaaa", "2026-12-01", mic(5, { attacks: 99, resolved: 0, unresolved: 99, clipped: 0, mode: "full" }, PHONE));

  practice("stu_a2aaaaaaaa", "2026-11-01");
  practice("stu_a2aaaaaaaa", "2026-11-03");
  practice("stu_a2aaaaaaaa", "2026-11-03");
  practice("stu_a2aaaaaaaa", "2026-11-23");

  for (const day of ["2026-11-10", "2026-11-12", "2026-11-20", "2026-11-25"]) practice("stu_b1bbbbbbbb", day);

  practice("stu_b2bbbbbbbb", "2026-10-20");
  practice("stu_b2bbbbbbbb", "2026-11-10", mic(2, { attacks: 5, resolved: 5, unresolved: 0, clipped: 0, mode: "legacy_pitch_only" }, TABLET));
  practice("stu_b2bbbbbbbb", "2026-11-16", { created_at: "2026-11-15T20:00:00.000Z" });
  practice("stu_b2bbbbbbbb", "2026-11-17");
  store.close();
}

function rows() {
  const store = openDatabase(dbFile);
  try {
    return store.betaReportRows();
  } finally {
    store.close();
  }
}

function runReport(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      env: baseEnv({ ONKAN_ENV: "development", ONKAN_DB_PATH: dbFile }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) < 1e-9, `${label}: ${actual} != ${expected}`);

test("the figures match the hand count for every student, teacher and overall", () => {
  const report = computeBetaReport(rows(), AS_OF);
  const byId = Object.fromEntries(report.teachers.flatMap((t) => t.figures).map((f) => [f.id, f]));

  assert.deepEqual(
    { days: byId.stu_a1aaaaaaaa.days, elapsed: byId.stu_a1aaaaaaaa.elapsed, eligible: byId.stu_a1aaaaaaaa.eligible, week4: byId.stu_a1aaaaaaaa.week4Days, retained: byId.stu_a1aaaaaaaa.retained },
    { days: 6, elapsed: 29, eligible: true, week4: 2, retained: true });
  near(byId.stu_a1aaaaaaaa.perWeek, 6 / (30 / 7), "a1 per week");
  assert.deepEqual([byId.stu_a2aaaaaaaa.days, byId.stu_a2aaaaaaaa.week4Days, byId.stu_a2aaaaaaaa.retained], [3, 1, false]);
  near(byId.stu_a2aaaaaaaa.perWeek, 3 / (30 / 7), "a2 per week");
  assert.equal(byId.stu_a3aaaaaaaa.practiced, false);
  assert.deepEqual([byId.stu_b1bbbbbbbb.days, byId.stu_b1bbbbbbbb.elapsed, byId.stu_b1bbbbbbbb.eligible], [4, 20, false]);
  near(byId.stu_b1bbbbbbbb.perWeek, 4 / 3, "b1 per week");
  assert.deepEqual(
    [byId.stu_b2bbbbbbbb.firstDay, byId.stu_b2bbbbbbbb.days, byId.stu_b2bbbbbbbb.elapsed, byId.stu_b2bbbbbbbb.week4Days, byId.stu_b2bbbbbbbb.retained],
    ["2026-10-20", 4, 41, 2, true]);
  near(byId.stu_b2bbbbbbbb.perWeek, 4 / 6, "b2 per week");

  const [a, b] = report.teachers;
  assert.deepEqual([a.students, a.practiced, a.eligible, a.retained], [3, 2, 2, 1]);
  near(a.retention, 0.5, "A retention");
  assert.deepEqual([b.students, b.practiced, b.eligible, b.retained], [2, 2, 1, 1]);
  near(b.retention, 1, "B retention");

  const o = report.overall;
  assert.deepEqual([o.teachers, o.students, o.practiced, o.eligible, o.retained], [2, 5, 4, 3, 2]);
  near(o.retention, 2 / 3, "overall retention");
  near(o.medianPerWeek, (3 / (30 / 7) + 4 / 3) / 2, "median per week");
  assert.deepEqual(o.buckets.map((x) => x.count), [2, 2, 0, 0, 0]);
  assert.deepEqual([o.mic.practices, o.mic.known, o.mic.unknown, o.mic.micUsed, o.mic.attacks, o.mic.unresolved], [18, 6, 12, 3, 35, 6]);
  assert.deepEqual(o.mic.groups.map((g) => [g.mode, g.screen, g.practices, g.attacks, g.unresolved]), [
    ["かんたん", "タブレット", 1, 5, 0],
    ["二段階", "スマホ", 1, 10, 1],
    ["二段階", "パソコン", 1, 20, 5]
  ]);
});

test("counting only local_day would drop practices: the null local_day row is counted by its UTC date", () => {
  const data = rows();
  const withoutFallback = computeBetaReport({ ...data, results: data.results.filter((r) => r.local_day) }, AS_OF);
  const a1 = withoutFallback.teachers[0].figures.find((f) => f.id === "stu_a1aaaaaaaa");
  // 11-25 が抜けると 22〜28 日目が 1 日になり、続いていないことになる。
  assert.equal(a1.week4Days, 1);
  assert.equal(a1.retained, false);
  // 本物の計算では数えている（上のテスト）。
});

test("the Markdown shows the same numbers, student ID prefixes only, and no student names", async () => {
  const result = await runReport(["--as-of", AS_OF]);
  assert.equal(result.code, 0, result.stderr);
  const md = result.stdout;
  assert.match(md, /^# Onkan βの数字（基準日 2026-11-30）/);
  assert.match(md, /\| 先生 \| 2 人 \|/);
  assert.match(md, /\| 生徒（練習したことがある \/ 全員） \| 4 \/ 5 人 \|/);
  assert.match(md, /\| 対象の生徒（最初の練習から 28 日以上） \| 3 人 \|/);
  assert.match(md, /\| 4 週目に続いている生徒（22〜28 日目に 2 日以上） \| 2 人 \|/);
  assert.match(md, /\| 継続率 \| 66\.7%（50% 以上） \|/);
  assert.match(md, /\| 週あたりの練習日数（中央値） \| 1\.02 日 \|/);
  assert.match(md, /\| マイクを使った割合 \| 50\.0%（3 \/ 6 回。答え方の記録が無い 12 回は除く） \|/);
  assert.match(md, /\| 聴き取れなかった割合 \| 17\.1%（6 \/ 35 打鍵） \|/);
  assert.match(md, /### a@example\.test（A 先生、beta）/);
  assert.match(md, /\| 継続率 \| 50\.0%（50% 以上） \|/);
  assert.match(md, /\| 継続率 \| 100\.0%（50% 以上） \|/);
  assert.match(md, /\| stu_a1aaaa \| 2026-11-01 \| 30 日目 \| 6 \| 1\.40 \| 2 日 \| 続いている \|/);
  assert.match(md, /\| stu_a2aaaa \| 2026-11-01 \| 30 日目 \| 3 \| 0\.70 \| 1 日 \| 続いていない \|/);
  assert.match(md, /\| stu_a3aaaa \| - \| - \| 0 \| - \| - \| まだ練習していない \|/);
  assert.match(md, /\| stu_b1bbbb \| 2026-11-10 \| 21 日目 \| 4 \| 1\.33 \| - \| 対象の前（21 日目） \|/);
  assert.match(md, /\| 二段階 \| パソコン \| 1 回 \| 20 \| 5 \| 25\.0% \|/);
  assert.doesNotMatch(md, /呼び名stu_/);
  assert.doesNotMatch(md, /stu_a1aaaaaaaa/);
});

test("the report refuses a bad --as-of and unknown arguments, and an empty database is fine", async () => {
  assert.equal((await runReport(["--as-of", "2026-02-30"])).code, 2);
  assert.equal((await runReport(["--teacher", "a@example.test"])).code, 2);
  const empty = computeBetaReport({ teachers: [], students: [], results: [] }, AS_OF);
  assert.equal(empty.overall.retention, null);
  assert.equal(screenClass(null), "不明");
  assert.equal(screenClass({ width: 480, height: 900 }), "スマホ");
  assert.equal(screenClass({ width: 1024, height: 768 }), "タブレット");
  assert.equal(screenClass({ width: 1366, height: 1024 }), "タブレット");
  assert.equal(screenClass({ width: 1280, height: 800 }), "パソコン");
  assert.equal(screenClass({ width: 1920, height: 1080 }), "パソコン");
});
