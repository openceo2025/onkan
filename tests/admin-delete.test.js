// 記録を消す道具（WP-6。scripts/admin.js の list-students / delete-student / delete-teacher）。
//
// 守っていること:
// - --confirm を付けないと何も変えない（対象の呼び名と件数と確認コードを見せるだけ）。
// - 確認コードが合わない・別の先生の生徒を指定した・知らないオプション、のどれでも何も消さない。
// - 消すと、その生徒（先生）の練習の結果・手帳・宿題・セッション・設定用リンクが 1 件も残らない。
// - ほかの生徒・ほかの先生の行は 1 行も変わらない（表ごとの行を消す前と比べる）。
// - 動いているサーバーで消すと、消した生徒のログインはその場で切れる。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { openDatabase } = require("../server/db");
const auth = require("../server/auth");
const { runAdmin, startOnkanServer } = require("./helpers/onkan-server");
const { createHttpSession } = require("./helpers/http-session");

const PORT = 18500;
const TABLES = ["teachers", "students", "assignments", "training_results", "notebooks", "sessions", "setup_tokens", "feedback"];

let tmpDir;
test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-admin-delete-"));
});
test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let fileCounter = 0;
function newDbFile() {
  fileCounter += 1;
  return path.join(tmpDir, `delete-${fileCounter}.sqlite`);
}

function env(dbFile) {
  return { ONKAN_ENV: "development", ONKAN_DB_PATH: dbFile, PORT: String(PORT) };
}

function admin(dbFile, args) {
  return runAdmin(args, env(dbFile));
}

const T0 = Date.parse("2026-11-01T00:00:00.000Z");
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString();

// 先生 A（生徒 a1・a2）、先生 B（生徒 b1）。どの生徒にも宿題・練習の結果・手帳・セッションがあり、
// 先生にはセッションと設定用リンクがある。a2 の練習の 1 件は a1 の宿題を指している（ふつうは起きないが、
// 消すと外部キーで落ちる形なので入れておく）。
function seed(dbFile) {
  const store = openDatabase(dbFile);
  let minute = 0;
  const teachers = [
    { teacher_id: "tch_a", email: "a@example.test", name: "A 先生" },
    { teacher_id: "tch_b", email: "b@example.test", name: "B 先生" }
  ];
  const students = [
    { student_id: "stu_a1", teacher_id: "tch_a", name: "あおい" },
    { student_id: "stu_a2", teacher_id: "tch_a", name: "あおい" }, // 同じ呼び名の別の生徒
    { student_id: "stu_b1", teacher_id: "tch_b", name: "ひなた" }
  ];
  for (const t of teachers) {
    store.insertTeacher({ ...t, plan: "beta", created_at: at(minute++) });
    store.createSession({ tokenHash: auth.hashToken(`t-${t.teacher_id}`), accountType: "teacher", accountId: t.teacher_id, now: at(minute), expiresAt: at(100_000) });
    store.createSetupToken({ tokenHash: auth.hashToken(`s-${t.teacher_id}`), teacherId: t.teacher_id, purpose: "initial", now: at(minute), expiresAt: at(100_000) });
    store.insertFeedback({ accountType: "teacher", accountId: t.teacher_id, body: "先生のご意見", createdAt: at(minute) });
  }
  for (const s of students) {
    store.insertStudent({ ...s, level: "初級", created_at: at(minute++) });
    store.createSession({ tokenHash: auth.hashToken(`st-${s.student_id}`), accountType: "student", accountId: s.student_id, now: at(minute), expiresAt: at(100_000) });
    // いまの画面は生徒から受けないが、表は生徒の行も持てる。消す道具はそれも消す。
    store.insertFeedback({ accountType: "student", accountId: s.student_id, body: "せいとの いけん", createdAt: at(minute) });
    store.insertAssignment({
      assignment_id: `asg_${s.student_id}`, teacher_id: s.teacher_id, student_id: s.student_id,
      title: "宿題", mode: "single", note_range: "C4-G4", target_sessions: 3, due_date: "2026-12-01",
      status: "assigned", created_at: at(minute++)
    });
    for (let i = 0; i < 3; i += 1) {
      store.recordTrainingResult({
        training_result_id: `res_${s.student_id}_${i}`, student_id: s.student_id,
        assignment_id: i === 0 ? `asg_${s.student_id}` : "", mode: "single_notes",
        total_questions: 10, correct_count: 9, accuracy: 0.9, average_reaction_ms: 900,
        weak_notes: [], missed_notes: [], created_at: at(minute++)
      }, () => ({ notebook: { version: 1, steps: {}, songs: {}, note_stats: {}, stickers: {}, days: {} }, outcome: null }));
    }
  }
  store.insertTrainingResult({
    training_result_id: "res_cross", student_id: "stu_a2", assignment_id: "asg_stu_a1", mode: "single_notes",
    total_questions: 10, correct_count: 10, accuracy: 1, average_reaction_ms: 800, weak_notes: [], missed_notes: [], created_at: at(minute++)
  });
  store.close();
}

// 表ごとの全行。消す前後で、消してはならない行が 1 文字も変わっていないことを比べる。
function snapshot(dbFile) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const out = {};
    for (const table of TABLES) out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }));
    return out;
  } finally {
    db.close();
  }
}

function rowsAbout(snap, { students = [], teachers = [] }) {
  const studentSet = new Set(students);
  const teacherSet = new Set(teachers);
  const belongs = (table, row) => {
    switch (table) {
      case "teachers": return teacherSet.has(row.id);
      case "students": return studentSet.has(row.id) || teacherSet.has(row.teacher_id);
      case "assignments": return studentSet.has(row.student_id) || teacherSet.has(row.teacher_id);
      case "training_results": return studentSet.has(row.student_id);
      case "notebooks": return studentSet.has(row.student_id);
      case "sessions": return (row.account_type === "student" && studentSet.has(row.account_id)) || (row.account_type === "teacher" && teacherSet.has(row.account_id));
      case "setup_tokens": return teacherSet.has(row.teacher_id);
      case "feedback": return (row.account_type === "student" && studentSet.has(row.account_id)) || (row.account_type === "teacher" && teacherSet.has(row.account_id));
      default: return false;
    }
  };
  const out = {};
  for (const table of TABLES) out[table] = snap[table].filter((row) => belongs(table, row));
  return out;
}

function codeFrom(stdout) {
  const match = /--confirm ([0-9A-F]{4}-[0-9A-F]{4})/.exec(stdout);
  assert.ok(match, `確認コードが出ていない:\n${stdout}`);
  return match[1];
}

test("list-students shows IDs so that two students with the same name can be told apart", async () => {
  const dbFile = newDbFile();
  seed(dbFile);
  const result = await admin(dbFile, ["list-students", "--email", "a@example.test"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /stu_a1\tあおい\t名簿にいる/);
  assert.match(result.stdout, /stu_a2\tあおい\t名簿にいる/);
  assert.doesNotMatch(result.stdout, /stu_b1/);
});

test("delete-student without --confirm changes nothing and shows the name, the counts and a code", async () => {
  const dbFile = newDbFile();
  seed(dbFile);
  const before = snapshot(dbFile);
  const preview = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /まだ何も消していません/);
  assert.match(preview.stdout, /あおい（ID stu_a1/);
  assert.match(preview.stdout, /練習の結果: 3 件/);
  assert.match(preview.stdout, /手帳: 1 冊/);
  assert.match(preview.stdout, /宿題: 1 件/);
  assert.match(preview.stdout, /セッション）: 1 件/);
  assert.match(preview.stdout, /生徒からのご意見: 1 件/);
  assert.match(preview.stdout, /別の生徒の練習の結果 1 件は消さず/);
  assert.match(preview.stdout, /1 か月以内に消えます/);
  codeFrom(preview.stdout);
  assert.deepEqual(snapshot(dbFile), before);
  // 同じ対象なら同じコード（2 回確かめても変わらない）。別の生徒とは違う。
  const again = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1"]);
  assert.equal(codeFrom(again.stdout), codeFrom(preview.stdout));
  const other = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a2"]);
  assert.notEqual(codeFrom(other.stdout), codeFrom(preview.stdout));
});

test("delete-student refuses a wrong code, another teacher's student, an unknown student and unknown options", async () => {
  const dbFile = newDbFile();
  seed(dbFile);
  const before = snapshot(dbFile);
  const codeA2 = codeFrom((await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a2"])).stdout);
  const codeB1 = codeFrom((await admin(dbFile, ["delete-student", "--email", "b@example.test", "--student", "stu_b1"])).stdout);

  // 同じ呼び名の別の生徒のコードでは消えない。
  const wrongCode = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1", "--confirm", codeA2]);
  assert.equal(wrongCode.code, 1);
  assert.match(wrongCode.stderr, /確認コードが合いません。何も消していません/);

  // 先生を取り違えた（b1 は B 先生の生徒）。コードが正しくても断る。
  const wrongTeacher = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_b1", "--confirm", codeB1]);
  assert.equal(wrongTeacher.code, 1);
  assert.match(wrongTeacher.stderr, /a@example\.test の生徒ではありません/);

  const unknown = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_zz"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /この ID の生徒はいません/);

  const noTeacher = await admin(dbFile, ["delete-student", "--email", "zz@example.test", "--student", "stu_a1"]);
  assert.equal(noTeacher.code, 1);

  const badOption = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1", "--yes", "1"]);
  assert.equal(badOption.code, 2);

  const missing = await admin(dbFile, ["delete-student", "--email", "a@example.test"]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--student を指定してください/);

  assert.deepEqual(snapshot(dbFile), before);
});

test("delete-student with the right code removes every row of that student and nothing else", async () => {
  const dbFile = newDbFile();
  seed(dbFile);
  const before = snapshot(dbFile);
  const code = codeFrom((await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1"])).stdout);
  // 小文字やハイフン無しでも受け付ける（コードを手で写すとき）。
  const done = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1", "--confirm", code.toLowerCase().replace("-", "")]);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /練習の結果 3 件、手帳 1 冊、宿題 1 件、セッション 1 件、ご意見 1 件/);
  assert.match(done.stdout, /宿題との結び付きを外しました/);

  const after = snapshot(dbFile);
  const gone = rowsAbout(after, { students: ["stu_a1"] });
  for (const table of TABLES) assert.deepEqual(gone[table], [], `${table} に stu_a1 の行が残っている`);

  // ほかの行は、a2 の練習の結果が a1 の宿題から外れたことを除いて、何も変わっていない。
  const keep = (snap) => rowsAbout(snap, { students: ["stu_a2", "stu_b1"], teachers: ["tch_a", "tch_b"] });
  const expected = keep(before);
  expected.training_results = expected.training_results.map((row) => (row.id === "res_cross" ? { ...row, assignment_id: null } : row));
  expected.students = expected.students.filter((row) => row.id !== "stu_a1");
  expected.assignments = expected.assignments.filter((row) => row.student_id !== "stu_a1");
  assert.deepEqual(keep(after), expected);
  assert.equal(after.teachers.length, 2);

  // 2 回目は「いません」で、何も変えない。
  const twice = await admin(dbFile, ["delete-student", "--email", "a@example.test", "--student", "stu_a1", "--confirm", code]);
  assert.equal(twice.code, 1);
  assert.deepEqual(snapshot(dbFile), after);
});

test("delete-teacher previews, refuses a wrong code, then removes the teacher and all of their students only", async () => {
  const dbFile = newDbFile();
  seed(dbFile);
  const before = snapshot(dbFile);
  const preview = await admin(dbFile, ["delete-teacher", "--email", "a@example.test"]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /まだ何も消していません/);
  assert.match(preview.stdout, /生徒: 2 人/);
  assert.match(preview.stdout, /stu_a1/);
  assert.match(preview.stdout, /stu_a2/);
  assert.match(preview.stdout, /設定用リンク: 1 件/);
  assert.match(preview.stdout, /先生からのご意見: 1 件/);
  assert.match(preview.stdout, /disable-teacher/);
  const code = codeFrom(preview.stdout);
  assert.deepEqual(snapshot(dbFile), before);

  const codeB = codeFrom((await admin(dbFile, ["delete-teacher", "--email", "b@example.test"])).stdout);
  const wrong = await admin(dbFile, ["delete-teacher", "--email", "a@example.test", "--confirm", codeB]);
  assert.equal(wrong.code, 1);
  assert.deepEqual(snapshot(dbFile), before);

  const done = await admin(dbFile, ["delete-teacher", "--email", "a@example.test", "--confirm", code]);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /生徒 2 人の記録を消しました/);

  const after = snapshot(dbFile);
  const gone = rowsAbout(after, { students: ["stu_a1", "stu_a2"], teachers: ["tch_a"] });
  for (const table of TABLES) assert.deepEqual(gone[table], [], `${table} に A 先生の行が残っている`);
  const keep = (snap) => rowsAbout(snap, { students: ["stu_b1"], teachers: ["tch_b"] });
  assert.deepEqual(keep(after), keep(before));
  // B 先生のぶんのほかに行は残っていない。
  for (const table of TABLES) assert.equal(after[table].length, keep(after)[table].length, table);
});

test("deleting a student on a running server signs that student out at once", async () => {
  const dbFile = newDbFile();
  const server = await startOnkanServer({ port: PORT, dbFile, runtimeFile: path.join(tmpDir, "state.json") });
  try {
    const teacher = createHttpSession(server.base);
    assert.equal((await teacher.post("/api/v1/auth/demo-login", { role: "teacher" })).status, 200);
    const added = await teacher.post("/api/v1/students", { name: "けす", level: "初級" });
    assert.equal(added.status, 201, added.text);
    const studentId = added.body.student.student_id;
    const student = createHttpSession(server.base);
    assert.equal((await student.post("/api/v1/auth/join", { code: added.body.student.join_code })).status, 200);
    assert.equal((await student.get("/api/v1/me")).status, 200);

    const runEnv = (args) => runAdmin(args, server.env);
    const code = codeFrom((await runEnv(["delete-student", "--email", "teacher@example.com", "--student", studentId])).stdout);
    const done = await runEnv(["delete-student", "--email", "teacher@example.com", "--student", studentId, "--confirm", code]);
    assert.equal(done.code, 0, done.stderr);

    assert.equal((await student.get("/api/v1/me")).status, 401);
    const list = await teacher.get("/api/v1/students");
    assert.equal(list.status, 200);
    assert.ok(!list.body.students.some((s) => s.student_id === studentId));
    // デモの生徒は残っている。
    assert.ok(list.body.students.some((s) => s.student_id === "student_demo"));
  } finally {
    await server.stop();
  }
});
