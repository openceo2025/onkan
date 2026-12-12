#!/usr/bin/env node
// 運営者の道具（計画書 D3・D4）。βは招待制なので、先生はここで作る。
//
//   node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan free|beta|studio]
//   node scripts/admin.js setup-link --email <メールアドレス>       パスワードを忘れた先生に、設定用リンクを出し直す
//   node scripts/admin.js list-teachers
//   node scripts/admin.js set-plan --email <メールアドレス> --plan free|beta|studio
//   node scripts/admin.js disable-teacher --email <メールアドレス>
//
// サーバーと同じ ONKAN_ENV・ONKAN_DB_PATH・ONKAN_PUBLIC_ORIGIN を読む（server/settings.js）。サーバーが
// 動いている最中に同じ DB を開いてよい（WAL と busy_timeout。AGENTS.md 10 章）。設定用リンクの URL は
// --origin、ONKAN_PUBLIC_ORIGIN、development なら http://localhost:<PORT> の順に決める。
//
// パスワードは扱わない。引数にも出力にも出さない（先生が設定用リンクで自分で決める）。画面に出す秘密は
// 設定用リンクだけで、これは先生へ渡すためのもの。DB にはリンクのトークンの SHA-256 しか残らない。

const { randomUUID } = require("node:crypto");
const { assertNotMidRestore, openDatabase } = require("../server/db");
const { loadSettings, parsePublicOrigin } = require("../server/settings");
const auth = require("../server/auth");
const { PLANS, isPlan, studentLimit } = require("../server/plans");

const USAGE = `使い方:
  node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan ${PLANS.join("|")}] [--origin https://<公開URL>]
  node scripts/admin.js setup-link --email <メールアドレス> [--origin https://<公開URL>]
  node scripts/admin.js list-teachers
  node scripts/admin.js set-plan --email <メールアドレス> --plan ${PLANS.join("|")}
  node scripts/admin.js disable-teacher --email <メールアドレス>

--origin は設定用リンクの URL（既定は ONKAN_PUBLIC_ORIGIN）。ONKAN_ENV はサーバーと同じ値を必ず渡す。`;

// コマンドごとに受け付けるオプション。ほかは終了コード 2 で断る。黙って受け付けると、例えば
// `--password <値>` を付けても先生が作られ、値がシェルの履歴にだけ残る（このコマンドはパスワードを扱わない）。
const OPTIONS = {
  "create-teacher": ["email", "name", "plan", "origin"],
  "setup-link": ["email", "origin"],
  "list-teachers": [],
  "set-plan": ["email", "plan"],
  "disable-teacher": ["email"]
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
