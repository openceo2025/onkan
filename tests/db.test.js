// server/db.js（SQLite の保存先）の単体検証。WP-2（T-703）。
// API を通した検証（並行 50 件、再起動、production の 404）は tests/api.test.js にある。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { openDatabase, LATEST_VERSION, MIGRATIONS } = require("../server/db");

const DB_MODULE = path.join(__dirname, "..", "server", "db.js");

// 子プロセスが実行する内容。ラウンドごとに決めた時刻まで回して待ってから、同じファイルを開き、
// デモの先生と生徒を（空なら）作り、生徒を 1 人足して閉じる。開くのに失敗したらその理由を返す。
// 時刻は全プロセスで共通の Date.now() で合わせ、プロセスの番号 × staggerMs だけずらせる。
const OPEN_RACE_CHILD = `
const cfg = JSON.parse(process.argv[1]);
const { openDatabase } = require(cfg.dbModule);
const errors = [];
cfg.rounds.forEach((round, i) => {
  const at = cfg.startAt + i * cfg.intervalMs + round.staggerMs * cfg.index;
  while (Date.now() < at) { /* 同じ瞬間に開くため、時刻まで回して待つ */ }
  try {
    const store = openDatabase(round.file);
    store.seedDemoIfEmpty();
    store.insertStudent({
      student_id: "stu_p" + cfg.index + "_r" + i,
      teacher_id: "teacher_demo",
      name: "p",
      level: "初級",
      created_at: new Date().toISOString()
    });
    store.close();
    errors.push(null);
  } catch (err) {
    errors.push(String(err && err.message));
  }
});
process.stdout.write(JSON.stringify(errors));
`;

const RACE_PROCESSES = 8;
const RACE_INTERVAL_MS = 150;

// rounds: [{ file, staggerMs }]。8 プロセスが全ラウンドを同じ時刻に走らせ、開けなかった回を返す。
async function openFromManyProcesses(rounds) {
  // プロセスの起動を待つ余裕。遅れて起きたプロセスは、その回だけ揃わずに開く（失敗はしない）。
  const startAt = Date.now() + 800;
  const children = Array.from({ length: RACE_PROCESSES }, (_, index) => new Promise((resolve, reject) => {
    const config = JSON.stringify({ dbModule: DB_MODULE, rounds, startAt, intervalMs: RACE_INTERVAL_MS, index });
    const child = spawn(process.execPath, ["-e", OPEN_RACE_CHILD, config], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    // exit の時点では、出力をまだ読み終えていないことがある（Linux で実際に落ちた）。close まで待つ。
    child.on("close", (code) => resolve({ index, code, stdout, stderr }));
  }));
  const failures = [];
  for (const { index, code, stdout, stderr } of await Promise.all(children)) {
    assert.equal(code, 0, `child ${index} crashed: ${stderr}`);
    JSON.parse(stdout).forEach((message, round) => {
      if (message) failures.push({ process: index, round, message });
    });
  }
  return failures;
}

function assertEveryOpenSucceeded(failures, rounds) {
  const total = rounds.length * RACE_PROCESSES;
  const messages = [...new Set(failures.map((item) => item.message))].join(" / ");
  assert.equal(failures.length, 0, `${failures.length} of ${total} opens failed: ${messages}`);
  for (const { file } of new Set(rounds)) {
    const store = openDatabase(file);
    try {
      assert.deepEqual(store.schemaVersions(), MIGRATIONS.map((item) => item.version), "each migration is applied exactly once");
      assert.equal(store.demoAccount("teacher").account_id, "teacher_demo");
      // デモの生徒 1 人と、プロセスごとに 1 人。
      assert.equal(store.listStudentsByTeacher("teacher_demo").length, 1 + RACE_PROCESSES);
    } finally {
      store.close();
    }
  }
}

let tmpDir;

test.before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-db-test-"));
});

test.after(() => {
  // どの検証も store を閉じてから終わる。Windows では開いたままのファイルを消せない。
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function dbPath(name) {
  return path.join(tmpDir, `${name}.sqlite`);
}

function sampleStudent(id, teacherId = "teacher_demo") {
  return {
    student_id: id,
    teacher_id: teacherId,
    name: "テスト生徒",
    level: "初級",
    created_at: new Date().toISOString()
  };
}

test("migrations are numbered in order and the newest is LATEST_VERSION", () => {
  const versions = MIGRATIONS.map((item) => item.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
  assert.equal(new Set(versions).size, versions.length);
  assert.equal(LATEST_VERSION, versions[versions.length - 1]);
});

test("running the migrations twice changes nothing and keeps the data", () => {
  const file = dbPath("migrate-twice");
  const store = openDatabase(file);
  assert.deepEqual(store.schemaVersions(), MIGRATIONS.map((item) => item.version));
  assert.equal(store.seedDemoIfEmpty(), true);
  store.insertStudent(sampleStudent("stu_keep"));
  store.insertTrainingResult({
    training_result_id: "trn_keep",
    student_id: "stu_keep",
    assignment_id: "",
    mode: "single_notes",
    total_questions: 12,
    correct_count: 11,
    accuracy: 0.917,
    average_reaction_ms: 1200,
    weak_notes: [{ note: "B4", count: 1 }],
    missed_notes: ["B4"],
    created_at: new Date().toISOString()
  });

  // 同じ接続でもう一度流す。
  assert.deepEqual(store.migrate(), [], "nothing is applied a second time");
  store.close();

  // 開き直すと openDatabase がまた流す（サーバーの再起動と同じ）。
  const reopened = openDatabase(file);
  assert.deepEqual(reopened.migrate(), []);
  assert.deepEqual(reopened.schemaVersions(), MIGRATIONS.map((item) => item.version));
  assert.equal(reopened.seedDemoIfEmpty(), false, "demo accounts are created only once");
  assert.deepEqual(reopened.listStudentsByTeacher("teacher_demo").map((item) => item.student_id), ["student_demo", "stu_keep"]);
  const [result] = reopened.listTrainingResultsForStudentInOrder("stu_keep");
  assert.equal(result.training_result_id, "trn_keep");
  assert.equal(result.assignment_id, "", "a result without an assignment reads back as an empty string");
  assert.deepEqual(result.weak_notes, [{ note: "B4", count: 1 }]);
  assert.deepEqual(result.missed_notes, ["B4"]);
  reopened.close();
});

test("the database file uses WAL and enforces foreign keys", () => {
  const file = dbPath("pragmas");
  const store = openDatabase(file);
  store.seedDemoIfEmpty();
  assert.ok(fs.existsSync(`${file}-wal`), "WAL mode keeps a -wal file next to the database");
  assert.throws(
    () => store.insertStudent(sampleStudent("stu_orphan", "teacher_missing")),
    /FOREIGN KEY/,
    "a student must belong to an existing teacher"
  );
  store.close();
});

test("a failed transaction leaves nothing behind", () => {
  const store = openDatabase(dbPath("rollback"));
  store.seedDemoIfEmpty();
  assert.throws(() => store.transaction(() => {
    store.insertStudent(sampleStudent("stu_rolled_back"));
    throw new Error("stop halfway");
  }), /stop halfway/);
  assert.equal(store.findStudent("stu_rolled_back"), null);

  // await を挟むと COMMIT の後で残りが走るので、非同期の関数は受け付けない。
  assert.throws(() => store.transaction(async () => {
    store.insertStudent(sampleStudent("stu_async"));
  }), /synchronous/);
  assert.equal(store.findStudent("stu_async"), null);
  store.close();
});

test("a database written by a newer server is refused before anything is written", () => {
  const file = dbPath("newer");
  openDatabase(file).close();
  const raw = new DatabaseSync(file);
  raw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
    .run(LATEST_VERSION + 1, "from_the_future", new Date().toISOString());
  raw.close();
  assert.throws(() => openDatabase(file), /newer than this server/);
});

test("accounts are derived from the teacher and student rows", () => {
  const store = openDatabase(":memory:");
  assert.equal(store.demoAccount("teacher"), null, "an empty database has no demo account");
  store.seedDemoIfEmpty();
  // パスワードのハッシュと参加コードは、本人に返す形（/me）に含めない（WP-3a）。
  assert.deepEqual(Object.keys(store.accountFor("teacher", "teacher_demo")), ["account_id", "role", "name", "email", "plan", "student_limit", "created_at"]);
  assert.deepEqual(Object.keys(store.accountFor("student", "student_demo")), ["account_id", "role", "name", "teacher_id", "created_at"]);
  assert.equal(store.accountFor("student", "teacher_demo"), null, "the account type must match the row");
  assert.equal(store.accountFor("teacher", "student_demo"), null);
  assert.equal(store.demoAccount("teacher").account_id, "teacher_demo");
  assert.equal(store.demoAccount("student").account_id, "student_demo");
  assert.equal(store.demoAccount("admin"), null);
  store.insertStudent(sampleStudent("stu_second"));
  assert.equal(store.demoAccount("student").account_id, "student_demo", "the demo login stays the demo student");
  assert.equal(store.teacherOwnsStudent("teacher_demo", "stu_second"), true);
  assert.equal(store.teacherOwnsStudent("teacher_other", "stu_second"), false);
  assert.equal(store.accountFor("teacher", ""), null);
  assert.equal(store.accountFor("admin", "teacher_demo"), null);

  // 無効にした先生とアーカイブした生徒は、行が残っていても本人として扱わない。
  store.updateStudent("stu_second", { name: "テスト生徒", level: "初級", archived_at: new Date().toISOString() });
  assert.equal(store.accountFor("student", "stu_second"), null);
  store.insertTeacher({ teacher_id: "tch_real", email: "real@example.test", name: "本物の先生", plan: "free", created_at: new Date().toISOString() });
  store.disableTeacher("teacher_demo", new Date().toISOString());
  assert.equal(store.accountFor("teacher", "teacher_demo"), null);
  // デモの先生を無効にしても、ほかの先生の代わりには入らない（WP-3a の確認の F1）。
  assert.equal(store.demoAccount("teacher"), null, "a disabled demo teacher is not replaced by another teacher");
  assert.equal(store.accountFor("student", "student_demo").account_id, "student_demo", "a disabled teacher's students keep practicing");
  store.close();
});

// デモログインはデモの先生と生徒の本人だけに入る。サーバーを起動する前に admin.js で本物の先生を作った DB には
// デモの行が無いので、どちらの役も null（以前は最初に作った先生と生徒が返っていた。WP-3a の確認の F1）。
test("the demo login account is only the demo rows, never the first real teacher or student", () => {
  const store = openDatabase(":memory:");
  store.insertTeacher({ teacher_id: "tch_first", email: "first@example.test", name: "最初の先生", plan: "beta", created_at: new Date().toISOString() });
  store.insertStudent(sampleStudent("stu_first", "tch_first"));
  assert.equal(store.seedDemoIfEmpty(), false, "demo rows are created only in an empty database");
  assert.equal(store.demoAccount("teacher"), null);
  assert.equal(store.demoAccount("student"), null);
  assert.equal(store.accountFor("teacher", "tch_first").account_id, "tch_first");
  store.close();
});

// WP-2 の DB（マイグレーション 1 だけ）を開くと、生徒に参加コードが付き、記録はそのまま残る（WP-3a）。
test("a WP-2 database gains join codes and keeps every record", () => {
  const file = dbPath("from-wp2");
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  raw.exec(MIGRATIONS[0].sql);
  const now = new Date().toISOString();
  raw.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'initial', ?)").run(now);
  raw.prepare("INSERT INTO teachers (id, email, name, created_at) VALUES (?, ?, ?, ?)").run("tch_old", "old@example.com", "旧い先生", now);
  for (let i = 0; i < 5; i += 1) {
    raw.prepare("INSERT INTO students (id, teacher_id, name, email, level, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`stu_old_${i}`, "tch_old", `生徒${i}`, i === 0 ? "parent@example.com" : "", "初級", now);
  }
  raw.prepare(`INSERT INTO training_results (id, student_id, assignment_id, mode, total_questions, correct_count, accuracy,
    average_reaction_ms, weak_notes, missed_notes, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run("trn_old", "stu_old_0", "single_notes", 12, 10, 0.833, 1300, "[]", "[\"F4\"]", now);
  raw.close();

  const store = openDatabase(file);
  assert.deepEqual(store.schemaVersions(), MIGRATIONS.map((item) => item.version));
  const students = store.listStudentsByTeacher("tch_old");
  assert.deepEqual(students.map((item) => item.student_id), ["stu_old_0", "stu_old_1", "stu_old_2", "stu_old_3", "stu_old_4"]);
  const codes = students.map((item) => item.join_code);
  for (const code of codes) assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{10}$/);
  assert.equal(new Set(codes).size, codes.length, "every student gets their own code");
  assert.equal(store.findActiveStudentByJoinCode(codes[2]).account_id, "stu_old_2");
  assert.equal(students[0].archived_at, null);
  const teacher = store.findTeacherById("tch_old");
  assert.equal(teacher.plan, "free");
  assert.equal(teacher.password_hash, null, "a teacher from WP-2 has no password until a setup link is used");
  const [result] = store.listTrainingResultsForStudentInOrder("stu_old_0");
  assert.equal(result.training_result_id, "trn_old");
  assert.deepEqual(result.missed_notes, ["F4"]);
  store.close();

  // 生徒のメールアドレスの列は落ちている（計画書 3 章 5）。
  const check = new DatabaseSync(file);
  const columns = check.prepare("PRAGMA table_info(students)").all().map((row) => row.name);
  assert.ok(!columns.includes("email"), `students columns: ${columns.join(", ")}`);
  // 参加コードは一意（索引で二重を防ぐ）。
  assert.throws(() => check.prepare("UPDATE students SET join_code = ? WHERE id = ?").run(codes[0], "stu_old_1"), /UNIQUE/);
  check.close();
});

// マイグレーションの up は同期でなければならない（await を挟むと COMMIT の後で残りが走る）。
// 非同期の up を持つ番号を一時的に足し、例外になって何も残らないことを確かめる。
test("a migration whose up returns a promise is rolled back", () => {
  const file = dbPath("async-up");
  openDatabase(file).close();
  const version = LATEST_VERSION + 1;
  MIGRATIONS.push({
    version,
    name: "async_up",
    sql: "CREATE TABLE should_not_exist (id INTEGER)",
    async up() {}
  });
  try {
    assert.throws(() => openDatabase(file), /must be synchronous/);
  } finally {
    MIGRATIONS.pop();
  }
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare("SELECT 1 FROM sqlite_master WHERE name = 'should_not_exist'").get(), undefined);
  assert.equal(raw.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(version), undefined);
  raw.close();
});

// 本番は 1 プロセスだが、デプロイで新旧のプロセスが重なるときや、バックアップ・運用の道具が
// 動作中のサーバーと同じ DB を開くときに、複数のプロセスが同時に openDatabase を呼ぶ。
// busy_timeout を journal_mode より後に設定していたころは、相手が書いている最中に開くと
// 待たずに「database is locked」で落ちていた（このテストで 8 プロセス × 10 回中 22〜24 回）。
test("several processes can open an empty database at the same moment", async () => {
  const rounds = Array.from({ length: 10 }, (_, i) => ({ file: dbPath(`race-empty-${i}`), staggerMs: 0 }));
  const failures = await openFromManyProcesses(rounds);
  assertEveryOpenSucceeded(failures, rounds);
});

// 既にある DB では、全員が同じ瞬間に開くと読むだけなのでぶつからない。ぶつかるのは、誰かが
// 書いている最中や閉じる（WAL を本体へ戻す）最中に開いたとき。どれだけずらすと重なるかは
// 機械の速さで変わるので、ずらし幅を 1〜6ms で振る（この機械では 4ms で 10 回すべてが落ちた）。
test("several processes can open an existing database while others write and close", async () => {
  const rounds = [];
  for (const staggerMs of [1, 2, 3, 4, 5, 6]) {
    for (const copy of [0, 1]) {
      const file = dbPath(`race-existing-${staggerMs}-${copy}`);
      const store = openDatabase(file);
      store.seedDemoIfEmpty();
      store.close();
      rounds.push({ file, staggerMs });
    }
  }
  const failures = await openFromManyProcesses(rounds);
  assertEveryOpenSucceeded(failures, rounds);
});
