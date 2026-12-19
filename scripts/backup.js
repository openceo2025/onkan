#!/usr/bin/env node
// DB のバックアップと復元（WP-5）。
//
//   node scripts/backup.js create --dir <バックアップの置き場> [--label <短い名前>] [--keep-days 14]
//       動いているサーバーと同じ DB（ONKAN_DB_PATH）から、整合の取れた写しを 1 つのファイルに取り、
//       壊れていないことを確かめてから、--keep-days より古い写しを消す（いちばん新しい写しは消さない）。先生が
//       0 人なのに前の写しには先生がいるときは、失敗にして、古い写しを 1 つも消さない。
//   node scripts/backup.js verify --file <写し>
//       写しが壊れていないか、どの版のスキーマか、主な表に何行あるかを出す。
//   node scripts/backup.js restore --from <写し>
//       写しを ONKAN_DB_PATH へ戻す。**サーバーを止めてから流す。** いまの DB（と -wal・-shm）は消さずに、
//       同じフォルダの `<名前>.before-restore-<日時>` へ移す。途中で失敗したら、いまの DB を元の場所へ戻す。
//       サーバーが動いたまま（いまの DB がほかから開かれている）なら断る。終わりに、写しの後にした操作をやり直す
//       ことを言う（--quiet yes は言わない。onkan-release.sh が、止めた直後の写しへ自動で戻すとき）。
//
// ONKAN_ENV と ONKAN_DB_PATH はサーバーと同じ値を渡す（server/settings.js で読む）。
// 写しを取るのも確かめるのも server/db.js の関数で行う（`node:sqlite` を読むのは server/db.js だけ）。
// ファイルを cp で写してはならない。本体と -wal の食い違った組を写すことがあり、写しが壊れる。
//
// 終了コードは 0（成功）、1（失敗）、2（使い方の誤り）。

const fs = require("node:fs");
const path = require("node:path");
const { backupDatabase, databaseUse, inspectDatabase } = require("../server/db");
const { loadSettings } = require("../server/settings");

const USAGE = `使い方:
  node scripts/backup.js create --dir <置き場> [--label <短い名前>] [--keep-days 14]
  node scripts/backup.js verify --file <写し>
  node scripts/backup.js restore --from <写し>

ONKAN_ENV と ONKAN_DB_PATH はサーバーと同じ値を渡す。restore はサーバーを止めてから流す。`;

const OPTIONS = {
  create: ["dir", "label", "keep-days"],
  verify: ["file"],
  restore: ["from", "quiet"]
};

// 写しの名前。日時は UTC で、名前の並びがそのまま時刻の並びになる。
const BACKUP_NAME = /^onkan-(\d{8}T\d{6}Z)(?:-[a-z0-9-]+)?\.sqlite$/;

// 取りかけの写し。強制終了で残ることがある。
const PARTIAL_NAME = /^onkan-\d{8}T\d{6}Z(?:-[a-z0-9-]+)?\.sqlite\.partial(?:-journal|-wal|-shm)?$/;
const DAY_MS = 24 * 60 * 60 * 1000;
// restore が脇へ移した前の DB を残す日数。消した記録がいつまでも残らないように、create が消す。
const ASIDE_KEEP_DAYS = 30;

class UsageError extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(OPTIONS, command || "")) throw new UsageError(command ? `知らないコマンドです: ${command}` : "コマンドを指定してください");
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new UsageError(`${i + 2} 番目の引数がオプション（--名前 値）の形ではありません`);
    const name = arg.slice(2);
    if (!OPTIONS[command].includes(name)) throw new UsageError(`${command} では --${name} を受け付けません`);
    if (Object.hasOwn(options, name)) throw new UsageError(`--${name} が 2 回あります`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${name} の値がありません`);
    options[name] = value;
    i += 1;
  }
  return { command, options };
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

function timeOfStamp(text) {
  return Date.parse(text.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
}

// root で流したとき、作ったファイルの持ち主を置き場のフォルダの持ち主に揃える。root のままだと、サーバー
// （ユーザー onkan）が開けない。
function matchFolderOwner(file) {
  if (typeof process.getuid !== "function" || process.getuid() !== 0) return;
  const { uid, gid } = fs.statSync(path.dirname(file));
  for (const suffix of ["", "-wal", "-shm"]) if (fs.existsSync(file + suffix)) fs.chownSync(file + suffix, uid, gid);
}

// 空の DB で動いてしまったとき（DB の場所の誤りなど）、毎日の写しが良い写しを 14 日で押し出してしまうのを防ぐ。
function assertNotSuddenlyEmpty(report, dir) {
  if (report.counts.teachers > 0) return;
  for (const name of fs.readdirSync(dir).filter((entry) => BACKUP_NAME.test(entry)).sort().reverse()) {
    let previous;
    try {
      previous = inspectDatabase(path.join(dir, name));
    } catch {
      continue;
    }
    if (!previous.ok || !previous.onkan) continue;
    if (previous.counts.teachers > 0) {
      throw new Error(`いまの DB には先生が 1 人もいないのに、前の写し（${name}）には ${previous.counts.teachers} 人います。DB の場所（ONKAN_DB_PATH）が違うか、空の DB で動いています。写しは残さず、古い写しも消していません（先生を全員消したのなら、前の写しを別の場所へ移してから流す）`);
    }
    return;
  }
}

function describe(report) {
  const counts = Object.entries(report.counts)
    .map(([table, n]) => `${table} ${n === null ? "-" : n}`)
    .join("、");
  return `整合性 ${report.ok ? "ok" : report.integrity.join(" / ")}、スキーマ ${report.schemaVersion}（このサーバーは ${report.latestKnownVersion} まで）、${counts}`;
}

// 写しとして使えるか。駄目なら理由を投げる。
function assertUsable(report) {
  if (!report.ok) throw new Error("写しが壊れています（整合性の確かめに通りません）");
  if (!report.onkan) throw new Error("Onkan の DB の写しではありません（先生・生徒の表かスキーマの番号が無い）");
  if (!report.compatible) {
    throw new Error(`この写しのスキーマは ${report.schemaVersion} で、このサーバー（${report.latestKnownVersion} まで）より新しい版のものです`);
  }
}

function create(settings, options) {
  const dir = options.dir;
  if (!dir) throw new UsageError("--dir を指定してください");
  const keepDays = options["keep-days"] === undefined ? 14 : Number(options["keep-days"]);
  if (!Number.isInteger(keepDays) || keepDays < 1) throw new UsageError("--keep-days は 1 以上の整数にしてください");
  const label = options.label;
  if (label !== undefined && !/^[a-z0-9-]{1,32}$/.test(label)) throw new UsageError("--label は小文字の英数字とハイフン（32 文字まで）にしてください");

  fs.mkdirSync(dir, { recursive: true });
  const name = `onkan-${stamp()}${label ? `-${label}` : ""}.sqlite`;
  const dest = path.join(dir, name);
  const partial = `${dest}.partial`;
  // 書きかけの写しを本物と取り違えないよう、別の名前で書いて、確かめてから名前を付ける。
  fs.rmSync(partial, { force: true });
  let report;
  try {
    report = backupDatabase(settings.dbPath, partial);
    if (!report.ok) throw new Error(`写しが壊れています: ${report.integrity.join(" / ")}`);
    if (!report.onkan) throw new Error(`Onkan の DB ではありません（空か、別のもの）: ${settings.dbPath}`);
    assertNotSuddenlyEmpty(report, dir);
    fs.renameSync(partial, dest);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  fs.chmodSync(dest, 0o600);
  matchFolderOwner(dest);
  console.log(`写しを取りました: ${dest}`);
  console.log(`  ${describe(report)}`);

  // 古い写しを消す。名前の形が合うものだけを数え、いちばん新しいもの（いま取った写し）は消さない。
  const cutoff = Date.now() - keepDays * DAY_MS;
  const removed = [];
  for (const entry of fs.readdirSync(dir)) {
    // 1 日より古い取りかけは、もう誰も書いていない。一覧を読んだ後に、ほかの回が片付けていることもある。
    if (PARTIAL_NAME.test(entry) && fs.statSync(path.join(dir, entry), { throwIfNoEntry: false })?.mtimeMs < Date.now() - DAY_MS) {
      fs.rmSync(path.join(dir, entry), { force: true });
      continue;
    }
    const match = BACKUP_NAME.exec(entry);
    if (!match || entry === name) continue;
    const taken = timeOfStamp(match[1]);
    if (Number.isFinite(taken) && taken < cutoff) {
      fs.rmSync(path.join(dir, entry), { force: true });
      removed.push(entry);
    }
  }
  if (removed.length > 0) console.log(`  ${keepDays} 日より古い写しを ${removed.length} 個消しました`);
  removeOldAsides(settings.dbPath);
}

// restore が脇へ移した前の DB（<DB>.before-restore-<日時>）のうち、古いものを消す。
function removeOldAsides(dbPath) {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.before-restore-`;
  let count = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (!entry.startsWith(prefix)) continue;
    const match = /^(\d{8}T\d{6}Z)(?:-wal|-shm)?$/.exec(entry.slice(prefix.length));
    if (!match || !(timeOfStamp(match[1]) < Date.now() - ASIDE_KEEP_DAYS * DAY_MS)) continue;
    fs.rmSync(path.join(dir, entry), { force: true });
    count += 1;
  }
  if (count > 0) console.log(`  復元の前の DB のうち、${ASIDE_KEEP_DAYS} 日より古いものを消しました`);
}

function verify(options) {
  const file = options.file;
  if (!file) throw new UsageError("--file を指定してください");
  const report = inspectDatabase(file);
  console.log(describe(report));
  assertUsable(report);
}

function sameFile(a, b) {
  if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

function restore(settings, options) {
  const from = options.from;
  if (!from) throw new UsageError("--from を指定してください");
  const target = settings.dbPath;
  // 何かを変えるまでの失敗には、いまの DB がそのままであることを必ず言う。
  const untouched = (message) => new Error(`${message}\nいまの DB は変えていません: ${target}`);
  if (sameFile(from, target)) throw untouched("--from がいまの DB そのものです。写しのファイルを指定してください");

  const incoming = `${target}.restoring`;
  let report;
  try {
    report = inspectDatabase(from);
    console.log(`戻す写し: ${from}`);
    console.log(`  ${describe(report)}`);
    assertUsable(report);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) {
      const use = databaseUse(target);
      if (use === "busy") throw new Error("サーバーが動いています（いまの DB がほかから開かれています）。止めてから流してください");
      if (use === "unreadable") console.log("  注意: いまの DB は壊れていて開けないので、サーバーが止まっているかを確かめられません。");
    }
    // 先に新しいファイルを書き終えて確かめ、いまの DB を動かすのは最後にする。容量が足りないなどの失敗を、
    // いまの DB が元の場所にあるうちに起こすため。cp ではなく VACUUM INTO で写す（写しの -wal にある記録も入る）。
    fs.rmSync(incoming, { force: true });
    const copied = backupDatabase(from, incoming);
    assertUsable(copied);
    if (copied.schemaVersion !== report.schemaVersion || JSON.stringify(copied.counts) !== JSON.stringify(report.counts)) {
      throw new Error("書き出した DB の件数が写しと合いません");
    }
    fs.chmodSync(incoming, 0o600);
    matchFolderOwner(incoming);
  } catch (err) {
    try {
      fs.rmSync(incoming, { force: true });
    } catch {
      // 書きかけを消せなくても、いまの DB がそのままであることの方を伝える。
    }
    throw untouched(err instanceof Error ? err.message : String(err));
  }

  // いまの DB を消さずに脇へ移す。-wal と -shm も一緒に移す。古い -wal を残したまま本体だけを替えると、
  // 次に開いたときに古い -wal が新しい本体へ重なり、DB が壊れる。
  // 同じ秒に 2 回戻すこともある（戻した直後に起動に失敗して、自動で戻し直すとき）。空いている名前まで進める。
  let when = Date.now();
  while (fs.existsSync(`${target}.before-restore-${stamp(new Date(when))}`)) when += 1000;
  const aside = `${target}.before-restore-${stamp(new Date(when))}`;
  const moved = [];
  let placed = false;
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(target + suffix)) {
        fs.renameSync(target + suffix, aside + suffix);
        moved.push(suffix);
      }
    }
    fs.renameSync(incoming, target);
    placed = true;
    assertUsable(inspectDatabase(target));
    matchFolderOwner(target);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    try {
      if (placed) for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(target + suffix, { force: true });
      for (const suffix of moved.slice().reverse()) fs.renameSync(aside + suffix, target + suffix);
      fs.rmSync(incoming, { force: true });
    } catch (undoErr) {
      throw new Error(`${reason}\n元へ戻すのにも失敗しました（${undoErr.message}）。前の DB は ${aside} にあります。${target} へ移してからサーバーを起動してください`);
    }
    throw new Error(`${reason}\n前の DB を元の場所へ戻しました: ${target}`);
  }
  console.log(`戻しました: ${target}`);
  if (moved.length > 0) console.log(`  前の DB は ${aside} に移しました（確かめ終わったら消してください。${ASIDE_KEEP_DAYS} 日たつと毎日のバックアップが消します）`);
  if (options.quiet === undefined) {
    const match = BACKUP_NAME.exec(path.basename(from));
    const taken = match ? timeOfStamp(match[1]) : fs.statSync(from).mtimeMs;
    console.log(`  注意: この写しは ${new Date(taken).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}（日本時間）のものです。その後にした、`);
    console.log("  先生の無効化・あいことばの作り直し・名簿から外す・パスワードの決め直し・記録の削除は、元に戻っています。やり直してください。");
  }
  console.log("  サーバーを起動し、scripts/smoke.js で確かめてください。");
}

function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  try {
    const { command, options } = parsed;
    if (command === "verify") {
      verify(options);
      return 0;
    }
    const settings = loadSettings(process.env, { unsetHint: "scripts/backup.js reads nothing by itself; pass the same values as the server" });
    if (command === "create") create(settings, options);
    else restore(settings, options);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    console.error(`失敗しました: ${err instanceof Error ? err.message : err}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, BACKUP_NAME };
