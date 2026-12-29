// 配るもの・配らないもの・閉じた API と、応答に付いていなければならないヘッダーの一覧（WP-5）。
//
// 手元でサーバーを起動して確かめる `scripts/verify_server.js` と、公開先へ向けて流す `scripts/smoke.js` の
// 両方がこのファイルを読む。一覧を 2 か所に持たない（片方だけ直して、もう片方が古いまま通る、を起こさない）。
//
// 作業パッケージが配るファイルや閉じる経路を変えたら、この一覧を同じコミットで直す。
// **検査を通すために一覧から項目を消してはならない。** 消すのは、その経路を無くしたか、意図して公開に
// 変えたときだけで、理由を計画書に書く。

// ルート画面の鍵盤の音（ui/piano.js が ./wav/<名前> で読む 17 個）。旧版（/legacy/original/）を閉じても
// 欠けてはならない（WP-5 の確認の観点 9）。
const ROOT_WAVS = Array.from({ length: 17 }, (_, i) => `/wav/${String(40 + i).padStart(3, "0")}.wav`);

// production でも配るもの。画面が読み込むファイルと、動いていることを確かめる API。
const MUST_SERVE = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/pitch-engine.js",
  "/detector.js",
  "/monitoring.js",
  "/ui/notation.js",
  "/ui/marks.js",
  "/ui/curriculum.js",
  "/ui/piano.js",
  "/ui/store.js",
  "/ui/songs.js",
  "/ui/session.js",
  "/ui/sync.js",
  "/audio/onset-worklet.js",
  "/audio/pitch-worker.js",
  "/terms.html",
  "/privacy.html",
  "/legal.css",
  "/contact.html",
  "/ui/contact.js",
  "/ui/contact-rules.js",
  "/fonts/NotoMusic-Regular.ttf",
  "/fonts/OFL.txt",
  ...ROOT_WAVS,
  "/api/v1/health"
];

// 音あてビート（features.rhythm_arcade）。βの間は生徒に見せないので（2026-12-23 のユーザーの決定）、
// development だけで配り、staging と production では 404 にする。verify_server.js は development で配ることを、
// production と smoke.js は配らないことを確かめる。
const RHYTHM_ARCADE_FILES = [
  "/rhythm.html",
  "/rhythm.css",
  "/ui/rhythm.js",
  "/ui/rhythm-audio.js",
  "/ui/rhythm-score.js",
  "/ui/rhythm-library.js",
  "/ui/rhythm-catalog.js"
];

// production で 200 を返してはならないもの。サーバーのコード、秘密、保存先、運用の設定、開発用の画面。
const MUST_NOT_SERVE = [
  "/.certs/",
  "/.certs/onkan-dev-key.pem",
  "/.certs/onkan-dev-ca.key",
  "/.git/",
  "/.git/config",
  "/.git/HEAD",
  "/.gitignore",
  "/.gitattributes",
  "/.github/workflows/ci-cd.yml",
  "/.claude/launch.json",
  "/server/",
  "/server/server.js",
  "/server/db.js",
  "/server/legacy-game.js",
  "/server/http-helpers.js",
  "/server/auth.js",
  "/server/rate-limit.js",
  "/server/settings.js",
  "/server/plans.js",
  "/server/notebook.js",
  // ui/ の ES モジュールを Node が読むための印（WP-4a）。画面は使わない。
  "/ui/package.json",
  "/scripts/verify_server.js",
  "/scripts/build_rhythm_preview.js",
  "/dist/Onkan-Arcade.html",
  "/scripts/admin.js",
  "/scripts/smoke.js",
  "/scripts/backup.js",
  "/scripts/server-checklist.js",
  // 運用の設定（WP-5）。リポジトリには置くが、配らない。
  "/deploy/",
  "/deploy/onkan.service",
  "/deploy/onkan-backup.service",
  "/deploy/onkan-backup.timer",
  "/deploy/nginx-onkan.conf",
  "/deploy/onkan.env.example",
  "/deploy/onkan-release.sh",
  "/docs/DEPLOY.md",
  "/fonts/",
  "/fonts/README.md",
  "/config/development.env",
  "/data/",
  "/data/runtime/",
  "/data/runtime/onkan.production.local.sqlite",
  "/data/runtime/onkan.production.local.sqlite-wal",
  "/data/runtime/onkan.development.local.sqlite",
  "/data/runtime/state.development.local.json",
  "/data/songs.json",
  "/config/env.production.json",
  "/package.json",
  "/AGENTS.md",
  "/docs/RELEASE_IMPLEMENTATION_PLAN.md",
  "/tasks.json",
  "/tests/api.test.js",
  "/pitch-lab",
  "/pitch-lab/",
  "/pitch-lab/index.html",
  "/pitch-lab/core.js",
  "/pitch-calibration.js",
  // 音あてビートは development だけ（features.rhythm_arcade）。
  ...RHYTHM_ARCADE_FILES,
  // 旧版は development だけ（features.legacy_app。計画書 D6、WP-5）。
  "/legacy/original",
  "/legacy/original/",
  "/legacy/original/index.html",
  "/legacy/original/styles.css",
  "/legacy/original/score.js",
  "/legacy/original/pitch-engine.js",
  "/legacy/original/eq.js",
  "/legacy/original/piano.js",
  "/legacy/original/training.js",
  "/legacy/original/wav/040.wav",
  // 許可リストの外へ出ようとする書き方。
  "/..%2fserver/db.js",
  "/%2e%2e/server/db.js",
  "/ui/..%2f..%2fserver%2fdb.js",
  "/ui/%2e%2e/%2e%2e/package.json",
  "/wav/..%2f..%2fpackage.json",
  "/fonts/..%2f..%2fpackage.json",
  "/index.html/../server/db.js"
];

// production では経路ごと閉じている API（計画書 D6）。[メソッド, 経路, 本文]
const CLOSED_API = [
  ["GET", "/api/v1/songs"],
  ["GET", "/api/v1/songs/song_001"],
  ["GET", "/api/v1/songs/song_001/chart"],
  ["POST", "/api/v1/sessions", { song_id: "song_001", chart_id: "chart_001_v1" }],
  ["POST", "/api/v1/sessions/sess_x/events", { events: [] }],
  ["POST", "/api/v1/sessions/sess_x/result", { score: 1 }],
  ["GET", "/api/v1/leaderboards/song_001"],
  // 署名を検証しない webhook を開けておくと、誰でも DB を太らせられる。WP-7 まで閉じる（WP-5 の確認の C1）。
  ["POST", "/api/v1/billing/webhook", { id: "evt_x" }],
  ["POST", "/api/v1/billing/checkout-session", {}],
  ["GET", "/api/v1/me/entitlements"],
  ["GET", "/api/v1/me/subscription"]
];

// デモログイン（development だけ）。production では経路ごと閉じている。経路が開いていても、DB にデモの行が
// 無ければ同じ 404 になって見分けが付かないので、verify_server.js は本物の先生を作った後に、デモの先生と生徒の
// 行がある DB で確かめる（WP-3a の確認の F1）。公開先（smoke.js）では DB を選べないので、404 だけを見る。
const CLOSED_DEMO_LOGIN = [
  ["POST", "/api/v1/auth/demo-login", { role: "teacher" }],
  ["POST", "/api/v1/auth/demo-login", { role: "student" }]
];

// どの応答にも付いていなければならないヘッダー（WP-5）。値は「この文字列を含む」で比べる。
const REQUIRED_HEADERS = [
  ["content-security-policy", "default-src 'self'"],
  ["content-security-policy", "script-src 'self';"],
  ["content-security-policy", "object-src 'none'"],
  ["content-security-policy", "frame-ancestors 'none'"],
  ["content-security-policy", "worker-src 'self'"],
  ["x-content-type-options", "nosniff"],
  ["referrer-policy", "same-origin"],
  ["permissions-policy", "microphone=(self)"],
  ["strict-transport-security", "max-age="]
];

// βの間（features.noindex）は検索に載せない。
const NOINDEX_HEADER = ["x-robots-tag", "noindex"];

// ヘッダーを確かめる経路。画面、API、404、長く持たせるファイル。
const HEADER_ROUTES = ["/", "/app.js", "/api/v1/health", "/fonts/NotoMusic-Regular.ttf", "/no-such-file"];

// 静的ファイルの持たせ方（WP-5）。[経路, Cache-Control に含まれる文字列]
const CACHE_EXPECTATIONS = [
  ["/", "no-cache"],
  ["/app.js", "no-cache"],
  ["/styles.css", "no-cache"],
  ["/wav/040.wav", "max-age=2592000"],
  ["/fonts/NotoMusic-Regular.ttf", "max-age=2592000"]
];

// 配るフォントの大きさ（2026-12-10 に取得したもの。fonts/README.md に sha256）。
const FONT_BYTES = { "/fonts/NotoMusic-Regular.ttf": 124336, "/fonts/OFL.txt": 4381 };

module.exports = {
  ROOT_WAVS,
  MUST_SERVE,
  MUST_NOT_SERVE,
  RHYTHM_ARCADE_FILES,
  CLOSED_API,
  CLOSED_DEMO_LOGIN,
  REQUIRED_HEADERS,
  NOINDEX_HEADER,
  HEADER_ROUTES,
  CACHE_EXPECTATIONS,
  FONT_BYTES
};
