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
      email: "",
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
    child.on("exit", (code) => resolve({ index, code, stdout, stderr }));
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
      assert.equal(store.firstAccountByRole("teacher").account_id, "teacher_demo");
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
    email: "",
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
  assert.equal(store.findAccount("stu_rolled_back"), null);

  // await を挟むと COMMIT の後で残りが走るので、非同期の関数は受け付けない。
  assert.throws(() => store.transaction(async () => {
    store.insertStudent(sampleStudent("stu_async"));
  }), /synchronous/);
  assert.equal(store.findAccount("stu_async"), null);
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
  assert.equal(store.firstAccountByRole("teacher"), null, "an empty database has no demo account");
  store.seedDemoIfEmpty();
  assert.deepEqual(Object.keys(store.findAccount("teacher_demo")), ["account_id", "role", "name", "email", "created_at"]);
  assert.deepEqual(Object.keys(store.findAccount("student_demo")), ["account_id", "role", "name", "email", "teacher_id", "created_at"]);
  assert.equal(store.firstAccountByRole("teacher").account_id, "teacher_demo");
  assert.equal(store.firstAccountByRole("student").account_id, "student_demo");
  store.insertStudent(sampleStudent("stu_second"));
  assert.equal(store.firstAccountByRole("student").account_id, "student_demo", "the first student stays the demo login");
  assert.equal(store.teacherOwnsStudent("teacher_demo", "stu_second"), true);
  assert.equal(store.teacherOwnsStudent("teacher_other", "stu_second"), false);
  assert.equal(store.findAccount(""), null);
  store.close();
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
