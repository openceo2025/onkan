#!/usr/bin/env node
// 運営者の道具（計画書 D3・D4）。βは招待制なので、先生はここで作る。
//
//   node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan free|beta|studio]
//   node scripts/admin.js setup-link --email <メールアドレス>       パスワードを忘れた先生に、設定用リンクを出し直す
//   node scripts/admin.js list-teachers
//   node scripts/admin.js set-plan --email <メールアドレス> --plan free|beta|studio
//   node scripts/admin.js disable-teacher --email <メールアドレス>
//   node scripts/admin.js list-students --email <先生のメールアドレス>
//   node scripts/admin.js delete-student --email <先生のメールアドレス> --student <生徒の ID> [--confirm <確認コード>]
//   node scripts/admin.js delete-teacher --email <メールアドレス> [--confirm <確認コード>]
//   node scripts/admin.js feedback [--since YYYY-MM-DD] [--limit <件数>]   先生のノートから届いた意見（新しい順）
//   node scripts/admin.js contact [--status open|done|all] [--since YYYY-MM-DD] [--limit <件数>]   お問い合わせフォームに届いたもの（既定は未対応）
//   node scripts/admin.js contact-done --id <受付番号>            対応済みにする（1 年たつとサーバーが消す）
//   node scripts/admin.js contact-reopen --id <受付番号>          未対応に戻す
//   node scripts/admin.js contact-delete --id <受付番号> [--confirm <確認コード>]
//   node scripts/admin.js usage [--days <日数>]                   先生ごとの利用状況（既定は最近 7 日）
//
// 消す道具（WP-6。プライバシーポリシー 8 章）は 2 段で使う。--confirm を付けずに流すと、何が消えるか（呼び名・件数）
// を見せるだけで何も変えず、最後に確認コードを出す。そのコードを --confirm に付けて同じコマンドを流すと消す。
// 確認コードは対象の ID と作成時刻から決まるので、別の人のコードでは消えない（取り違えたら合わない）。
// 生徒は先生のメールアドレスと一緒に指定し、その先生の生徒でなければ断る。
//
// サーバーと同じ ONKAN_ENV・ONKAN_DB_PATH・ONKAN_PUBLIC_ORIGIN を読む（server/settings.js）。サーバーが
// 動いている最中に同じ DB を開いてよい（WAL と busy_timeout。AGENTS.md 10 章）。設定用リンクの URL は
// --origin、ONKAN_PUBLIC_ORIGIN、development なら http://localhost:<PORT> の順に決める。
//
// パスワードは扱わない。引数にも出力にも出さない（先生が設定用リンクで自分で決める）。画面に出す秘密は
// 設定用リンクだけで、これは先生へ渡すためのもの。DB にはリンクのトークンの SHA-256 しか残らない。

const { createHash, randomUUID } = require("node:crypto");
const { assertNotMidRestore, openDatabase, CONTACT_KEEP_DAYS } = require("../server/db");
const { loadSettings, parsePublicOrigin } = require("../server/settings");
const auth = require("../server/auth");
const { PLANS, isPlan, studentLimit } = require("../server/plans");

const USAGE = `使い方:
  node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan ${PLANS.join("|")}] [--origin https://<公開URL>]
  node scripts/admin.js setup-link --email <メールアドレス> [--origin https://<公開URL>]
  node scripts/admin.js list-teachers
  node scripts/admin.js set-plan --email <メールアドレス> --plan ${PLANS.join("|")}
  node scripts/admin.js disable-teacher --email <メールアドレス>
  node scripts/admin.js list-students --email <先生のメールアドレス>
  node scripts/admin.js delete-student --email <先生のメールアドレス> --student <生徒の ID> [--confirm <確認コード>]
  node scripts/admin.js delete-teacher --email <メールアドレス> [--confirm <確認コード>]
  node scripts/admin.js feedback [--since YYYY-MM-DD] [--limit <件数>]
  node scripts/admin.js contact [--status open|done|all] [--since YYYY-MM-DD] [--limit <件数>]
  node scripts/admin.js contact-done --id <受付番号>
  node scripts/admin.js contact-reopen --id <受付番号>
  node scripts/admin.js contact-delete --id <受付番号> [--confirm <確認コード>]
  node scripts/admin.js usage [--days <日数>]

消す道具は、まず --confirm を付けずに流して対象と確認コードを確かめ、そのコードを付けて流し直すと消します。
--origin は設定用リンクの URL（既定は ONKAN_PUBLIC_ORIGIN）。ONKAN_ENV はサーバーと同じ値を必ず渡す。`;

// コマンドごとに受け付けるオプション。ほかは終了コード 2 で断る。黙って受け付けると、例えば
// `--password <値>` を付けても先生が作られ、値がシェルの履歴にだけ残る（このコマンドはパスワードを扱わない）。
const OPTIONS = {
  "create-teacher": ["email", "name", "plan", "origin"],
  "setup-link": ["email", "origin"],
  "list-teachers": [],
  "set-plan": ["email", "plan"],
  "disable-teacher": ["email"],
  "list-students": ["email"],
  "delete-student": ["email", "student", "confirm"],
  "delete-teacher": ["email", "confirm"],
  feedback: ["since", "limit"],
  contact: ["status", "since", "limit"],
  "contact-done": ["id"],
  "contact-reopen": ["id"],
  "contact-delete": ["id", "confirm"],
  usage: ["days"]
};

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new UsageError(`${i + 2} 番目の引数がオプション（--名前 値）の形ではありません`);
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(2, eq) : arg.slice(2);
    // 値はエラーに出さない（オプションの名前を間違えた秘密が、そのまま画面に出ないように）。
    if (Object.hasOwn(OPTIONS, command) && !OPTIONS[command].includes(name)) {
      const allowed = OPTIONS[command].map((item) => `--${item}`).join(" ") || "なし";
      throw new UsageError(`${command} では --${name} を受け付けません（使えるオプション: ${allowed}）`);
    }
    if (Object.hasOwn(options, name)) throw new UsageError(`--${name} が 2 回あります`);
    if (eq > 0) {
      options[name] = arg.slice(eq + 1);
    } else {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} の値がありません`);
      options[name] = value;
      i += 1;
    }
  }
  return { command, options };
}

function requireOption(options, name) {
  const value = typeof options[name] === "string" ? options[name].trim() : "";
  if (!value) throw new UsageError(`--${name} を指定してください`);
  return value;
}

function requireEmail(options) {
  const email = requireOption(options, "email");
  if (email.length > auth.EMAIL_MAX_LENGTH || /\s/.test(email) || !/^[^@]+@[^@]+$/.test(email)) {
    throw new UsageError(`メールアドレスの形ではありません: ${email}`);
  }
  return email;
}

function requirePlan(value) {
  if (!isPlan(value)) throw new UsageError(`プランは ${PLANS.join(" / ")} のどれかです: ${value}`);
  return value;
}

function linkOrigin(settings, options) {
  if (options.origin) return parsePublicOrigin(options.origin);
  if (settings.publicOrigin) return settings.publicOrigin;
  if (settings.env === "development") return `http://localhost:${settings.port}`;
  throw new UsageError(`ONKAN_ENV=${settings.env} では ONKAN_PUBLIC_ORIGIN を設定するか --origin を渡してください`);
}

function formatJst(isoString) {
  if (!isoString) return "-";
  return new Date(isoString).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", hour12: false });
}

function findTeacherOrFail(store, email) {
  const teacher = store.findTeacherByEmail(email);
  if (!teacher) throw new Error(`このメールアドレスの先生はいません: ${email}`);
  return teacher;
}

// 設定用リンクを作る。その先生のまだ使っていないリンクは使えなくなる。
function issueSetupLink(store, teacher, origin) {
  const token = auth.newSecretToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + auth.SETUP_TOKEN_TTL_MS);
  store.createSetupToken({
    tokenHash: auth.hashToken(token),
    teacherId: teacher.id,
    purpose: teacher.password_hash ? "reset" : "initial",
    now: now.toISOString(),
    expiresAt: expiresAt.toISOString()
  });
  return { link: `${origin}/#setup=${token}`, expiresAt: expiresAt.toISOString() };
}

function printSetupLink({ link, expiresAt }) {
  console.log(`設定用リンク（1 回だけ使えます。${formatJst(expiresAt)}〔日本時間〕まで）:`);
  console.log(link);
  console.log("このリンクを先生に渡してください。先生がこのリンクを開いてパスワードを決めます。");
  console.log("前に出したリンクがまだ使われていなければ、そのリンクは使えなくなりました。");
}

// 消す道具の確認コード。対象の種類・ID・作成時刻から決まる 8 文字（4-4）。秘密ではなく、「確かめた対象と
// 消す対象が同じ」ことの印。同じ対象なら何度流しても同じコードになり、別の人なら必ず違う。
function confirmCode(kind, id, createdAt) {
  const hex = createHash("sha256").update(`onkan-delete:${kind}:${id}:${createdAt}`).digest("hex").slice(0, 8).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4)}`;
}

function sameCode(given, expected) {
  return String(given).trim().toUpperCase().replace(/[^0-9A-F]/g, "") === expected.replace(/-/g, "");
}

function describeStudent(s) {
  const state = s.archived_at ? `名簿から外した（${formatJst(s.archived_at)}）` : "名簿にいる";
  return `${s.name}（ID ${s.id}、作成 ${formatJst(s.created_at)}、${state}、練習 ${s.results} 回、最後の練習 ${formatJst(s.last_result_at)}）`;
}

function printStudentFootprint(f) {
  console.log(`  練習の結果: ${f.training_results} 件`);
  console.log(`  手帳: ${f.notebooks} 冊`);
  console.log(`  宿題: ${f.assignments} 件`);
  console.log(`  ログイン中の端末（セッション）: ${f.student_sessions} 件`);
  console.log(`  生徒からのご意見: ${f.student_feedback} 件`);
  if (f.other_students_results > 0) {
    console.log(`  （別の生徒の練習の結果 ${f.other_students_results} 件は消さず、この宿題との結び付きだけを外します）`);
  }
}

function printDeletionNotes() {
  console.log("消すと元に戻せません。バックアップの写し（毎日 1 回、14 日ぶん）と運営者の手元の写しには、しばらく残ります（プライバシーポリシー 8 章のとおり、およそ 1 か月以内に消えます）。");
  console.log("生徒の端末にまだ送れていない練習の結果が残っていても、もうサーバーには入りません（入れる先がありません）。");
}

function requireNoRemains(remaining, keys) {
  const left = keys.filter((key) => (Array.isArray(remaining[key]) ? remaining[key].length : remaining[key]) > 0);
  if (left.length > 0) throw new Error(`消した後に残っているものがあります: ${left.join(", ")}`);
}

function parseSince(value) {
  if (value === undefined) return "";
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00.000Z`))) {
    throw new UsageError(`--since は YYYY-MM-DD の形です: ${text}`);
  }
  // 日本時間のその日の 0 時から。
  return new Date(Date.parse(`${text}T00:00:00.000+09:00`)).toISOString();
}

function parseLimit(value) {
  if (value === undefined) return 50;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 10000) throw new UsageError(`--limit は 1〜10000 の整数です: ${value}`);
  return n;
}

function parseStatus(value) {
  if (value === undefined) return "open";
  const status = String(value).trim();
  if (!["open", "done", "all"].includes(status)) throw new UsageError("--status は open / done / all のどれかです");
  return status;
}

// お問い合わせの用件（ui/contact-rules.js の CONTACT_TOPICS の id）。運営者の画面では短く出す。
const TOPIC_NAMES = { usage: "使い方・不具合", privacy: "記録の開示・訂正・削除", other: "その他" };

function findContactOrFail(store, options) {
  const text = requireOption(options, "id");
  if (!/^[1-9]\d{0,14}$/.test(text)) throw new UsageError("--id は受付番号（1 以上の整数）です");
  const contact = store.findContact(Number(text));
  if (!contact) throw new Error(`この受付番号のお問い合わせはありません: ${text}`);
  return contact;
}

// 本文はログインしていない誰でも書けるので、行の頭に印を付ける（本文に「--- #12 …」と書かれても、別の
// お問い合わせに見えないように）。制御文字は受け取ったときに除いてある（ui/contact-rules.js の cleanBody）。
function printContact(item) {
  const state = item.handled_at ? `対応済み（${formatJst(item.handled_at)}）` : "未対応";
  console.log(`--- #${item.id}  ${formatJst(item.created_at)}〔日本時間〕  ${TOPIC_NAMES[item.topic] || item.topic}  ${state}`);
  console.log(`返信先: ${item.reply_to}`);
  for (const line of item.body.split("\n")) console.log(`  | ${line}`);
}

const STUDENT_KEYS = ["students", "training_results", "notebooks", "assignments", "student_sessions", "student_feedback"];

const COMMANDS = {
  "create-teacher"(store, settings, options) {
    const email = requireEmail(options);
    const name = requireOption(options, "name");
    const plan = requirePlan(options.plan ? options.plan.trim() : "free");
    const origin = linkOrigin(settings, options);
    const issued = store.transaction(() => {
      if (store.findTeacherByEmail(email)) throw new Error(`このメールアドレスの先生はもういます: ${email}`);
      const teacherId = `tch_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      store.insertTeacher({ teacher_id: teacherId, email, name, plan, created_at: new Date().toISOString() });
      return issueSetupLink(store, store.findTeacherById(teacherId), origin);
    });
    console.log("先生を作りました");
    console.log(`  メールアドレス: ${email}`);
    console.log(`  名前: ${name}`);
    console.log(`  プラン: ${plan}（生徒 ${studentLimit(plan)} 人まで）`);
    printSetupLink(issued);
  },

  "setup-link"(store, settings, options) {
    const email = requireEmail(options);
    const origin = linkOrigin(settings, options);
    const issued = store.transaction(() => {
      const teacher = findTeacherOrFail(store, email);
      if (teacher.disabled_at) throw new Error(`無効にした先生です: ${email}`);
      return issueSetupLink(store, teacher, origin);
    });
    console.log(`${email} の設定用リンクを出しました。パスワードが決まるまで、いまのパスワードでも入れます。`);
    printSetupLink(issued);
  },

  "list-teachers"(store) {
    const teachers = store.listTeachers();
    if (teachers.length === 0) {
      console.log("先生はまだいません。");
      return;
    }
    console.log(["メールアドレス", "名前", "プラン", "生徒（上限）", "アーカイブ", "パスワード", "作成", "最終ログイン", "状態"].join("\t"));
    for (const t of teachers) {
      console.log([
        t.email,
        t.name,
        t.plan,
        `${t.active_students}/${t.student_limit}`,
        t.archived_students,
        t.password_set ? "設定済み" : "未設定",
        formatJst(t.created_at),
        formatJst(t.last_login_at),
        t.disabled_at ? `無効（${formatJst(t.disabled_at)}）` : "有効"
      ].join("\t"));
    }
  },

  "set-plan"(store, settings, options) {
    const email = requireEmail(options);
    const plan = requirePlan(requireOption(options, "plan"));
    const before = store.transaction(() => {
      const teacher = findTeacherOrFail(store, email);
      store.setTeacherPlan(teacher.id, plan);
      return teacher.plan;
    });
    console.log(`${email} のプラン: ${before} → ${plan}（生徒 ${studentLimit(plan)} 人まで）`);
    if (studentLimit(plan) < studentLimit(before)) {
      console.log("上限を超えている生徒がいても、その生徒の練習は止まりません。新しい生徒の追加だけを断ります。");
    }
  },

  "disable-teacher"(store, settings, options) {
    const email = requireEmail(options);
    const changed = store.transaction(() => {
      const teacher = findTeacherOrFail(store, email);
      return store.disableTeacher(teacher.id, new Date().toISOString());
    });
    if (!changed) {
      console.log(`${email} はもう無効です。`);
      return;
    }
    console.log(`${email} を無効にしました。この先生はもう入れません（入っていた端末も切れます）。`);
    console.log("生徒の練習は止まりません。");
  },

  // 消す生徒の ID を探すための一覧。呼び名は運営者の画面にだけ出す（beta_report.js には出さない）。
  "list-students"(store, settings, options) {
    const email = requireEmail(options);
    const teacher = findTeacherOrFail(store, email);
    const { students } = store.teacherFootprint(teacher.id);
    if (students.length === 0) {
      console.log(`${email} の生徒はいません。`);
      return;
    }
    console.log(["ID", "呼び名", "状態", "作成", "練習", "最後の練習"].join("\t"));
    for (const s of students) {
      console.log([
        s.id,
        s.name,
        s.archived_at ? "名簿から外した" : "名簿にいる",
        formatJst(s.created_at),
        s.results,
        formatJst(s.last_result_at)
      ].join("\t"));
    }
  },

  "delete-student"(store, settings, options) {
    const email = requireEmail(options);
    const studentId = requireOption(options, "student");
    const teacher = findTeacherOrFail(store, email);
    const footprint = store.studentFootprint(studentId);
    const student = footprint.students[0];
    if (!student) throw new Error(`この ID の生徒はいません: ${studentId}`);
    if (student.teacher_id !== teacher.id) {
      throw new Error(`この生徒は ${email} の生徒ではありません（ID ${studentId}）。先生と生徒の組み合わせを確かめてください。`);
    }
    const code = confirmCode("student", student.id, student.created_at);

    if (options.confirm === undefined) {
      console.log("消す対象（まだ何も消していません）:");
      console.log(`  先生: ${teacher.email}（${teacher.name}）`);
      console.log(`  生徒: ${describeStudent(student)}`);
      printStudentFootprint(footprint);
      printDeletionNotes();
      console.log(`この生徒で合っていれば、同じコマンドに --confirm ${code} を付けて流してください。`);
      return;
    }
    if (!sameCode(options.confirm, code)) {
      throw new Error("確認コードが合いません。何も消していません。--confirm を付けずに流して、対象と確認コードを確かめてください。");
    }
    const result = store.transaction(() => {
      // 確かめてから消すまでの間に、別の先生へ移った・消された、を断る。
      const current = store.studentFootprint(studentId).students[0];
      if (!current || current.teacher_id !== teacher.id) throw new Error("確かめた後に生徒が変わりました。何も消していません。");
      return store.deleteStudent(studentId);
    });
    requireNoRemains(result.remaining, STUDENT_KEYS);
    const d = result.deleted;
    console.log(`生徒「${student.name}」（ID ${student.id}）の記録を消しました。`);
    console.log(`  練習の結果 ${d.training_results} 件、手帳 ${d.notebooks} 冊、宿題 ${d.assignments} 件、セッション ${d.student_sessions} 件、ご意見 ${d.student_feedback} 件`);
    if (d.unlinked_results > 0) console.log(`  別の生徒の練習の結果 ${d.unlinked_results} 件から、宿題との結び付きを外しました。`);
    console.log("消した後に DB を確かめ、この生徒の記録が 1 件も残っていないことを確かめました。");
  },

  "delete-teacher"(store, settings, options) {
    const email = requireEmail(options);
    const found = findTeacherOrFail(store, email);
    const footprint = store.teacherFootprint(found.id);
    const teacher = footprint.teacher;
    const code = confirmCode("teacher", teacher.id, teacher.created_at);

    if (options.confirm === undefined) {
      console.log("消す対象（まだ何も消していません）:");
      console.log(`  先生: ${teacher.email}（${teacher.name}、ID ${teacher.id}、作成 ${formatJst(teacher.created_at)}、最終ログイン ${formatJst(teacher.last_login_at)}）`);
      console.log(`  生徒: ${footprint.students.length} 人（名簿から外した生徒も含め、全員の記録が消えます）`);
      for (const s of footprint.students) console.log(`    - ${describeStudent(s)}`);
      printStudentFootprint(footprint);
      console.log(`  先生が出した宿題（上と重なるものを含む）: ${footprint.teacher_assignments} 件`);
      console.log(`  設定用リンク: ${footprint.setup_tokens} 件`);
      console.log(`  先生のログイン中の端末（セッション）: ${footprint.teacher_sessions} 件`);
      console.log(`  先生からのご意見: ${footprint.teacher_feedback} 件`);
      printDeletionNotes();
      const contacts = store.countContactsFrom(teacher.email);
      if (contacts > 0) {
        console.log(`このメールアドレスを返信先にしたお問い合わせが ${contacts} 件あります。ここでは消えません。消すときは contact --status all で受付番号を確かめ、contact-delete を使ってください。`);
      }
      console.log("先生を止めるだけなら、消さずに disable-teacher を使ってください（生徒の練習は続きます）。");
      console.log(`この先生で合っていれば、同じコマンドに --confirm ${code} を付けて流してください。`);
      return;
    }
    if (!sameCode(options.confirm, code)) {
      throw new Error("確認コードが合いません。何も消していません。--confirm を付けずに流して、対象と確認コードを確かめてください。");
    }
    const result = store.deleteTeacher(teacher.id);
    if (!result) throw new Error("確かめた後に先生が消えていました。");
    requireNoRemains(result.remaining, [...STUDENT_KEYS, "teacher_assignments", "setup_tokens", "teacher_sessions", "teacher_feedback"]);
    if (result.remaining.teacher) throw new Error("先生の行が残っています。");
    const d = result.deleted;
    console.log(`先生 ${teacher.email}（${teacher.name}）と、その生徒 ${d.students} 人の記録を消しました。`);
    console.log(`  練習の結果 ${d.training_results} 件、手帳 ${d.notebooks} 冊、宿題 ${d.assignments + d.teacher_assignments} 件、セッション ${d.student_sessions + d.teacher_sessions} 件、設定用リンク ${d.setup_tokens} 件、ご意見 ${d.student_feedback + d.teacher_feedback} 件`);
    if (d.unlinked_results > 0) console.log(`  別の生徒の練習の結果 ${d.unlinked_results} 件から、宿題との結び付きを外しました。`);
    console.log("消した後に DB を確かめ、この先生と生徒の記録が 1 件も残っていないことを確かめました。");
  },

  // 先生ごとの利用状況（WP-6）。セッションの行の数もここで見る（1 人 10 件が上限。server.js の MAX_SESSIONS_PER_ACCOUNT）。
  usage(store, settings, options) {
    const days = options.days === undefined ? 7 : Number(options.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new UsageError(`--days は 1〜3650 の整数です: ${options.days}`);
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const rows = store.teacherUsage(since);
    if (rows.length === 0) {
      console.log("先生はまだいません。");
      return;
    }
    console.log(`最近 ${days} 日（${formatJst(since)}〔日本時間〕から）の練習は、サーバーが受け取った時刻で数えています。`);
    console.log(["メールアドレス", "名前", "プラン", "生徒", `最近${days}日に練習した生徒`, `最近${days}日の練習`, "練習の合計", "最後の練習", "宿題", "最終ログイン", "セッション（先生/生徒）", "ご意見", "状態"].join("\t"));
    for (const t of rows) {
      console.log([
        t.email, t.name, t.plan, t.active_students, t.recent_students, t.recent_results, t.total_results,
        formatJst(t.last_result_at), t.assignments, formatJst(t.last_login_at),
        `${t.teacher_sessions}/${t.student_sessions}`, t.feedback,
        t.disabled_at ? "無効" : "有効"
      ].join("\t"));
    }
    const sessions = store.countSessions();
    console.log(`セッションの行: 先生 ${sessions.teacher}、生徒 ${sessions.student}（期限切れの行は、だれかがログインするたびに消えます）`);
    console.log(`未対応のお問い合わせ: ${store.countOpenContacts()} 件（contact で読めます）`);
  },

  // 先生のノートの「ご意見・不具合」から届いたもの（WP-6）。新しい順。
  feedback(store, settings, options) {
    const since = parseSince(options.since);
    const limit = parseLimit(options.limit);
    const items = store.listFeedback({ since, limit });
    if (items.length === 0) {
      console.log(since ? `${options.since} からのご意見はありません。` : "ご意見はまだありません。");
      return;
    }
    for (const item of items) {
      const who = item.teacher_email ? `${item.teacher_email}（${item.teacher_name}）` : `${item.account_type} ${item.account_id}`;
      console.log(`--- #${item.id}  ${formatJst(item.created_at)}〔日本時間〕  ${who}`);
      console.log(item.body);
    }
    console.log(`--- ${items.length} 件（新しい順${items.length === limit ? `。--limit ${limit} で切りました` : ""}）`);
  },

  // お問い合わせフォーム（contact.html）に届いたもの。届いても知らせは来ないので、運営者がここを見に来る。
  contact(store, settings, options) {
    const status = parseStatus(options.status);
    const since = parseSince(options.since);
    const limit = parseLimit(options.limit);
    const items = store.listContacts({ status, since, limit });
    const kind = { open: "未対応のお問い合わせ", done: "対応済みのお問い合わせ", all: "お問い合わせ" }[status];
    if (items.length === 0) {
      console.log(`${since ? `${options.since} からの` : ""}${kind}はありません。`);
      return;
    }
    for (const item of items) printContact(item);
    console.log(`--- ${kind} ${items.length} 件（新しい順${items.length === limit ? `。--limit ${limit} で切りました` : ""}）`);
  },

  "contact-done"(store, settings, options) {
    const contact = findContactOrFail(store, options);
    if (!store.setContactHandled(contact.id, new Date().toISOString())) {
      console.log(`#${contact.id} はもう対応済みです（${formatJst(contact.handled_at)}）。`);
      return;
    }
    console.log(`#${contact.id} を対応済みにしました。${CONTACT_KEEP_DAYS} 日たつとサーバーが消します。間違えたら contact-reopen で戻せます。`);
  },

  "contact-reopen"(store, settings, options) {
    const contact = findContactOrFail(store, options);
    console.log(store.setContactHandled(contact.id, null)
      ? `#${contact.id} を未対応に戻しました。`
      : `#${contact.id} は未対応のままです。`);
  },

  "contact-delete"(store, settings, options) {
    const contact = findContactOrFail(store, options);
    const code = confirmCode("contact", contact.id, contact.created_at);
    if (options.confirm === undefined) {
      console.log("消す対象（まだ何も消していません）:");
      printContact(contact);
      console.log("消すと元に戻せません。バックアップの写しには、およそ 1 か月残ります（プライバシーポリシー 8 章）。");
      console.log(`このお問い合わせで合っていれば、同じコマンドに --confirm ${code} を付けて流してください。`);
      return;
    }
    if (!sameCode(options.confirm, code)) {
      throw new Error("確認コードが合いません。何も消していません。--confirm を付けずに流して、対象と確認コードを確かめてください。");
    }
    if (!store.deleteContact(contact.id) || store.findContact(contact.id)) throw new Error("消せませんでした。");
    console.log(`お問い合わせ #${contact.id} を消しました。`);
  }
};

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error(USAGE);
    return 2;
  }
  const run = COMMANDS[parsed.command];
  if (!run) {
    if (parsed.command) console.error(`知らないコマンドです: ${parsed.command}`);
    console.error(USAGE);
    return 2;
  }
  let settings;
  try {
    // admin.js は config/development.env を読まない（npm run dev と違う）。呼び方を案内する。
    settings = loadSettings(process.env, {
      unsetHint: "this script reads no env file; run it as " +
        "`node --env-file=config/development.env scripts/admin.js ...` on a development machine, " +
        "or set ONKAN_ENV in the shell to the same value as the server"
    });
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (settings.env !== "development") assertNotMidRestore(settings.dbPath);
  const store = openDatabase(settings.dbPath);
  try {
    run(store, settings, parsed.options);
    return 0;
  } catch (err) {
    console.error(err.message);
    if (err instanceof UsageError) {
      console.error(USAGE);
      return 2;
    }
    return 1;
  } finally {
    store.close();
  }
}

process.exitCode = main();
