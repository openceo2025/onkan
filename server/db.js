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
const { generateJoinCode } = require("./auth");
const { studentLimit } = require("./plans");

const BUSY_TIMEOUT_MS = 5000;

// エラー報告（client_errors）を残す件数。超えたら古いものから消す（計画書 WP-5）。壊れたページが同じ例外を
// 出し続けても、回数制限（server.js）とこの上限で DB が埋まらない。1 件の大きさの上限は server.js が見る。
const CLIENT_ERRORS_KEEP = 5000;

// お問い合わせを、対応が終わってから残す日数（プライバシーポリシー 8 章の「1 年」）。過ぎたらサーバーが消す
// （server.js。起動したときと 1 日ごと）。変えるときは privacy.html も同じコミットで直す。
const CONTACT_KEEP_DAYS = 365;

// デモの先生と生徒の ID。デモログイン（development だけ）はこの 2 行の本人にしか入らない。
const DEMO_ACCOUNT_IDS = Object.freeze({ teacher: "teacher_demo", student: "student_demo" });

// 使われていない参加コードを選ぶ。50 ビットなので衝突はまず起きないが、起きたら選び直す。
// 一意の索引（students_by_join_code）があるので、ここをすり抜けても二重には入らない。
function unusedJoinCode(db) {
  const taken = db.prepare("SELECT 1 FROM students WHERE join_code = ?");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = generateJoinCode();
    if (!taken.get(code)) return code;
  }
  throw new Error("could not find an unused join code");
}

// スキーマの変更は、ここへ番号を 1 つ足して書く。適用済みの番号は schema_migrations に残り、
// 起動のたびに未適用のものだけを順に流す。**適用済みのマイグレーションを書き換えてはならない**
// （書き換えても既存の DB には流れないので、DB ごとに形が食い違う）。直すときは次の番号で直す。
//
// 1 つのマイグレーションは `sql`（SQL の文字列）と `up(db)`（同期関数）のどちらか、または両方を持つ。
// 両方あるときは sql → up の順に流す。どちらも同じ BEGIN IMMEDIATE の中で走るので、途中で失敗すると
// 全部が元に戻る。up は同期でなければならない（await を挟むと COMMIT の後で残りが走る）。
// 乱数（参加コード）のように SQL だけでは書けない変更のために up がある。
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
  },
  {
    version: 2,
    name: "auth",
    // WP-3a（計画書 D3・D4）。先生のパスワードとプラン、生徒の参加コードとアーカイブ、
    // セッションと設定用リンクの表。
    //
    // - 時刻は toISOString() の文字列（UTC、長さが一定）で持つので、文字列の大小がそのまま時刻の前後になる。
    // - students.email を落とす。生徒のメールアドレスは持たない方針（計画書 3 章 5）で、WP-2 が API の
    //   入出力を変えないために暫定で残していた。POST /api/v1/students は email を受け取らなくなった。
    // - students.join_code は ALTER TABLE ADD COLUMN では NOT NULL にできない（既存の行に値が無い）。
    //   表を作り直すと、assignments と training_results の外部キーが指している表を消すことになる。
    //   なので列は NULL を許し、既存の生徒には up でコードを付け、以後は insertStudent が必ず付ける。
    //   一意の索引で二重を防ぐ。
    // - sessions と setup_tokens はクッキー・トークンの値そのものではなく SHA-256 を持つ。
    sql: `
      ALTER TABLE teachers ADD COLUMN password_hash TEXT;
      ALTER TABLE teachers ADD COLUMN plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'beta', 'studio'));
      ALTER TABLE teachers ADD COLUMN last_login_at TEXT;
      ALTER TABLE teachers ADD COLUMN disabled_at TEXT;

      ALTER TABLE students ADD COLUMN join_code TEXT;
      ALTER TABLE students ADD COLUMN archived_at TEXT;
      ALTER TABLE students DROP COLUMN email;

      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        account_type TEXT NOT NULL CHECK (account_type IN ('teacher', 'student')),
        account_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX sessions_by_account ON sessions(account_type, account_id);
      CREATE INDEX sessions_by_expiry ON sessions(expires_at);

      CREATE TABLE setup_tokens (
        token_hash TEXT PRIMARY KEY,
        teacher_id TEXT NOT NULL REFERENCES teachers(id),
        purpose TEXT NOT NULL CHECK (purpose IN ('initial', 'reset')),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE INDEX setup_tokens_by_teacher ON setup_tokens(teacher_id);
    `,
    // WP-2 の DB にいる生徒（参加コードが無い）にコードを付けてから、一意の索引を張る。
    up(db) {
      const missing = db.prepare("SELECT id FROM students WHERE join_code IS NULL ORDER BY seq").all();
      const assign = db.prepare("UPDATE students SET join_code = ? WHERE id = ?");
      for (const { id } of missing) {
        assign.run(unusedJoinCode(db), id);
      }
      db.exec("CREATE UNIQUE INDEX students_by_join_code ON students(join_code)");
    }
  },
  {
    version: 3,
    name: "notebooks",
    // 手帳はサーバーが正本（計画書 D5、WP-4a）。練習結果に D5 の項目を足し、手帳の表を作る。
    // いまの画面が送る結果（D5 の項目が無い）は、足した列がどれも NULL のまま今までどおり入る。
    // client_result_id は同じ生徒の中で一意（別の生徒が同じ ID を送っても別の結果）。NULL どうしは
    // 一意の索引でぶつからないが、索引を client_result_id のある行だけに張って意図をはっきりさせる。
    // JSON の列（note_stats など）は検査済みの値を JSON.stringify したもの。outcome は、その結果で
    // スタンプが押されたかなど（同じ client_result_id の再送に、そのまま返す）。
    sql: `
      ALTER TABLE training_results ADD COLUMN client_result_id TEXT;
      ALTER TABLE training_results ADD COLUMN kind TEXT CHECK (kind IN ('step', 'assignment', 'song', 'weak'));
      ALTER TABLE training_results ADD COLUMN step_id TEXT;
      ALTER TABLE training_results ADD COLUMN song_id TEXT;
      ALTER TABLE training_results ADD COLUMN local_day TEXT;
      ALTER TABLE training_results ADD COLUMN note_stats TEXT;
      ALTER TABLE training_results ADD COLUMN sticker_id TEXT;
      ALTER TABLE training_results ADD COLUMN input_counts TEXT;
      ALTER TABLE training_results ADD COLUMN mic_stats TEXT;
      ALTER TABLE training_results ADD COLUMN screen TEXT;
      ALTER TABLE training_results ADD COLUMN duration_ms INTEGER;
      ALTER TABLE training_results ADD COLUMN outcome TEXT;
      CREATE UNIQUE INDEX training_results_by_client_id
        ON training_results(student_id, client_result_id) WHERE client_result_id IS NOT NULL;

      CREATE TABLE notebooks (
        student_id TEXT PRIMARY KEY REFERENCES students(id),
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `
  },
  {
    version: 4,
    name: "feedback",
    // 画面からの意見（WP-6、計画書 4 章の表）。いまは先生のノートからだけ送れる（POST /api/v1/feedback）。
    // account_type を持つのは、生徒から受けることにしたときに表を作り直さないため。外部キーは張らない
    // （先生と生徒の 2 つの表を指すので）。先生・生徒を消すときは scripts/admin.js の消す道具が一緒に消す。
    sql: `
      CREATE TABLE feedback (
        id INTEGER PRIMARY KEY,
        account_type TEXT NOT NULL CHECK (account_type IN ('teacher', 'student')),
        account_id TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX feedback_by_account ON feedback(account_type, account_id);
    `
  },
  {
    version: 5,
    name: "contact",
    // お問い合わせフォーム（contact.html、POST /api/v1/contact）。ログインしていない人から届くので、先生や生徒の行とは
    // 結び付けない。topic の値は ui/contact-rules.js の CONTACT_TOPICS。handled_at は運営者が対応を終えた時刻で、
    // そこから CONTACT_KEEP_DAYS 日で消す。AUTOINCREMENT は、消した番号を次の問い合わせに使い回さないため
    // （受付番号として送った人に見せ、運営者が番号で「対応済み」や「消す」を選ぶ）。
    sql: `
      CREATE TABLE contact_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic TEXT NOT NULL CHECK (topic IN ('usage', 'privacy', 'other')),
        reply_to TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        handled_at TEXT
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
      if (migration.sql) db.exec(migration.sql);
      if (migration.up) {
        const result = migration.up(db);
        if (result && typeof result.then === "function") {
          throw new Error(`migration ${migration.version} must be synchronous`);
        }
      }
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

// ログインしている本人に返す形（GET /api/v1/me など）。パスワードのハッシュは決して含めない。
function teacherAccount(row) {
  return {
    account_id: row.id,
    role: "teacher",
    name: row.name,
    email: row.email,
    plan: row.plan,
    student_limit: studentLimit(row.plan),
    created_at: row.created_at
  };
}

// 生徒には参加コードを返さない（先生のノートが出すもので、生徒の画面は使わない）。
function studentAccount(row) {
  return {
    account_id: row.id,
    role: "student",
    name: row.name,
    teacher_id: row.teacher_id,
    created_at: row.created_at
  };
}

// 先生に返す生徒の形。参加リンクを出し直せるよう、参加コードを含める。
// archived_at はアーカイブしていなければ null。
function studentRecord(row) {
  return {
    student_id: row.id,
    teacher_id: row.teacher_id,
    name: row.name,
    level: row.level,
    join_code: row.join_code,
    archived_at: row.archived_at ?? null,
    created_at: row.created_at
  };
}

// 運営者の道具（scripts/admin.js list-teachers）に返す形。パスワードのハッシュは含めない。
function teacherSummary(row) {
  return {
    teacher_id: row.id,
    email: row.email,
    name: row.name,
    plan: row.plan,
    student_limit: studentLimit(row.plan),
    active_students: row.active_students,
    archived_students: row.archived_students,
    password_set: row.password_set === 1,
    created_at: row.created_at,
    last_login_at: row.last_login_at ?? null,
    disabled_at: row.disabled_at ?? null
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

function parseJsonOrNull(text) {
  return text === null || text === undefined ? null : JSON.parse(text);
}

function jsonOrNull(value) {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

// D5 の項目（client_result_id から duration_ms まで）は、いまの画面が送る形の結果ではどれも null。
// outcome は返さない（POST の応答にだけ載せる）。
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
    client_result_id: row.client_result_id ?? null,
    kind: row.kind ?? null,
    step_id: row.step_id ?? null,
    song_id: row.song_id ?? null,
    local_day: row.local_day ?? null,
    note_stats: parseJsonOrNull(row.note_stats),
    sticker_id: row.sticker_id ?? null,
    input_counts: parseJsonOrNull(row.input_counts),
    mic_stats: parseJsonOrNull(row.mic_stats),
    screen: parseJsonOrNull(row.screen),
    duration_ms: row.duration_ms ?? null,
    created_at: row.created_at
  };
}

// health が「書けるか」を実際に確かめる間隔。成功は 60 秒、失敗は 5 秒覚える（直ったらすぐ 200 に戻るように）。
const WRITE_CHECK_OK_MS = 60 * 1000;
const WRITE_CHECK_RETRY_MS = 5 * 1000;

function createStore(db) {
  let writeCheck = null;
  const sql = {
    teacherById: db.prepare("SELECT * FROM teachers WHERE id = ?"),
    // email の列は COLLATE NOCASE なので、大文字小文字を区別せずに引ける。
    teacherByEmail: db.prepare("SELECT * FROM teachers WHERE email = ?"),
    activeTeacherById: db.prepare("SELECT * FROM teachers WHERE id = ? AND disabled_at IS NULL"),
    studentById: db.prepare("SELECT * FROM students WHERE id = ?"),
    activeStudentById: db.prepare("SELECT * FROM students WHERE id = ? AND archived_at IS NULL"),
    activeStudentByJoinCode: db.prepare("SELECT * FROM students WHERE join_code = ? AND archived_at IS NULL"),
    countTeachers: db.prepare("SELECT COUNT(*) AS n FROM teachers"),
    insertTeacher: db.prepare(`
      INSERT INTO teachers (id, email, name, plan, created_at)
      VALUES (:id, :email, :name, :plan, :created_at)
    `),
    listTeachers: db.prepare(`
      SELECT t.id, t.email, t.name, t.plan, t.created_at, t.last_login_at, t.disabled_at,
        (t.password_hash IS NOT NULL) AS password_set,
        (SELECT COUNT(*) FROM students s WHERE s.teacher_id = t.id AND s.archived_at IS NULL) AS active_students,
        (SELECT COUNT(*) FROM students s WHERE s.teacher_id = t.id AND s.archived_at IS NOT NULL) AS archived_students
      FROM teachers t
      ORDER BY t.seq
    `),
    setTeacherPassword: db.prepare("UPDATE teachers SET password_hash = ? WHERE id = ?"),
    replaceTeacherPassword: db.prepare("UPDATE teachers SET password_hash = ? WHERE id = ? AND password_hash = ?"),
    recordTeacherLogin: db.prepare("UPDATE teachers SET last_login_at = ? WHERE id = ?"),
    setTeacherPlan: db.prepare("UPDATE teachers SET plan = ? WHERE id = ?"),
    disableTeacher: db.prepare("UPDATE teachers SET disabled_at = ? WHERE id = ? AND disabled_at IS NULL"),
    studentsByTeacher: db.prepare("SELECT * FROM students WHERE teacher_id = ? ORDER BY seq"),
    countActiveStudents: db.prepare("SELECT COUNT(*) AS n FROM students WHERE teacher_id = ? AND archived_at IS NULL"),
    teacherOwnsStudent: db.prepare("SELECT 1 FROM students WHERE teacher_id = ? AND id = ?"),
    insertStudent: db.prepare(`
      INSERT INTO students (id, teacher_id, name, level, join_code, created_at)
      VALUES (:id, :teacher_id, :name, :level, :join_code, :created_at)
    `),
    updateStudent: db.prepare("UPDATE students SET name = :name, level = :level, archived_at = :archived_at WHERE id = :id"),
    setJoinCode: db.prepare("UPDATE students SET join_code = ? WHERE id = ?"),
    insertSession: db.prepare(`
      INSERT INTO sessions (token_hash, account_type, account_id, created_at, last_seen_at, expires_at)
      VALUES (:token_hash, :account_type, :account_id, :created_at, :last_seen_at, :expires_at)
    `),
    liveSession: db.prepare("SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?"),
    touchSession: db.prepare("UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE token_hash = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    deleteSessionsFor: db.prepare("DELETE FROM sessions WHERE account_type = ? AND account_id = ?"),
    deleteExpiredSessions: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
    // 1 人あたりのセッションを、最近使った keep 件だけ残す（WP-6）。同じ時刻なら後に作った方を残す。
    // いま作ったセッション（:fresh）は必ず残す。サーバーの時計が戻ると、ほかのセッションの last_seen_at が
    // いまより後になり、時刻の順だけで選ぶと、ログインした直後にそのセッションを消して入れなくなる。
    trimSessionsFor: db.prepare(`
      DELETE FROM sessions WHERE account_type = :type AND account_id = :id AND rowid NOT IN (
        SELECT rowid FROM sessions WHERE account_type = :type AND account_id = :id
        ORDER BY (token_hash = :fresh) DESC, last_seen_at DESC, created_at DESC, rowid DESC LIMIT :keep
      )
    `),
    countSessions: db.prepare("SELECT account_type, COUNT(*) AS n FROM sessions GROUP BY account_type"),
    revokeSetupTokens: db.prepare("DELETE FROM setup_tokens WHERE teacher_id = ? AND used_at IS NULL"),
    insertSetupToken: db.prepare(`
      INSERT INTO setup_tokens (token_hash, teacher_id, purpose, created_at, expires_at)
      VALUES (:token_hash, :teacher_id, :purpose, :created_at, :expires_at)
    `),
    usableSetupToken: db.prepare(`
      SELECT st.teacher_id, st.purpose FROM setup_tokens st
      JOIN teachers t ON t.id = st.teacher_id
      WHERE st.token_hash = ? AND st.used_at IS NULL AND st.expires_at > ? AND t.disabled_at IS NULL
    `),
    // 使ったことを記録できたのが 1 行のときだけ使えたことにする。同時に 2 回使われても、
    // used_at IS NULL の条件を満たすのは先に来た 1 回だけ。
    consumeSetupToken: db.prepare("UPDATE setup_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?"),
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
        accuracy, average_reaction_ms, weak_notes, missed_notes, created_at,
        client_result_id, kind, step_id, song_id, local_day, note_stats, sticker_id,
        input_counts, mic_stats, screen, duration_ms, outcome
      ) VALUES (
        :id, :student_id, :assignment_id, :mode, :total_questions, :correct_count,
        :accuracy, :average_reaction_ms, :weak_notes, :missed_notes, :created_at,
        :client_result_id, :kind, :step_id, :song_id, :local_day, :note_stats, :sticker_id,
        :input_counts, :mic_stats, :screen, :duration_ms, :outcome
      )
    `),
    resultById: db.prepare("SELECT * FROM training_results WHERE id = ?"),
    resultByClientId: db.prepare("SELECT * FROM training_results WHERE student_id = ? AND client_result_id = ?"),
    notebookByStudent: db.prepare("SELECT data, updated_at FROM notebooks WHERE student_id = ?"),
    saveNotebook: db.prepare(`
      INSERT INTO notebooks (student_id, data, updated_at) VALUES (:student_id, :data, :updated_at)
      ON CONFLICT(student_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `),
    insertClientError: db.prepare("INSERT INTO client_errors (created_at, payload) VALUES (?, ?)"),
    // 新しい方から CLIENT_ERRORS_KEEP 件を残して、それより古いものを消す。
    trimClientErrors: db.prepare(`
      DELETE FROM client_errors WHERE id <= (
        SELECT id FROM client_errors ORDER BY id DESC LIMIT 1 OFFSET ?
      )
    `),
    countClientErrors: db.prepare("SELECT COUNT(*) AS n FROM client_errors"),
    // ファイルの中身を実際に読む（`SELECT 1` はファイルに触れないので、読めなくなった DB でも通る）。
    ping: db.prepare("SELECT MAX(version) AS version FROM schema_migrations"),
    insertBillingWebhookEvent: db.prepare("INSERT INTO billing_webhook_events (received_at, body) VALUES (?, ?)")
  };

  // 複数の文をまとめる必要のある store の関数は、これで包む。呼び出し側が store.transaction の
  // 中で呼んだときはその中で走り（入れ子にしない）、外で呼んだときは自分でトランザクションを張る。
  function atomically(fn) {
    return db.isTransaction ? fn() : runTransaction(db, fn);
  }

  function uniqueJoinCode() {
    return unusedJoinCode(db);
  }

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
    // デモの先生はパスワードを持たないので、デモログインでしか入れない。プランは既定の free。
    seedDemoIfEmpty() {
      return runTransaction(db, () => {
        if (sql.countTeachers.get().n > 0) return false;
        const now = new Date().toISOString();
        sql.insertTeacher.run({
          id: DEMO_ACCOUNT_IDS.teacher,
          email: "teacher@example.com",
          name: "デモ先生",
          plan: "free",
          created_at: now
        });
        sql.insertStudent.run({
          id: DEMO_ACCOUNT_IDS.student,
          teacher_id: DEMO_ACCOUNT_IDS.teacher,
          name: "デモ生徒",
          level: "初級",
          join_code: uniqueJoinCode(),
          created_at: now
        });
        return true;
      });
    },

    // セッションが指す本人。無効にした先生とアーカイブした生徒は、セッションが残っていても入れない
    // （セッションは無効化・アーカイブの時点で消すが、ここでも確かめる）。
    accountFor(accountType, accountId) {
      if (!accountId) return null;
      if (accountType === "teacher") {
        const row = sql.activeTeacherById.get(accountId);
        return row ? teacherAccount(row) : null;
      }
      if (accountType === "student") {
        const row = sql.activeStudentById.get(accountId);
        return row ? studentAccount(row) : null;
      }
      return null;
    },

    // デモログインで入る本人。デモの先生と生徒（DEMO_ACCOUNT_IDS）の行だけで、無ければ null。
    // 以前は「最初に作った、無効でない先生（アーカイブしていない生徒）」を返していたので、デモの行が無い
    // DB（サーバーを起動する前に admin.js で先生を作った、デモの先生を無効にした）では本物の先生として
    // パスワード無しで入れた（WP-3a の確認の F1）。
    demoAccount(role) {
      if (role === "teacher") {
        const row = sql.activeTeacherById.get(DEMO_ACCOUNT_IDS.teacher);
        return row ? teacherAccount(row) : null;
      }
      if (role === "student") {
        const row = sql.activeStudentById.get(DEMO_ACCOUNT_IDS.student);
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

    // ---- 先生 ----

    // 照合に使う行そのもの（password_hash を含む）。HTTP の応答へそのまま出してはならない。
    findTeacherByEmail(email) {
      return sql.teacherByEmail.get(String(email)) ?? null;
    },

    findTeacherById(teacherId) {
      return sql.teacherById.get(String(teacherId)) ?? null;
    },

    insertTeacher(teacher) {
      sql.insertTeacher.run({
        id: teacher.teacher_id,
        email: teacher.email,
        name: teacher.name,
        plan: teacher.plan,
        created_at: teacher.created_at
      });
    },

    listTeachers() {
      return sql.listTeachers.all().map(teacherSummary);
    },

    setTeacherPassword(teacherId, passwordHash) {
      sql.setTeacherPassword.run(passwordHash, teacherId);
    },

    // 照合した時点のハッシュのままなら掛け直す（照合の間に再設定されていたら何もしない）。
    replaceTeacherPassword(teacherId, previousHash, passwordHash) {
      return sql.replaceTeacherPassword.run(passwordHash, teacherId, previousHash).changes === 1;
    },

    recordTeacherLogin(teacherId, at) {
      sql.recordTeacherLogin.run(at, teacherId);
    },

    setTeacherPlan(teacherId, plan) {
      return sql.setTeacherPlan.run(plan, teacherId).changes === 1;
    },

    // 先生を無効にする。その先生のセッションと、まだ使っていない設定用リンクを消す。
    // 生徒のセッションは消さない（生徒の練習は止めない。計画書 D3）。
    disableTeacher(teacherId, at) {
      return atomically(() => {
        const changed = sql.disableTeacher.run(at, teacherId).changes === 1;
        sql.deleteSessionsFor.run("teacher", teacherId);
        sql.revokeSetupTokens.run(teacherId);
        return changed;
      });
    },

    // ---- 生徒 ----

    findStudent(studentId) {
      const row = sql.studentById.get(String(studentId));
      return row ? studentRecord(row) : null;
    },

    countActiveStudents(teacherId) {
      return sql.countActiveStudents.get(teacherId).n;
    },

    // 参加コードはここで必ず付ける（呼び出し側が渡した値は使わない）。保存した形を返す。
    insertStudent(student) {
      sql.insertStudent.run({
        id: student.student_id,
        teacher_id: student.teacher_id,
        name: student.name,
        level: student.level,
        join_code: uniqueJoinCode(),
        created_at: student.created_at
      });
      return studentRecord(sql.studentById.get(student.student_id));
    },

    // 参加コードで入る生徒。アーカイブした生徒は見つからない（コードが無いのと同じに扱う）。
    findActiveStudentByJoinCode(joinCode) {
      const row = sql.activeStudentByJoinCode.get(String(joinCode));
      return row ? studentAccount(row) : null;
    },

    updateStudent(studentId, { name, level, archived_at: archivedAt }) {
      sql.updateStudent.run({ id: studentId, name, level, archived_at: archivedAt });
      return studentRecord(sql.studentById.get(studentId));
    },

    // 参加コードを作り直す。古いコードで入っていたセッションも消す（計画書 D3）。
    regenerateJoinCode(studentId) {
      return atomically(() => {
        sql.setJoinCode.run(uniqueJoinCode(), studentId);
        sql.deleteSessionsFor.run("student", studentId);
        return studentRecord(sql.studentById.get(studentId));
      });
    },

    // ---- セッション（値そのものではなく SHA-256 を持つ）----

    createSession({ tokenHash, accountType, accountId, now, expiresAt }) {
      sql.insertSession.run({
        token_hash: tokenHash,
        account_type: accountType,
        account_id: accountId,
        created_at: now,
        last_seen_at: now,
        expires_at: expiresAt
      });
    },

    findLiveSession(tokenHash, now) {
      return sql.liveSession.get(tokenHash, now) ?? null;
    },

    touchSession(tokenHash, now, expiresAt) {
      sql.touchSession.run(now, expiresAt, tokenHash);
    },

    deleteSession(tokenHash) {
      sql.deleteSession.run(tokenHash);
    },

    deleteSessionsFor(accountType, accountId) {
      return sql.deleteSessionsFor.run(accountType, accountId).changes;
    },

    /** その人のセッションを、最近使った keep 件だけ残す（freshTokenHash のセッションは必ず残す）。消した数を返す。 */
    trimSessionsFor(accountType, accountId, keep, freshTokenHash = "") {
      return sql.trimSessionsFor.run({ type: accountType, id: accountId, keep, fresh: freshTokenHash }).changes;
    },

    /** 種類ごとのセッションの行の数（運営者の道具が見る）。 */
    countSessions() {
      const out = { teacher: 0, student: 0 };
      for (const row of sql.countSessions.all()) out[row.account_type] = Number(row.n);
      return out;
    },

    deleteExpiredSessions(now) {
      return sql.deleteExpiredSessions.run(now).changes;
    },

    // ---- 設定用リンク（値そのものではなく SHA-256 を持つ）----

    // 新しいリンクを出すと、その先生のまだ使っていないリンクは使えなくなる（最後に渡したものだけが有効）。
    createSetupToken({ tokenHash, teacherId, purpose, now, expiresAt }) {
      atomically(() => {
        sql.revokeSetupTokens.run(teacherId);
        sql.insertSetupToken.run({
          token_hash: tokenHash,
          teacher_id: teacherId,
          purpose,
          created_at: now,
          expires_at: expiresAt
        });
      });
    },

    findUsableSetupToken(tokenHash, now) {
      return sql.usableSetupToken.get(tokenHash, now) ?? null;
    },

    consumeSetupToken(tokenHash, now) {
      return sql.consumeSetupToken.run(now, tokenHash, now).changes === 1;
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

    insertTrainingResult(result, outcome = null) {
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
        created_at: result.created_at,
        client_result_id: result.client_result_id ?? null,
        kind: result.kind ?? null,
        step_id: result.step_id ?? null,
        song_id: result.song_id ?? null,
        local_day: result.local_day ?? null,
        note_stats: jsonOrNull(result.note_stats),
        sticker_id: result.sticker_id ?? null,
        input_counts: jsonOrNull(result.input_counts),
        mic_stats: jsonOrNull(result.mic_stats),
        screen: jsonOrNull(result.screen),
        duration_ms: finiteOrNull(result.duration_ms),
        outcome: jsonOrNull(outcome)
      });
    },

    /**
     * その生徒が既に送った client_result_id の結果（再送への答え）。無ければ null。server.js は本文を検査する
     * より前にこれで答える（ID の一覧が変わった後の再送も 200 で返すため）。recordTrainingResult も、
     * トランザクションの中でもう一度これと同じことを確かめる。
     */
    findSavedResult(studentId, clientResultId) {
      const existing = sql.resultByClientId.get(String(studentId), String(clientResultId));
      if (!existing) return null;
      const saved = sql.notebookByStudent.get(existing.student_id);
      return {
        duplicate: true,
        result: trainingResultRecord(existing),
        outcome: parseJsonOrNull(existing.outcome),
        notebook: saved ? JSON.parse(saved.data) : null
      };
    },

    /**
     * 練習結果を 1 件保存する（計画書 D5）。`update` があれば、同じトランザクションの中で
     * その生徒の手帳を読み、`update(いまの手帳 | null)` が返す `{ notebook, outcome }` で書き換える。
     * `update` は同期関数でなければならない。
     *
     * client_result_id が同じ生徒の結果に既にあれば、何も書かずに、保存済みの結果・そのときの
     * outcome・いまの手帳を `duplicate: true` で返す（二重に数えない）。確かめるのは BEGIN IMMEDIATE
     * の中なので、同じ結果が同時に届いても（別のプロセスからでも）保存されるのは 1 件だけ。
     * 調べるのは同じ生徒の中だけで、別の生徒の結果や手帳を返すことはない。
     *
     * 返す result は保存した行を読み直したもの（GET /api/v1/training-results と同じ形）。
     */
    recordTrainingResult(result, update = null) {
      return atomically(() => {
        if (result.client_result_id) {
          const duplicate = store.findSavedResult(result.student_id, result.client_result_id);
          if (duplicate) return duplicate;
        }
        let notebook = null;
        let outcome = null;
        if (update) {
          const saved = sql.notebookByStudent.get(result.student_id);
          const next = update(saved ? JSON.parse(saved.data) : null);
          if (!next || typeof next.then === "function") {
            throw new Error("notebook update must return { notebook, outcome } synchronously");
          }
          ({ notebook, outcome } = next);
          sql.saveNotebook.run({ student_id: result.student_id, data: JSON.stringify(notebook), updated_at: result.created_at });
        }
        store.insertTrainingResult(result, outcome);
        return {
          duplicate: false,
          result: trainingResultRecord(sql.resultById.get(result.training_result_id)),
          outcome,
          notebook
        };
      });
    },

    /** 生徒の手帳（notebooks.data）と最後に書き換えた時刻。まだ無ければ null。 */
    notebookFor(studentId) {
      const saved = sql.notebookByStudent.get(studentId);
      return saved ? { data: JSON.parse(saved.data), updated_at: saved.updated_at } : null;
    },

    insertClientError(createdAt, payload, { keep = CLIENT_ERRORS_KEEP } = {}) {
      atomically(() => {
        sql.insertClientError.run(createdAt, JSON.stringify(payload));
        sql.trimClientErrors.run(keep);
      });
    },

    countClientErrors() {
      return sql.countClientErrors.get().n;
    },

    /**
     * DB を読めて、書けるか（GET /api/v1/health）。駄目なら例外を投げる。
     * 読めるだけでは、ディスクが一杯のときに気づけない（練習の結果は全部 500 なのに health は 200 になる）。
     * 書くのは user_version を同じ値に書き直すことだけで、データは変わらない。
     */
    ping(now = Date.now()) {
      if (!(Number(sql.ping.get().version) >= 1)) return false;
      const age = writeCheck ? now - writeCheck.at : Infinity;
      if (age < 0 || age >= (writeCheck && writeCheck.error ? WRITE_CHECK_RETRY_MS : WRITE_CHECK_OK_MS)) {
        let error = null;
        try {
          runTransaction(db, () => {
            const { user_version: version } = db.prepare("PRAGMA user_version").get();
            db.exec(`PRAGMA user_version = ${Number(version)}`);
          });
        } catch (err) {
          // ほかのプロセスが書いている最中なら、書けない DB ではない。
          if (!isBusy(err)) error = err;
        }
        writeCheck = { at: now, error };
      }
      if (writeCheck.error) throw writeCheck.error;
      return true;
    },

    insertBillingWebhookEvent(receivedAt, body) {
      sql.insertBillingWebhookEvent.run(receivedAt, JSON.stringify(body) ?? "null");
    },

    /**
     * 先生ごとの利用状況（WP-6。scripts/admin.js usage）。since（ISO の時刻）より後に受け取った練習を「最近」と数える。
     * 日付は受け取った時刻（created_at）で数える。βの合否の数字は scripts/beta_report.js が練習した日の規則で出す。
     */
    teacherUsage(since) {
      const feedback = hasTable("feedback");
      return db.prepare(`
        SELECT t.email, t.name, t.plan, t.last_login_at, t.disabled_at,
          (SELECT COUNT(*) FROM students s WHERE s.teacher_id = t.id AND s.archived_at IS NULL) AS active_students,
          (SELECT COUNT(DISTINCT r.student_id) FROM training_results r JOIN students s ON s.id = r.student_id
            WHERE s.teacher_id = t.id AND r.created_at >= :since) AS recent_students,
          (SELECT COUNT(*) FROM training_results r JOIN students s ON s.id = r.student_id
            WHERE s.teacher_id = t.id AND r.created_at >= :since) AS recent_results,
          (SELECT COUNT(*) FROM training_results r JOIN students s ON s.id = r.student_id WHERE s.teacher_id = t.id) AS total_results,
          (SELECT MAX(r.created_at) FROM training_results r JOIN students s ON s.id = r.student_id WHERE s.teacher_id = t.id) AS last_result_at,
          (SELECT COUNT(*) FROM assignments a WHERE a.teacher_id = t.id) AS assignments,
          (SELECT COUNT(*) FROM sessions x WHERE x.account_type = 'teacher' AND x.account_id = t.id) AS teacher_sessions,
          (SELECT COUNT(*) FROM sessions x JOIN students s ON x.account_type = 'student' AND x.account_id = s.id
            WHERE s.teacher_id = t.id) AS student_sessions,
          ${feedback ? "(SELECT COUNT(*) FROM feedback f WHERE f.account_type = 'teacher' AND f.account_id = t.id)" : "0"} AS feedback
        FROM teachers t ORDER BY t.seq
      `).all({ since: String(since) }).map((row) => ({ ...row }));
    },

    /**
     * βの数字（scripts/beta_report.js）の材料。先生・生徒・練習の結果のうち、数字に要る列だけを返す。
     * 生徒の呼び名は返さない（報告に出さないので、読まない）。JSON の列は文字列のまま返す。
     */
    betaReportRows() {
      return {
        teachers: db.prepare("SELECT id, email, name, plan, created_at, disabled_at FROM teachers ORDER BY seq").all().map((row) => ({ ...row })),
        students: db.prepare("SELECT id, teacher_id, created_at, archived_at FROM students ORDER BY seq").all().map((row) => ({ ...row })),
        results: db.prepare(`
          SELECT student_id, local_day, created_at, kind, mode, input_counts, mic_stats, screen
          FROM training_results ORDER BY seq
        `).all().map((row) => ({ ...row }))
      };
    },

    // ---- 意見（WP-6）----

    insertFeedback({ accountType, accountId, body, createdAt }) {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO feedback (account_type, account_id, body, created_at) VALUES (?, ?, ?, ?)
      `).run(accountType, accountId, body, createdAt);
      return { id: Number(lastInsertRowid), created_at: createdAt };
    },

    /** 新しい順。since（ISO の時刻）より後のものだけ、limit 件まで。送った先生のメールアドレスと名前を付ける。 */
    listFeedback({ since = "", limit = 100 } = {}) {
      return db.prepare(`
        SELECT f.id, f.account_type, f.account_id, f.body, f.created_at,
          t.email AS teacher_email, t.name AS teacher_name
        FROM feedback f
        LEFT JOIN teachers t ON f.account_type = 'teacher' AND t.id = f.account_id
        WHERE f.created_at >= ?
        ORDER BY f.created_at DESC, f.id DESC
        LIMIT ?
      `).all(String(since), Number(limit)).map((row) => ({ ...row }));
    },

    // ---- お問い合わせ（contact.html）----

    insertContact({ topic, replyTo, body, createdAt }) {
      const { lastInsertRowid } = db.prepare(`
        INSERT INTO contact_messages (topic, reply_to, body, created_at) VALUES (?, ?, ?, ?)
      `).run(topic, replyTo, body, createdAt);
      return { id: Number(lastInsertRowid), created_at: createdAt };
    },

    findContact(id) {
      const row = db.prepare("SELECT * FROM contact_messages WHERE id = ?").get(id);
      return row ? { ...row } : null;
    },

    /** 新しい順。status は open（未対応）/ done（対応済み）/ all。since（ISO の時刻）より後のものだけ、limit 件まで。 */
    listContacts({ status = "all", since = "", limit = 100 } = {}) {
      return db.prepare(`
        SELECT * FROM contact_messages
        WHERE created_at >= :since
          AND (:status = 'all' OR (:status = 'open' AND handled_at IS NULL) OR (:status = 'done' AND handled_at IS NOT NULL))
        ORDER BY created_at DESC, id DESC
        LIMIT :limit
      `).all({ since: String(since), status: String(status), limit: Number(limit) }).map((row) => ({ ...row }));
    },

    countOpenContacts() {
      return db.prepare("SELECT COUNT(*) AS n FROM contact_messages WHERE handled_at IS NULL").get().n;
    },

    /** この返信先で届いているお問い合わせの数（先生を消すときの案内に使う）。 */
    countContactsFrom(replyTo) {
      return db.prepare("SELECT COUNT(*) AS n FROM contact_messages WHERE reply_to = ? COLLATE NOCASE").get(String(replyTo)).n;
    },

    /** 対応済みにする（handledAt を渡す）・未対応に戻す（null）。変わったら true。もう対応済みなら時刻を変えない。 */
    setContactHandled(id, handledAt) {
      const { changes } = db.prepare(`
        UPDATE contact_messages SET handled_at = :at WHERE id = :id AND (handled_at IS NULL) = (:at IS NOT NULL)
      `).run({ id, at: handledAt });
      return changes === 1;
    },

    deleteContact(id) {
      return db.prepare("DELETE FROM contact_messages WHERE id = ?").run(id).changes === 1;
    },

    /** 対応が終わってから keepDays 日たったものを消し、消した数を返す。未対応のものは、古くても消さない。 */
    purgeHandledContacts(now, { keepDays = CONTACT_KEEP_DAYS } = {}) {
      const before = new Date(now.getTime() - keepDays * 24 * 60 * 60 * 1000).toISOString();
      return db.prepare("DELETE FROM contact_messages WHERE handled_at IS NOT NULL AND handled_at < ?").run(before).changes;
    },

    // -----------------------------------------------------------------------
    // 記録を消す（WP-6。プライバシーポリシー 8 章「ご連絡いただければ消す」）。scripts/admin.js の
    // delete-student / delete-teacher だけが使う。footprint は何も変えずに「消えるもの」を数え、
    // delete は同じ範囲を 1 つのトランザクションで消して、消した数と、消した後に残った数（0 のはず）を返す。
    // 外部キーがあるので、指す側（練習の結果・手帳・宿題）から先に消す。
    // -----------------------------------------------------------------------

    studentFootprint(studentId) {
      return atomically(() => footprintOfStudents([studentId]));
    },

    deleteStudent(studentId) {
      return atomically(() => {
        const before = footprintOfStudents([studentId]);
        if (before.students.length === 0) return null;
        const deleted = eraseStudents([studentId]);
        return { before, deleted, remaining: footprintOfStudents([studentId]) };
      });
    },

    teacherFootprint(teacherId) {
      return atomically(() => footprintOfTeacher(teacherId));
    },

    deleteTeacher(teacherId) {
      return atomically(() => {
        const before = footprintOfTeacher(teacherId);
        if (!before.teacher) return null;
        const studentIds = before.students.map((s) => s.id);
        const deleted = eraseStudents(studentIds);
        deleted.unlinked_results += db.prepare(`
          UPDATE training_results SET assignment_id = NULL
          WHERE assignment_id IN (SELECT id FROM assignments WHERE teacher_id = ?)
        `).run(teacherId).changes;
        deleted.teacher_assignments = db.prepare("DELETE FROM assignments WHERE teacher_id = ?").run(teacherId).changes;
        deleted.setup_tokens = db.prepare("DELETE FROM setup_tokens WHERE teacher_id = ?").run(teacherId).changes;
        deleted.teacher_sessions = db.prepare("DELETE FROM sessions WHERE account_type = 'teacher' AND account_id = ?").run(teacherId).changes;
        deleted.teacher_feedback = deleteFeedbackOf("teacher", [teacherId]);
        deleted.teachers = db.prepare("DELETE FROM teachers WHERE id = ?").run(teacherId).changes;
        return { before, deleted, remaining: footprintOfTeacher(teacherId, studentIds) };
      });
    }
  };

  // 表があるときだけ数える・消す（feedback はマイグレーション 4 番。古い DB を開いた道具でも動くように）。
  function hasTable(name) {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  }

  function placeholders(ids) {
    return ids.map(() => "?").join(", ");
  }

  function countWhere(table, where, params) {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params).n;
  }

  function countFeedbackOf(accountType, ids) {
    if (ids.length === 0 || !hasTable("feedback")) return 0;
    return countWhere("feedback", `account_type = ? AND account_id IN (${placeholders(ids)})`, [accountType, ...ids]);
  }

  function deleteFeedbackOf(accountType, ids) {
    if (ids.length === 0 || !hasTable("feedback")) return 0;
    return db.prepare(`DELETE FROM feedback WHERE account_type = ? AND account_id IN (${placeholders(ids)})`)
      .run(accountType, ...ids).changes;
  }

  // 生徒（複数可）について、消すと消えるもの。名前と練習の回数は、消す前に運営者が「この人で合っているか」を
  // 確かめるために返す。other_students_results は、別の生徒の練習の結果がこの生徒の宿題を指している数で、
  // 結果そのものは消さずに宿題との結び付きだけを外す（ふつうは 0。宿題の持ち主の確認があるので）。
  function footprintOfStudents(ids) {
    const students = ids.length === 0
      ? []
      : db.prepare(`
          SELECT s.id, s.name, s.teacher_id, s.created_at, s.archived_at,
            (SELECT COUNT(*) FROM training_results r WHERE r.student_id = s.id) AS results,
            (SELECT MAX(r.created_at) FROM training_results r WHERE r.student_id = s.id) AS last_result_at
          FROM students s WHERE s.id IN (${placeholders(ids)}) ORDER BY s.seq
        `).all(...ids).map((row) => ({ ...row, results: Number(row.results) }));
    const found = students.map((s) => s.id);
    const inList = `IN (${placeholders(found)})`;
    const none = found.length === 0;
    return {
      students,
      training_results: none ? 0 : countWhere("training_results", `student_id ${inList}`, found),
      notebooks: none ? 0 : countWhere("notebooks", `student_id ${inList}`, found),
      assignments: none ? 0 : countWhere("assignments", `student_id ${inList}`, found),
      student_sessions: none ? 0 : countWhere("sessions", `account_type = 'student' AND account_id ${inList}`, found),
      student_feedback: countFeedbackOf("student", found),
      other_students_results: none
        ? 0
        : countWhere(
          "training_results",
          `student_id NOT ${inList} AND assignment_id IN (SELECT id FROM assignments WHERE student_id ${inList})`,
          [...found, ...found]
        )
    };
  }

  function eraseStudents(ids) {
    const deleted = { training_results: 0, notebooks: 0, assignments: 0, student_sessions: 0, student_feedback: 0, students: 0, unlinked_results: 0 };
    if (ids.length === 0) return deleted;
    const inList = `IN (${placeholders(ids)})`;
    deleted.unlinked_results = db.prepare(`
      UPDATE training_results SET assignment_id = NULL
      WHERE student_id NOT ${inList} AND assignment_id IN (SELECT id FROM assignments WHERE student_id ${inList})
    `).run(...ids, ...ids).changes;
    deleted.training_results = db.prepare(`DELETE FROM training_results WHERE student_id ${inList}`).run(...ids).changes;
    deleted.notebooks = db.prepare(`DELETE FROM notebooks WHERE student_id ${inList}`).run(...ids).changes;
    deleted.assignments = db.prepare(`DELETE FROM assignments WHERE student_id ${inList}`).run(...ids).changes;
    deleted.student_sessions = db.prepare(`DELETE FROM sessions WHERE account_type = 'student' AND account_id ${inList}`).run(...ids).changes;
    deleted.student_feedback = deleteFeedbackOf("student", ids);
    deleted.students = db.prepare(`DELETE FROM students WHERE id ${inList}`).run(...ids).changes;
    return deleted;
  }

  // 先生について、消すと消えるもの。studentIds を渡すと、その生徒（消す前にいた生徒）が残っていないかも数える。
  function footprintOfTeacher(teacherId, studentIds = null) {
    const teacher = db.prepare(`
      SELECT id, email, name, plan, created_at, last_login_at, disabled_at FROM teachers WHERE id = ?
    `).get(teacherId) || null;
    const ids = studentIds || db.prepare("SELECT id FROM students WHERE teacher_id = ? ORDER BY seq").all(teacherId).map((r) => r.id);
    return {
      teacher,
      ...footprintOfStudents(ids),
      // 生徒が今は別の先生のところにいても、この先生が出した宿題は消える（宿題は teacher_id でも先生を指す）。
      teacher_assignments: countWhere("assignments", "teacher_id = ?", [teacherId]),
      setup_tokens: countWhere("setup_tokens", "teacher_id = ?", [teacherId]),
      teacher_sessions: countWhere("sessions", "account_type = 'teacher' AND account_id = ?", [teacherId]),
      teacher_feedback: countFeedbackOf("teacher", [teacherId])
    };
  }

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

// ---------------------------------------------------------------------------
// バックアップ（計画書 WP-5）。scripts/backup.js が呼ぶ。`node:sqlite` を読むのはこのファイルだけなので、
// 写しを取るのも確かめるのもここで行う。
// ---------------------------------------------------------------------------

// 動いているサーバーと同じ DB から、整合の取れた写しを 1 つのファイルに書く。VACUUM INTO は読み取りの
// トランザクションの中で走るので、書き込みの最中でも、ある一瞬の DB がそのまま写る（WAL の中身も含む）。
// ファイルを cp で写すと、本体と -wal の食い違った組を写すことがあり、写しが壊れる。
// マイグレーションは流さない（バックアップの道具が DB の形を変えてはならない）。写し先が既にあれば断る。
function backupDatabase(sourcePath, destPath) {
  if (!fs.existsSync(sourcePath)) throw new Error(`database not found: ${sourcePath}`);
  if (fs.existsSync(destPath)) throw new Error(`backup file already exists: ${destPath}`);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.prepare("VACUUM INTO ?").run(destPath);
  } finally {
    db.close();
  }
  return inspectDatabase(destPath);
}

// DB のファイルが無いのに、復元（scripts/backup.js restore）の途中のファイルが隣にあれば、例外にする。入れ替えの最中に
// 落ちた形で、そのまま openDatabase を呼ぶと、空の DB を作って動き出す。
function assertNotMidRestore(filePath) {
  if (fs.existsSync(filePath)) return;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) return;
  const base = path.basename(filePath);
  const left = fs.readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.before-restore-`) || name === `${base}.restoring`)
    .filter((name) => !/-(wal|shm|journal)$/.test(name))
    .sort();
  if (left.length === 0) return;
  // 前の DB があればその新しいもの、無ければ書きかけの方を言う。
  const previous = left.filter((name) => !name.endsWith(".restoring")).pop() || left[0];
  throw new Error(
    `database ${filePath} is missing, but ${path.join(dir, previous)} is next to it: a restore was interrupted. ` +
    "Not starting with an empty database. Move that file (and its -wal and -shm, if any) back to the database path, " +
    "or run scripts/backup.js restore again (docs/DEPLOY.md, chapter 6)"
  );
}

// DB のファイルを読むだけで確かめる（バックアップの直後と、戻す前）。壊れていないか、どの版のスキーマか、
// 主な表に何行あるか。書き込みもマイグレーションもしない。
function inspectDatabase(filePath) {
  if (!fs.existsSync(filePath)) throw new Error(`database not found: ${filePath}`);
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => Object.values(row)[0]);
    const hasMigrations = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    const versions = hasMigrations
      ? db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((row) => row.version)
      : [];
    const counts = {};
    for (const table of ["teachers", "students", "assignments", "training_results", "notebooks", "sessions"]) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      counts[table] = exists ? db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n : null;
    }
    const schemaVersion = versions.length > 0 ? versions[versions.length - 1] : 0;
    return {
      ok: integrity.length === 1 && integrity[0] === "ok",
      integrity,
      // Onkan の DB か。0 バイトのファイルも別のアプリの SQLite も integrity_check は ok になるので、
      // それだけを見ると、空の DB や他人の DB を「正しい写し」として戻してしまう。
      onkan: schemaVersion >= 1 && counts.teachers !== null && counts.students !== null,
      schemaVersion,
      // この版のサーバーが開ける DB か（知らない番号のマイグレーションがあれば開かない）。
      compatible: schemaVersion <= LATEST_VERSION,
      latestKnownVersion: LATEST_VERSION,
      counts
    };
  } finally {
    db.close();
  }
}

// 復元の前に、いまの DB をほかの接続（動いているサーバー、取りかけのバックアップ）が開いていないかを確かめる。
// WAL をやめる切り替え（journal_mode = DELETE）は、ほかの接続が 1 つでもあると BUSY になる。Linux では開かれた
// ままのファイルも移せてしまい、サーバーが脇へ移した古いファイルへ書き続けるので、ここで断る。
// 戻り値: "idle"（だれも開いていない。-wal の中身は本体へ戻っている）、"busy"、"unreadable"（壊れていて確かめられない）。
function databaseUse(filePath) {
  // SQLite の頭書きの無いファイルは開かない。開くと、SQLite が隣の -wal を「関係の無い古いもの」として消し、
  // 壊れた DB から記録を拾い直す手がかりが無くなる。
  const header = Buffer.alloc(16);
  const fd = fs.openSync(filePath, "r");
  try {
    fs.readSync(fd, header, 0, 16, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header.toString("latin1") !== "SQLite format 3\0") return "unreadable";
  let db;
  try {
    db = new DatabaseSync(filePath);
    db.exec("PRAGMA busy_timeout = 500");
    db.exec("PRAGMA journal_mode = DELETE");
    return "idle";
  } catch (err) {
    if (isBusy(err)) return "busy";
    // SQLITE_CORRUPT（11）と SQLITE_NOTADB（26）だけを「壊れている」とする。権限などの失敗は、動いている
    // サーバーを見落としているかもしれないので、そのまま投げて止める。
    if (typeof err.errcode === "number" && [11, 26].includes(err.errcode & 0xff)) return "unreadable";
    throw err;
  } finally {
    if (db) db.close();
  }
}

module.exports = {
  openDatabase,
  assertNotMidRestore,
  backupDatabase,
  databaseUse,
  inspectDatabase,
  CLIENT_ERRORS_KEEP,
  CONTACT_KEEP_DAYS,
  DEMO_ACCOUNT_IDS,
  MIGRATIONS,
  LATEST_VERSION
};
