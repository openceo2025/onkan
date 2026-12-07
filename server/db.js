// 保存先（SQLite）への出入りは、このファイルだけが行う（docs/RELEASE_IMPLEMENTATION_PLAN.md D2）。
// `node:sqlite` を require するのも SQL を書くのもここだけにする。ドライバを替えることになっても
// 変更がこの 1 ファイルで済むようにするためで、server.js から db を直接触る経路を作らない。
//
// - `node:sqlite` の扱いは Node の版で違う。Node 24 系に揃える（package.json の engines）。
// - DatabaseSync は同期 API なので、1 プロセスの中では書き込みが自然に 1 本へ並ぶ。JSON 1 ファイルの
//   ころは、同時の書き込みが固定名の一時ファイルを奪い合っていた（並行 50 件のテストで固定）。
// - 複数のプロセスが同じファイルを同時に開くことがある（デプロイで新旧のプロセスが重なるとき、
//   バックアップや運用の道具が動作中のサーバーと同じ DB を開くとき）。開く順番は openDatabase の
//   とおりで、どれも外せない: (1) 最初に busy_timeout を設定する。後に置くと、相手が書いている・
//   閉じている最中に開いたプロセスが待たずに「database is locked」で落ちる。(2) WAL への切り替えは
//   BUSY ならやり直す（switchToWal）。新しいファイルの切り替えだけは busy_timeout が効かない。
//   (3) マイグレーションは BEGIN IMMEDIATE の中で「適用済みか」を確かめてから流す。8 プロセスが
//   同時に開くテスト（tests/db.test.js の「several processes」）は、(1) か (2) を外すと毎回落ちる。
//   (3) の確認をトランザクションの外へ出した版は、同じ条件で 240 回中 1 回しか落ちない（表を二重に
//   作ろうとする）ので、このテストでは守り切れない。ここを触るときは理屈で確かめること。

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const BUSY_TIMEOUT_MS = 5000;

// スキーマの変更は、ここへ番号を 1 つ足して書く。適用済みの番号は schema_migrations に残り、
// 起動のたびに未適用のものだけを順に流す。**適用済みのマイグレーションを書き換えてはならない**
// （書き換えても既存の DB には流れないので、DB ごとに形が食い違う）。直すときは次の番号で直す。
const MIGRATIONS = [
  {
    version: 1,
    name: "initial",
    // 各表の seq は rowid の別名で、作った順を表す。一覧はこの順で返す（JSON の配列に push して
    // いたころと同じ順）。INTEGER PRIMARY KEY でない表の rowid は VACUUM で振り直されることが
    // あるので、順序には暗黙の rowid ではなく seq を使う。
    sql: `
      CREATE TABLE teachers (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE students (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        teacher_id TEXT NOT NULL REFERENCES teachers(id),
        name TEXT NOT NULL,
        -- 先生のノートの「連絡先（任意）」の値。WP-2 は API の入出力を変えないので、いまは持つ。
        -- 生徒のメールアドレスは持たない方針（計画書 3 章 5）なので、WP-3 で
        -- POST /api/v1/students が email を受け取らなくなるときに、次の番号のマイグレーションで落とす。
        email TEXT NOT NULL DEFAULT '',
        level TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX students_by_teacher ON students(teacher_id);

      CREATE TABLE assignments (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        teacher_id TEXT NOT NULL REFERENCES teachers(id),
        student_id TEXT NOT NULL REFERENCES students(id),
        title TEXT NOT NULL,
        mode TEXT NOT NULL,
        note_range TEXT NOT NULL,
        target_sessions INTEGER,
        due_date TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX assignments_by_teacher ON assignments(teacher_id);
      CREATE INDEX assignments_by_student ON assignments(student_id);

      CREATE TABLE training_results (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        student_id TEXT NOT NULL REFERENCES students(id),
        -- 宿題に紐づかない練習は NULL。API では "" として返す（JSON のころと同じ）。
        assignment_id TEXT REFERENCES assignments(id),
        mode TEXT NOT NULL,
        total_questions INTEGER,
        correct_count INTEGER,
        accuracy REAL NOT NULL,
        average_reaction_ms REAL,
        weak_notes TEXT NOT NULL,
        missed_notes TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX training_results_by_student ON training_results(student_id, created_at);

      CREATE TABLE client_errors (
        id INTEGER PRIMARY KEY,
        created_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );

      -- 署名を検証しない旧い webhook の受け口（計画書 2.2）が受けた本文。WP-7 で Stripe の
      -- 署名検証と stripe_events に置き換えるまでの置き場で、読む経路は無い。
      CREATE TABLE billing_webhook_events (
        id INTEGER PRIMARY KEY,
        received_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
    `
  }
];

const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

// fn は同期関数でなければならない。await を挟むと、COMMIT の後で残りが走る。
function runTransaction(db, fn) {
  if (db.isTransaction) {
    throw new Error("nested transactions are not supported");
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      throw new Error("transaction callback must be synchronous");
    }
    db.exec("COMMIT");
    return result;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    )
  `);
  // この版のサーバーが知らない新しいスキーマの DB を開いたら、書き込む前に止める。
  // 切り戻しで古いサーバーを新しい DB に向けたとき、知らない列や表を壊さないため。
  const newest = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
  if (newest && newest.version !== null && newest.version > LATEST_VERSION) {
    throw new Error(`database schema version ${newest.version} is newer than this server (${LATEST_VERSION})`);
  }
  const applied = [];
  for (const migration of MIGRATIONS) {
    runTransaction(db, () => {
      // 別のプロセスが同時に起動していても、BEGIN IMMEDIATE の中で確かめるので二重に流れない。
      const done = db.prepare("SELECT 1 FROM schema_migrations WHERE version = ?").get(migration.version);
      if (done) return;
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, new Date().toISOString());
      applied.push(migration.version);
    });
  }
  return applied;
}

// NaN は JSON にすると null になる。JSON のころは保存した瞬間に null へ化けていたので、同じにする。
function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function teacherAccount(row) {
  return {
    account_id: row.id,
    role: "teacher",
    name: row.name,
    email: row.email,
    created_at: row.created_at
  };
}

function studentAccount(row) {
  return {
    account_id: row.id,
    role: "student",
    name: row.name,
    email: row.email,
    teacher_id: row.teacher_id,
    created_at: row.created_at
  };
}

function studentRecord(row) {
  return {
    student_id: row.id,
    teacher_id: row.teacher_id,
    name: row.name,
    email: row.email,
    level: row.level,
    created_at: row.created_at
  };
}

function assignmentRecord(row) {
  return {
    assignment_id: row.id,
    teacher_id: row.teacher_id,
    student_id: row.student_id,
    title: row.title,
    mode: row.mode,
    note_range: row.note_range,
    target_sessions: row.target_sessions,
    due_date: row.due_date,
    status: row.status,
    created_at: row.created_at
  };
}

function trainingResultRecord(row) {
  return {
    training_result_id: row.id,
    student_id: row.student_id,
    assignment_id: row.assignment_id ?? "",
    mode: row.mode,
    total_questions: row.total_questions,
    correct_count: row.correct_count,
    accuracy: row.accuracy,
    average_reaction_ms: row.average_reaction_ms,
    weak_notes: JSON.parse(row.weak_notes),
    missed_notes: JSON.parse(row.missed_notes),
    created_at: row.created_at
  };
}

function createStore(db) {
  const sql = {
    teacherById: db.prepare("SELECT * FROM teachers WHERE id = ?"),
    studentById: db.prepare("SELECT * FROM students WHERE id = ?"),
    firstTeacher: db.prepare("SELECT * FROM teachers ORDER BY seq LIMIT 1"),
    firstStudent: db.prepare("SELECT * FROM students ORDER BY seq LIMIT 1"),
    countTeachers: db.prepare("SELECT COUNT(*) AS n FROM teachers"),
    insertTeacher: db.prepare(`
      INSERT INTO teachers (id, email, name, created_at)
      VALUES (:id, :email, :name, :created_at)
    `),
    studentsByTeacher: db.prepare("SELECT * FROM students WHERE teacher_id = ? ORDER BY seq"),
    teacherOwnsStudent: db.prepare("SELECT 1 FROM students WHERE teacher_id = ? AND id = ?"),
    insertStudent: db.prepare(`
      INSERT INTO students (id, teacher_id, name, email, level, created_at)
      VALUES (:id, :teacher_id, :name, :email, :level, :created_at)
    `),
    assignmentsByTeacher: db.prepare("SELECT * FROM assignments WHERE teacher_id = ? ORDER BY seq"),
    assignmentsByStudent: db.prepare("SELECT * FROM assignments WHERE student_id = ? ORDER BY seq"),
    assignmentById: db.prepare("SELECT * FROM assignments WHERE id = ?"),
    insertAssignment: db.prepare(`
      INSERT INTO assignments (id, teacher_id, student_id, title, mode, note_range, target_sessions, due_date, status, created_at)
      VALUES (:id, :teacher_id, :student_id, :title, :mode, :note_range, :target_sessions, :due_date, :status, :created_at)
    `),
    // 新しい順。同じ時刻のものは作った順のまま（JSON のころの安定ソートと同じ）。
    resultsForTeacherNewestFirst: db.prepare(`
      SELECT r.* FROM training_results r
      JOIN students s ON s.id = r.student_id
      WHERE s.teacher_id = ?
      ORDER BY r.created_at DESC, r.seq ASC
    `),
    resultsForTeacherStudentNewestFirst: db.prepare(`
      SELECT r.* FROM training_results r
      JOIN students s ON s.id = r.student_id
      WHERE s.teacher_id = ? AND r.student_id = ?
      ORDER BY r.created_at DESC, r.seq ASC
    `),
    resultsForStudentNewestFirst: db.prepare(`
      SELECT * FROM training_results WHERE student_id = ?
      ORDER BY created_at DESC, seq ASC
    `),
    // 進み具合の集計は作った順に読む。苦手な音の同数の並びが、最初に間違えた順になる。
    resultsForStudentInOrder: db.prepare("SELECT * FROM training_results WHERE student_id = ? ORDER BY seq"),
    insertTrainingResult: db.prepare(`
      INSERT INTO training_results (
        id, student_id, assignment_id, mode, total_questions, correct_count,
        accuracy, average_reaction_ms, weak_notes, missed_notes, created_at
      ) VALUES (
        :id, :student_id, :assignment_id, :mode, :total_questions, :correct_count,
        :accuracy, :average_reaction_ms, :weak_notes, :missed_notes, :created_at
      )
    `),
    insertClientError: db.prepare("INSERT INTO client_errors (created_at, payload) VALUES (?, ?)"),
    insertBillingWebhookEvent: db.prepare("INSERT INTO billing_webhook_events (received_at, body) VALUES (?, ?)")
  };

  const store = {
    transaction(fn) {
      return runTransaction(db, fn);
    },

    migrate() {
      return migrate(db);
    },

    schemaVersions() {
      return db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => row.version);
    },

    close() {
      if (db.isOpen) db.close();
    },

    // デモの先生と生徒。development で DB が空のときだけ作る（呼ぶかどうかは server.js が決める）。
    seedDemoIfEmpty() {
      return runTransaction(db, () => {
        if (sql.countTeachers.get().n > 0) return false;
        const now = new Date().toISOString();
        sql.insertTeacher.run({
          id: "teacher_demo",
          email: "teacher@example.com",
          name: "デモ先生",
          created_at: now
        });
        sql.insertStudent.run({
          id: "student_demo",
          teacher_id: "teacher_demo",
          name: "デモ生徒",
          email: "student@example.com",
          level: "初級",
          created_at: now
        });
        return true;
      });
    },

    findAccount(accountId) {
      if (!accountId) return null;
      const teacher = sql.teacherById.get(accountId);
      if (teacher) return teacherAccount(teacher);
      const student = sql.studentById.get(accountId);
      if (student) return studentAccount(student);
      return null;
    },

    firstAccountByRole(role) {
      if (role === "teacher") {
        const row = sql.firstTeacher.get();
        return row ? teacherAccount(row) : null;
      }
      if (role === "student") {
        const row = sql.firstStudent.get();
        return row ? studentAccount(row) : null;
      }
      return null;
    },

    listStudentsByTeacher(teacherId) {
      return sql.studentsByTeacher.all(teacherId).map(studentRecord);
    },

    teacherOwnsStudent(teacherId, studentId) {
      return Boolean(sql.teacherOwnsStudent.get(teacherId, studentId));
    },

    insertStudent(student) {
      sql.insertStudent.run({
        id: student.student_id,
        teacher_id: student.teacher_id,
        name: student.name,
        email: student.email,
        level: student.level,
        created_at: student.created_at
      });
    },

    listAssignmentsByTeacher(teacherId) {
      return sql.assignmentsByTeacher.all(teacherId).map(assignmentRecord);
    },

    listAssignmentsByStudent(studentId) {
      return sql.assignmentsByStudent.all(studentId).map(assignmentRecord);
    },

    findAssignment(assignmentId) {
      const row = sql.assignmentById.get(assignmentId);
      return row ? assignmentRecord(row) : null;
    },

    insertAssignment(assignment) {
      sql.insertAssignment.run({
        id: assignment.assignment_id,
        teacher_id: assignment.teacher_id,
        student_id: assignment.student_id,
        title: assignment.title,
        mode: assignment.mode,
        note_range: assignment.note_range,
        target_sessions: finiteOrNull(assignment.target_sessions),
        due_date: assignment.due_date,
        status: assignment.status,
        created_at: assignment.created_at
      });
    },

    listTrainingResultsForTeacherNewestFirst(teacherId, studentId = "") {
      const rows = studentId
        ? sql.resultsForTeacherStudentNewestFirst.all(teacherId, studentId)
        : sql.resultsForTeacherNewestFirst.all(teacherId);
      return rows.map(trainingResultRecord);
    },

    listTrainingResultsForStudentNewestFirst(studentId) {
      return sql.resultsForStudentNewestFirst.all(studentId).map(trainingResultRecord);
    },

    listTrainingResultsForStudentInOrder(studentId) {
      return sql.resultsForStudentInOrder.all(studentId).map(trainingResultRecord);
    },

    insertTrainingResult(result) {
      sql.insertTrainingResult.run({
        id: result.training_result_id,
        student_id: result.student_id,
        assignment_id: result.assignment_id || null,
        mode: result.mode,
        total_questions: finiteOrNull(result.total_questions),
        correct_count: finiteOrNull(result.correct_count),
        accuracy: result.accuracy,
        average_reaction_ms: finiteOrNull(result.average_reaction_ms),
        weak_notes: JSON.stringify(result.weak_notes),
        missed_notes: JSON.stringify(result.missed_notes),
        created_at: result.created_at
      });
    },

    insertClientError(createdAt, payload) {
      sql.insertClientError.run(createdAt, JSON.stringify(payload));
    },

    insertBillingWebhookEvent(receivedAt, body) {
      sql.insertBillingWebhookEvent.run(receivedAt, JSON.stringify(body) ?? "null");
    }
  };

  return store;
}

// SQLITE_BUSY（5）。BUSY_RECOVERY などの拡張コードも下位 8 ビットは 5。
function isBusy(err) {
  return Boolean(err) && typeof err.errcode === "number" && (err.errcode & 0xff) === 5;
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_CELL, 0, 0, ms);
}

// 新しいファイルを WAL へ切り替える 1 回目だけは、busy_timeout を設定してあっても待たずに
// SQLITE_BUSY が返ることがある。切り替えはヘッダーを読む（共有ロック）ところから始まり、書く
// （排他ロック）へ上げる。複数のプロセスが同時にこれをすると、互いに相手の共有ロックが外れるのを
// 待つ形になるので、SQLite は待たせずに BUSY を返して片方に手を引かせる（sqlite3_busy_handler の
// 説明にある、デッドロックを避けるための振る舞い）。文が終われば手を引いた側のロックは外れて
// いるので、少し待ってやり直せば、先に切り替えた側の WAL をそのまま使える。一度 WAL になった
// ファイルでは、この文は確認だけで済み、BUSY は busy_timeout の待ちで片付く。
// busy_timeout を前に置くだけでは、8 プロセスが空の DB を同時に開くと 80 回中 6〜18 回が
// ここで落ちた。やり直しを入れて 0 回。
function switchToWal(db) {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      return;
    } catch (err) {
      if (!isBusy(err) || Date.now() >= deadline) throw err;
      // 同時に手を引いた者どうしが同じ瞬間にやり直さないよう、少しばらつかせる。
      sleepSync(Math.min(2 ** attempt, 50) + Math.random() * 5);
    }
  }
}

function openDatabase(filePath) {
  if (filePath !== ":memory:") {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }
  const db = new DatabaseSync(filePath);
  try {
    // busy_timeout は、ロックを取りうる最初の文より前に置く。journal_mode = WAL の確認もファイルの
    // ロックを取るので、相手のプロセスが書いている・閉じている（WAL を本体へ戻している）最中だと、
    // 待ち時間が 0 のままでは待たずに「database is locked」で落ちる。journal_mode より後に置いて
    // いたころは、8 プロセスが既にある DB を少しずつずれて開くと 96 回中 9〜18 回落ちた
    // （tests/db.test.js の「several processes」。前に置くと 0 回）。
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    switchToWal(db);
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
    return createStore(db);
  } catch (err) {
    db.close();
    throw err;
  }
}

module.exports = {
  openDatabase,
  MIGRATIONS,
  LATEST_VERSION
};
