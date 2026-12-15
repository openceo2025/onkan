#!/usr/bin/env node
// βの数字（計画書 6 章、WP-6）。DB を読んで、全体と先生ごとの数字を Markdown で出す。
//
//   node scripts/beta_report.js [--as-of YYYY-MM-DD]
//
// サーバーと同じ ONKAN_ENV・ONKAN_DB_PATH を読む（scripts/admin.js と同じ）。動いているサーバーと同じ DB を開いてよい。
// 生徒の呼び名は出さない（読みもしない）。生徒は ID の先頭 10 文字で出す。
//
// 数字の決め方（計画書 6 章）:
// - 練習した日は server/notebook.js の practiceDay と同じ規則（local_day があればそれ、無ければ受け取った時刻の
//   UTC の日付）。local_day が null の行がある（WP-4b より前の形の結果と、幅の外の日付で届いた D5 の結果）ので、
//   local_day だけで数えると練習が抜ける（WP-4a の確認の判断 4）。
// - 「基準日」（--as-of。既定はいまの UTC の日付）より後の日付の練習は数えない。
// - 最初の練習の日を 1 日目とする。基準日が最初の練習から 28 日以上たっている（基準日 − 最初の日 ≥ 28。28 日目まで
//   全部が見えている）生徒が「対象」。そのうち 22〜28 日目に練習した日が 2 日以上ある生徒が「続いている」。
// - 週あたりの練習日数は、生徒ごとに「練習した日数 ÷ 最初の日から基準日までの週の数」。始めて 1 週間に満たない
//   生徒は 1 週として数える（始めた翌日に 2 日練習した生徒を週 7 日と言わないため）。
// - マイクを使った割合は「マイクで 1 回以上答えた練習 ÷ 答え方の記録がある練習」。WP-4b より前の形の結果には
//   答え方の記録が無いので、分母から外して件数を別に出す。
// - 聴き取れなかった割合は「決まらなかった数 ÷ 音量から立った打鍵の数」（mic_stats の unresolved ÷ attacks）。
//   端末の種類は記録していない（User-Agent を練習の結果に入れない）ので、聴き取り方（full / かんたん）と、
//   画面（窓）の大きさから推した種類で分ける: 短い辺が 480px 以下ならスマホ、長い辺が 1280px 以上で横長
//   （長い辺 ÷ 短い辺が 1.5 以上。パソコンの 16:10・16:9）ならパソコン、ほかはタブレット（iPad の 4:3 など）。
//   推した種類は目安で、正しいとは限らない（横向きの 16:10 の Android タブレットはパソコンに数える）。

const { assertNotMidRestore, openDatabase } = require("../server/db");
const { loadSettings } = require("../server/settings");
const { practiceDay } = require("../server/notebook");

const DAY_MS = 24 * 60 * 60 * 1000;
const ELIGIBLE_DAYS = 28;
const WEEK4_FROM = 22;
const WEEK4_TO = 28;
const WEEK4_MIN_DAYS = 2;
const RETENTION_GOAL = 0.5;
const WEEKLY_BUCKETS = [
  { label: "1 日未満", max: 1 },
  { label: "1〜2 日", max: 2 },
  { label: "2〜3 日", max: 3 },
  { label: "3〜5 日", max: 5 },
  { label: "5 日以上", max: Infinity }
];
const STUDENT_ID_CHARS = 10;
const MIC_MODE_NAMES = { full: "二段階", legacy_pitch_only: "かんたん", unknown: "不明" };

function dayIndex(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day));
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return ms / DAY_MS;
}

function parseJson(text) {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function screenClass(screen) {
  if (!screen || !(screen.width > 0) || !(screen.height > 0)) return "不明";
  const short = Math.min(screen.width, screen.height);
  const long = Math.max(screen.width, screen.height);
  if (short <= 480) return "スマホ";
  if (long >= 1280 && long / short >= 1.5) return "パソコン";
  return "タブレット";
}

/** 生徒 1 人の数字。results はその生徒の練習の結果（DB の行）。 */
function studentFigures(student, results, asOf) {
  const asOfIndex = dayIndex(asOf);
  const days = new Set();
  for (const r of results) {
    const day = practiceDay(r);
    const index = dayIndex(day);
    if (index !== null && index <= asOfIndex) days.add(day);
  }
  const indexes = [...days].map(dayIndex).sort((a, b) => a - b);
  if (indexes.length === 0) {
    return { id: student.id, practiced: false, days: 0 };
  }
  const first = indexes[0];
  const elapsed = asOfIndex - first;
  const eligible = elapsed >= ELIGIBLE_DAYS;
  const week4Days = indexes.filter((i) => i >= first + WEEK4_FROM - 1 && i <= first + WEEK4_TO - 1).length;
  const weeks = Math.max(1, (elapsed + 1) / 7);
  return {
    id: student.id,
    practiced: true,
    firstDay: new Date(first * DAY_MS).toISOString().slice(0, 10),
    elapsed,
    days: indexes.length,
    perWeek: indexes.length / weeks,
    eligible,
    week4Days,
    retained: eligible && week4Days >= WEEK4_MIN_DAYS
  };
}

/** 練習の結果（の集まり）のマイクの数字。 */
function micFigures(results, asOf) {
  const asOfIndex = dayIndex(asOf);
  let known = 0;
  let unknown = 0;
  let micUsed = 0;
  const groups = new Map();
  let attacks = 0;
  let unresolved = 0;
  for (const r of results) {
    const index = dayIndex(practiceDay(r));
    if (index === null || index > asOfIndex) continue;
    const inputs = parseJson(r.input_counts);
    if (inputs && typeof inputs === "object") {
      known += 1;
      if (Number(inputs.mic) > 0) micUsed += 1;
    } else {
      unknown += 1;
    }
    const mic = parseJson(r.mic_stats);
    if (mic && typeof mic === "object" && Number(mic.attacks) >= 0) {
      const a = Number(mic.attacks) || 0;
      const u = Number(mic.unresolved) || 0;
      attacks += a;
      unresolved += u;
      const mode = MIC_MODE_NAMES[mic.mode] || MIC_MODE_NAMES.unknown;
      const key = `${mode}\t${screenClass(parseJson(r.screen))}`;
      const group = groups.get(key) || { mode, screen: screenClass(parseJson(r.screen)), practices: 0, attacks: 0, unresolved: 0 };
      group.practices += 1;
      group.attacks += a;
      group.unresolved += u;
      groups.set(key, group);
    }
  }
  return {
    practices: known + unknown,
    known,
    unknown,
    micUsed,
    attacks,
    unresolved,
    groups: [...groups.values()].sort((x, y) => (x.mode + x.screen).localeCompare(y.mode + y.screen, "ja"))
  };
}

function summarizeStudents(figures) {
  const practiced = figures.filter((f) => f.practiced);
  const eligible = practiced.filter((f) => f.eligible);
  const retained = eligible.filter((f) => f.retained);
  const perWeek = practiced.map((f) => f.perWeek);
  const buckets = WEEKLY_BUCKETS.map((b) => ({ label: b.label, count: 0 }));
  for (const value of perWeek) {
    const i = WEEKLY_BUCKETS.findIndex((b) => value < b.max);
    buckets[i].count += 1;
  }
  return {
    students: figures.length,
    practiced: practiced.length,
    eligible: eligible.length,
    retained: retained.length,
    retention: eligible.length ? retained.length / eligible.length : null,
    medianPerWeek: median(perWeek),
    buckets
  };
}

/**
 * βの数字を計算する。rows は store.betaReportRows() の形、asOf は基準日（YYYY-MM-DD）。
 * 返す形は renderMarkdown がそのまま使う（テストが手計算と比べる）。
 */
function computeBetaReport(rows, asOf) {
  if (dayIndex(asOf) === null) throw new Error(`基準日の形が違います: ${asOf}`);
  const resultsByStudent = new Map();
  for (const r of rows.results) {
    if (!resultsByStudent.has(r.student_id)) resultsByStudent.set(r.student_id, []);
    resultsByStudent.get(r.student_id).push(r);
  }
  const teachers = rows.teachers.map((t) => {
    const students = rows.students.filter((s) => s.teacher_id === t.id);
    const figures = students.map((s) => studentFigures(s, resultsByStudent.get(s.id) || [], asOf));
    const results = students.flatMap((s) => resultsByStudent.get(s.id) || []);
    return {
      email: t.email,
      name: t.name,
      plan: t.plan,
      disabled: Boolean(t.disabled_at),
      ...summarizeStudents(figures),
      mic: micFigures(results, asOf),
      figures
    };
  });
  const allFigures = teachers.flatMap((t) => t.figures);
  const allResults = rows.students.flatMap((s) => resultsByStudent.get(s.id) || []);
  return {
    asOf,
    teachers,
    overall: {
      teachers: rows.teachers.length,
      ...summarizeStudents(allFigures),
      mic: micFigures(allResults, asOf)
    }
  };
}

function pct(n, d) {
  return d ? `${((n / d) * 100).toFixed(1)}%` : "-";
}

function num(value, digits = 1) {
  return value === null || value === undefined ? "-" : value.toFixed(digits);
}

function summaryTable(s, { withTeachers = false } = {}) {
  const lines = ["| 数字 | 値 |", "|---|---|"];
  if (withTeachers) lines.push(`| 先生 | ${s.teachers} 人 |`);
  lines.push(`| 生徒（練習したことがある / 全員） | ${s.practiced} / ${s.students} 人 |`);
  lines.push(`| 対象の生徒（最初の練習から ${ELIGIBLE_DAYS} 日以上） | ${s.eligible} 人 |`);
  lines.push(`| 4 週目に続いている生徒（${WEEK4_FROM}〜${WEEK4_TO} 日目に ${WEEK4_MIN_DAYS} 日以上） | ${s.retained} 人 |`);
  const goal = s.retention === null ? "" : s.retention >= RETENTION_GOAL ? "（50% 以上）" : "（50% 未満）";
  lines.push(`| 継続率 | ${pct(s.retained, s.eligible)}${goal} |`);
  lines.push(`| 週あたりの練習日数（中央値） | ${s.medianPerWeek === null ? "-" : `${num(s.medianPerWeek, 2)} 日`} |`);
  lines.push(`| マイクを使った割合 | ${pct(s.mic.micUsed, s.mic.known)}（${s.mic.micUsed} / ${s.mic.known} 回${s.mic.unknown ? `。答え方の記録が無い ${s.mic.unknown} 回は除く` : ""}） |`);
  lines.push(`| 聴き取れなかった割合 | ${pct(s.mic.unresolved, s.mic.attacks)}（${s.mic.unresolved} / ${s.mic.attacks} 打鍵） |`);
  return lines;
}

function bucketTable(s) {
  return ["| 週あたりの練習日数 | 生徒 |", "|---|---|", ...s.buckets.map((b) => `| ${b.label} | ${b.count} 人 |`)];
}

function micTable(mic) {
  if (mic.groups.length === 0) return ["マイクの記録はまだありません。"];
  return [
    "| 聴き取り方 | 画面から推した端末 | 練習 | 打鍵 | 決まらなかった | 割合 |",
    "|---|---|---|---|---|---|",
    ...mic.groups.map((g) => `| ${g.mode} | ${g.screen} | ${g.practices} 回 | ${g.attacks} | ${g.unresolved} | ${pct(g.unresolved, g.attacks)} |`)
  ];
}

function studentTable(figures) {
  const rows = figures.map((f) => {
    const id = f.id.slice(0, STUDENT_ID_CHARS);
    if (!f.practiced) return `| ${id} | - | - | 0 | - | - | まだ練習していない |`;
    const state = f.eligible ? (f.retained ? "続いている" : "続いていない") : `対象の前（${f.elapsed + 1} 日目）`;
    return `| ${id} | ${f.firstDay} | ${f.elapsed + 1} 日目 | ${f.days} | ${num(f.perWeek, 2)} | ${f.eligible ? `${f.week4Days} 日` : "-"} | ${state} |`;
  });
  return ["| 生徒（ID の先頭） | 最初の練習 | 基準日は | 練習した日 | 週あたり | 22〜28 日目 | 状態 |", "|---|---|---|---|---|---|---|", ...rows];
}

function renderMarkdown(report) {
  const out = [];
  out.push(`# Onkan βの数字（基準日 ${report.asOf}）`, "");
  out.push(`- 練習した日は、端末の日付（無ければ受け取った時刻の UTC の日付）で数えています。基準日より後の日付の練習は数えていません。`);
  out.push(`- 生徒は ID の先頭 ${STUDENT_ID_CHARS} 文字で出しています（呼び名は出しません）。名簿から外した生徒も含みます。`);
  out.push(`- 端末の種類は記録していないので、画面（窓）の大きさから推した目安です。`, "");
  out.push("## 全体", "", ...summaryTable(report.overall, { withTeachers: true }), "");
  out.push(...bucketTable(report.overall), "");
  out.push("### 聴き取れなかった割合（聴き取り方と端末の種類別）", "", ...micTable(report.overall.mic), "");
  out.push("## 先生ごと", "");
  if (report.teachers.length === 0) out.push("先生はまだいません。", "");
  for (const t of report.teachers) {
    out.push(`### ${t.email}（${t.name}、${t.plan}${t.disabled ? "、無効" : ""}）`, "");
    out.push(...summaryTable(t), "");
    if (t.figures.length) out.push(...studentTable(t.figures), "");
    if (t.mic.groups.length) out.push(...micTable(t.mic), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") ? (eq > 0 ? arg.slice(2, eq) : arg.slice(2)) : null;
    if (name !== "as-of") throw new Error(`知らない引数です（使えるのは --as-of YYYY-MM-DD だけ）: ${name ? `--${name}` : `${i + 1} 番目`}`);
    if (Object.hasOwn(options, name)) throw new Error("--as-of が 2 回あります");
    const value = eq > 0 ? arg.slice(eq + 1) : argv[(i += 1)];
    if (value === undefined) throw new Error("--as-of の値がありません");
    options[name] = value;
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error("使い方: node scripts/beta_report.js [--as-of YYYY-MM-DD]");
    return 2;
  }
  const asOf = options["as-of"] ?? new Date().toISOString().slice(0, 10);
  if (dayIndex(asOf) === null) {
    console.error(`--as-of は YYYY-MM-DD の形の実在する日付です: ${asOf}`);
    return 2;
  }
  let settings;
  try {
    settings = loadSettings(process.env, {
      unsetHint: "this script reads no env file; run it as " +
        "`node --env-file=config/development.env scripts/beta_report.js` on a development machine, " +
        "or set ONKAN_ENV in the shell to the same value as the server"
    });
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (settings.env !== "development") assertNotMidRestore(settings.dbPath);
  const store = openDatabase(settings.dbPath);
  try {
    process.stdout.write(renderMarkdown(computeBetaReport(store.betaReportRows(), asOf)));
    return 0;
  } catch (err) {
    console.error(err.message);
    return 1;
  } finally {
    store.close();
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { computeBetaReport, renderMarkdown, studentFigures, micFigures, screenClass };
