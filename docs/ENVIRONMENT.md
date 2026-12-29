# Environment Configuration

## Profiles
- `development`
- `staging`
- `production`

## Required Variables
- `PORT` (default: `8080`)
- `ONKAN_ENV` (`development|staging|production`)。**必須。** 無い・空・この 3 つのどれでもない（`Production` のような大文字小文字の違いを含む）ときは、サーバーも `scripts/admin.js` も理由を出して起動しない（2026-12-08、WP-3a の確認の F1）。以前は未設定を development として動かしたので、本番で付け忘れると、デモログインで本物の先生に入れ、Origin の基準の検査が外れ、500 が例外のメッセージを返した。
  - 開発の既定は `config/development.env`（`ONKAN_ENV=development` だけ）にあり、`npm run dev` と `npm run dev:https` だけが `node --env-file` で読む。シェルに `ONKAN_ENV` があればそちらが勝つ（空でも勝ち、その場合は起動しない）。
  - `npm start`（`node server/server.js`）は既定を入れない。本番で `npm start` から起動し直すときも、`ONKAN_ENV` を必ず付ける。
- `API_LOG_LEVEL` (`debug|info|warn|error`)
- `ONKAN_DB_PATH`（任意。既定は `data/runtime/onkan.<env>.local.sqlite`）
- `ONKAN_PUBLIC_ORIGIN`（staging と production では必須。development では任意）。下の「Authentication」
- `ONKAN_TRUST_PROXY`（staging と production では `true` か `false` を必ず書く。無い・空・知らない綴りなら起動しない。development では任意で、既定は無効）。下の「Authentication」
- `ONKAN_BIND`（任意）。待ち受ける IP アドレス。既定は development が `0.0.0.0`（LAN の別端末から開くため）、staging と production が `127.0.0.1`（手前の nginx からしか届かない）。IP アドレスでない値なら起動しない。
- `ONKAN_CSP_REPORT_ONLY`（任意。既定は無効）。下の「応答のヘッダー」

## Billing (future)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`

## Example `.env`

```bash
ONKAN_ENV=development
PORT=8080
API_LOG_LEVEL=info
# staging / production の例
# ONKAN_PUBLIC_ORIGIN=https://onkan.example.com
# ONKAN_TRUST_PROXY=true
```

サーバーは `.env` を自動では読まない。読ませるときは `node --env-file=<ファイル> server/server.js` の形で渡す（`npm run dev` が `config/development.env` を読むのと同じ）。

## Node
- Node 24 以上（`package.json` の `engines`）。保存先に `node:sqlite` を使い、その扱いは Node の版で違うので、本番と CI も 24 系に揃える（`docs/RELEASE_IMPLEMENTATION_PLAN.md` D2）。

## Database（SQLite）
- 先生・生徒・宿題・練習結果・エラー報告・ログインのセッション・設定用リンク・ご意見・お問い合わせの保存先。読み書きは `server/db.js` だけが行う。パスワード、クッキーの値、設定用リンクのトークンは平文で入れない（パスワードは scrypt、ほかの 2 つは SHA-256）。生徒の参加コードは先生の画面に出すので平文で持つ。
- 既定の場所: `data/runtime/onkan.<env>.local.sqlite`
- 場所の指定: `ONKAN_DB_PATH`
- WAL で開くので、同じ場所に `-wal` と `-shm` もできる。どれも `.gitignore` 済み。DB を写すときは、ファイルを写さずに `node scripts/backup.js create` を使う（下の「バックアップ」）。
- スキーマは起動のたびに未適用のマイグレーションを流す。この版のサーバーが知らない新しいスキーマの DB を開くと、書き込む前に起動を止める。
- デモの先生と生徒（`teacher_demo` / `student_demo`）は、`development` で DB が空のときだけ作る。staging と production では作らない。
- WP-2 の DB（マイグレーション 1 番まで）を開くと、2 番（`auth`）が流れて、いる生徒に参加コードが付く。生徒の `email` の列は落ちる。

## バックアップ（`scripts/backup.js`）
- サーバーと同じ環境変数で動かす。動いているサーバーと同じ DB に使ってよい。
- `create --dir <置き場> [--label <名前>] [--keep-days 14]`: SQLite の `VACUUM INTO` で、書き込みの途中を含まない 1 ファイルの写しを作る（`-wal` と `-shm` は要らない）。作ったら中身を確かめ（`integrity_check`、スキーマの番号、表の件数）、置き場の古いもの（`--keep-days` より古く、いちばん新しい 1 つではないもの）を消す。
- `verify --file <写し>`: 写しを確かめる。
- `restore --from <写し>`: **サーバーを止めてから使う。** 写しが壊れていないこと、Onkan の DB であること、サーバーが止まっていること（動いていれば断る）を確かめ、新しいファイルを書き終えてから、いまの DB（と `-wal`、`-shm`）を `.before-restore-<時刻>` へ移してから戻す。この版のサーバーが知らない新しいスキーマの写しは戻さない。
- 本番の置き場は `/var/backups/onkan`、毎日の取り方は `docs/DEPLOY.md`。

## Legacy game API（`features.legacy_game_api`）
- 旧ゲーム用の API（`songs`、`sessions`、`leaderboards`、`me/entitlements`、`me/subscription`）は `config/env.<env>.json` の `features.legacy_game_api` が `true` のときだけ動く。`development` だけ `true`。無効な環境では未知の経路と同じ 404 になる。
- この API だけは従来の JSON ファイルに書く。既定の場所: `data/runtime/state.<env>.local.json`、場所の指定: `RUNTIME_FILE_PATH`。無効な環境では読みも作りもしない。

## 旧版の画面（`features.legacy_app`）
- `/legacy/original/` は `features.legacy_app` が `true` のときだけ配る。development だけ `true`。staging と production では 404。ルート画面の鍵盤の音（`/wav/`）は旧版と別の場所にあるので、閉じても鳴る。

## 応答のヘッダー（`features.noindex`、`ONKAN_CSP_REPORT_ONLY`）
- すべての応答に `Content-Security-Policy`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`、`Permissions-Policy`（マイクは自分のページだけ）、`Cross-Origin-Opener-Policy: same-origin` を付ける。development 以外では `Strict-Transport-Security` も付ける。
- `features.noindex` が `true` なら `X-Robots-Tag: noindex, nofollow` を付ける（βの間はどの環境も `true`）。
- `ONKAN_CSP_REPORT_ONLY` を有効にすると、CSP を `Content-Security-Policy-Report-Only` で送る（止めずにブラウザのコンソールへ知らせるだけ）。本番で画面が壊れたときに一時的に使う。普段は使わない。

## Authentication（`features.demo_login`、`ONKAN_PUBLIC_ORIGIN`、`ONKAN_TRUST_PROXY`）
- 先生はメールアドレスとパスワード、生徒は参加コードで入る。ログイン状態はサーバー側のセッションで、クッキーの名前は HTTPS では `__Host-onkan_sid`、development の HTTP では `onkan_sid`。決まりの詳細は `AGENTS.md` 10 章「認証」。
- `features.demo_login`（`config/env.<env>.json`）: `true` のときだけ `POST /api/v1/auth/demo-login` がある。development だけ `true`。staging と production では 404。入る先はデモの先生と生徒（`teacher_demo` / `student_demo`）の本人だけで、その行が無い DB では 404。
- `ONKAN_PUBLIC_ORIGIN`: 利用者がブラウザで開く URL の origin（例 `https://onkan.example.com`。末尾の `/` は付けても付けなくてもよい。パス・問い合わせ・`#`・ユーザー名は付けない）。状態を変えるリクエストは、`Origin` がこの値と完全に一致するときだけ受ける。staging と production では、無い・形が違うと起動しない。development で設定しないときは、`Origin` のホストとポートが `Host` と同じなら受ける（LAN の別端末から `https://<LAN IP>:8443/` で開く使い方のため。設定すると完全一致になる）。設定用リンクの URL にも使う。
- `ONKAN_TRUST_PROXY`（`true` / `1` / `yes` / `on` で有効、`false` / `0` / `no` / `off` で無効）: リバースプロキシの後ろで動かすときだけ有効にする。有効なときだけ、回数制限に使う相手の IP を `X-Forwarded-For` の一番右から、HTTPS かどうかを `X-Forwarded-Proto` から取る。プロキシを通さずに直接さらすサーバーで有効にすると、相手がこのヘッダーを偽って回数制限を外せる。nginx では `proxy_set_header X-Forwarded-For $remote_addr;` で**上書き**する（`$proxy_add_x_forwarded_for` で足さない。`deploy/nginx-onkan.conf`）。上書きすれば一番右は nginx が見た相手の IP になる。
- クッキーの `Secure` は development の HTTP 以外では必ず付く。staging を HTTP のまま試すと、ブラウザはクッキーを送らないのでログインできない。
- 回数制限はプロセスのメモリにあり、再起動で消える。

## 運営者の道具（`scripts/admin.js`）
- サーバーと同じ環境変数（`ONKAN_ENV`、`ONKAN_DB_PATH`、`ONKAN_PUBLIC_ORIGIN`、staging と production では `ONKAN_TRUST_PROXY` も）で動かす。`ONKAN_ENV` が無いと動かない（`npm run dev` の既定は入らないので、手元でも `ONKAN_ENV=development` を付ける）。サーバーが動いている最中に同じ DB へ使ってよい。
- 知らないオプションと、同じオプションの 2 回目は終了コード 2 で断る（例えば `--password` は受け付けない）。エラーにはオプションの名前だけを出し、値は出さない。
- パスワードは扱わない。画面に出す秘密は設定用リンクだけで、それは先生に渡すためのもの。

```bash
node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan free|beta|studio]   # 先生を作り、設定用リンクを出す
node scripts/admin.js setup-link --email <メールアドレス>       # パスワードを忘れた先生に、設定用リンクを出し直す
node scripts/admin.js list-teachers                            # 先生の一覧（プラン、生徒の数、最終ログイン）
node scripts/admin.js set-plan --email <メールアドレス> --plan beta
node scripts/admin.js disable-teacher --email <メールアドレス>  # その先生は入れなくなる。生徒の練習は止めない
node scripts/admin.js list-students --email <先生のメールアドレス>   # その先生の生徒の ID・呼び名・練習の回数
node scripts/admin.js delete-student --email <先生のメールアドレス> --student <生徒の ID> [--confirm <確認コード>]
node scripts/admin.js delete-teacher --email <メールアドレス> [--confirm <確認コード>]
node scripts/admin.js feedback [--since YYYY-MM-DD] [--limit <件数>]   # 先生のノートから届いたご意見（新しい順、既定 50 件。--since は日本時間のその日から）
node scripts/admin.js contact [--status open|done|all] [--since YYYY-MM-DD] [--limit <件数>]   # お問い合わせフォームに届いたもの（既定は未対応、新しい順、50 件）
node scripts/admin.js contact-done --id <受付番号>             # 対応済みにする。365 日たつとサーバーが消す
node scripts/admin.js contact-reopen --id <受付番号>           # 未対応に戻す
node scripts/admin.js contact-delete --id <受付番号> [--confirm <確認コード>]
node scripts/admin.js usage [--days 7]                         # 先生ごとの利用状況（生徒の数、最近練習した生徒と練習の数、最終ログイン、セッションの行の数、ご意見の数）
```

- **記録を消す（WP-6。プライバシーポリシー 8 章の「ご連絡いただければ消す」）。** 2 段で使う。
  1. `list-students` で、消す生徒の ID を確かめる（同じ呼び名の生徒がいることがある）。
  2. `--confirm` を付けずに `delete-student`（または `delete-teacher`）を流す。**何も変えずに**、先生・生徒の呼び名と、消える練習の結果・手帳・宿題・ログイン中の端末・設定用リンク・ご意見の件数と、確認コード（`XXXX-XXXX`）を出す。
  3. 対象が依頼どおりなら、出たコードを `--confirm` に付けて同じコマンドを流す。消した後に DB を読み直して、残りが 0 件であることを確かめてから終わる。
  - 確認コードは対象の ID と作成時刻から決まるので、別の人のコードでは消えない（同じ呼び名の別の生徒のコードでも）。生徒は先生のメールアドレスと組で指定し、その先生の生徒でなければ断る。コードが合わない・先生と生徒の組が違う・知らない ID のときは、何も消さずに終了コード 1。
  - `delete-teacher` は、その先生の生徒全員（名簿から外した生徒も）の記録を消す。止めるだけなら `disable-teacher`。
  - 動いているサーバーで消してよい。消した生徒・先生のログインはその場で切れる。生徒の端末にまだ送れていない練習の結果が残っていても、もうサーバーには入らない。
  - 消したものは戻せない。毎日のバックアップと運営者の手元の写しには残り、プライバシーポリシー 8 章のとおりおよそ 1 か月以内に消える。

- **お問い合わせ（`contact.html`）。** ログインしていない人からも届く。**届いても知らせは来ないので、週に 1 回は `contact` を見る**（`usage` の最後にも未対応の件数が出る）。
  - 返事は、出てきた返信先へ、運営者のメールソフトの**返信用の専用アドレス**から送る（Onkan はメールを送らない。個人のアドレスからは送らない。差出人の表示名は「Onkan運営」）。運営者の氏名を尋ねられたら、遅滞なく答える（規約 11 章とプライバシーポリシー 10 章にそう書いてある）。返事を終えたら `contact-done`。
  - 記録の開示・訂正・削除の依頼は、送ってきた人が本人（生徒は先生か保護者）であることを、**登録のメールアドレスの先生とのやりとりで**確かめてから対応する。フォームの返信先は誰でも書けるので、書いてあるだけでは本人の確かめにならない。
  - 対応済みにしてから 365 日で、サーバーが自動で消す（起動したときと 1 日ごと）。すぐ消すときは `contact-delete`（消す道具と同じ 2 段と確認コード）。いたずらもこれで消す。
  - 回数制限は、送り主ごとに 1 時間 5 件、全体で 1 時間 30 件。

- 設定用リンクは `<origin>/#setup=<トークン>` の形で、7 日間・1 回だけ使える。origin は `--origin`、`ONKAN_PUBLIC_ORIGIN`、development なら `http://localhost:<PORT>` の順に決める。新しいリンクを出すと、前に出してまだ使われていないリンクは使えなくなる。パスワードが決まるまでは、いまのパスワードでも入れる。
- 終了コードは 0（成功）、1（失敗。同じメールアドレスの先生がもういる、無効にした先生にリンクを出そうとした、など）、2（使い方の誤り）。
- development の DB で、サーバーを一度も起動しないうちに先生を作ると、デモの先生と生徒は作られない（DB が空のときだけ作るため）。その DB ではデモログインは 404 になる（ほかの先生の代わりには入らない）。

## βの数字（`scripts/beta_report.js`）
- `node scripts/beta_report.js [--as-of YYYY-MM-DD]` で、計画書 6 章の数字（継続率、週あたりの練習日数、マイクを使った割合、聴き取れなかった割合）を、全体と先生ごとに Markdown で出す。`--as-of` の既定はいまの UTC の日付。
- `admin.js` と同じ環境変数で動かす（`ONKAN_ENV` が要る）。生徒は ID の先頭 10 文字で出し、呼び名は出さない。

## Notes
- 課金の 2 つの経路（`/api/v1/billing/*`）は `features.billing` が `true` の環境でだけあり、いまはどの環境も `false`（未知の経路と同じ 404）。webhook が署名を検証しないので、WP-7 で検証を入れるまで開けない（2026-12-12、WP-5 の確認の C1）。
- `PORT` は 1〜65535 の整数だけ（無ければ 8080）。空白・0・範囲の外なら起動しない。staging と production の `ONKAN_PUBLIC_ORIGIN` は `https://` だけ（`localhost`・`127.0.0.1`・`[::1]` の http は手元の確認用に許す）。
- `GET` と `HEAD /api/v1/health` は、DB を読めるかに加えて、60 秒に 1 回、実際に書けるかも確かめる。駄目なら 503。
- Staging and production must use distinct database files（`ONKAN_DB_PATH` を環境ごとに分ける）.
