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
- `ONKAN_TRUST_PROXY`（任意。既定は無効）。下の「Authentication」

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
- 先生・生徒・宿題・練習結果・エラー報告・ログインのセッション・設定用リンクの保存先。読み書きは `server/db.js` だけが行う。パスワード、クッキーの値、設定用リンクのトークンは平文で入れない（パスワードは scrypt、ほかの 2 つは SHA-256）。生徒の参加コードは先生の画面に出すので平文で持つ。
- 既定の場所: `data/runtime/onkan.<env>.local.sqlite`
- 場所の指定: `ONKAN_DB_PATH`
- WAL で開くので、同じ場所に `-wal` と `-shm` もできる。どれも `.gitignore` 済み。DB を写すときは 3 つをまとめて扱うか、サーバーを止めてから写す（バックアップの手順は WP-5 で `docs/DEPLOY.md` に書く）。
- スキーマは起動のたびに未適用のマイグレーションを流す。この版のサーバーが知らない新しいスキーマの DB を開くと、書き込む前に起動を止める。
- デモの先生と生徒（`teacher_demo` / `student_demo`）は、`development` で DB が空のときだけ作る。staging と production では作らない。
- WP-2 の DB（マイグレーション 1 番まで）を開くと、2 番（`auth`）が流れて、いる生徒に参加コードが付く。生徒の `email` の列は落ちる。

## Legacy game API（`features.legacy_game_api`）
- 旧ゲーム用の API（`songs`、`sessions`、`leaderboards`、`me/entitlements`、`me/subscription`）は `config/env.<env>.json` の `features.legacy_game_api` が `true` のときだけ動く。`development` だけ `true`。無効な環境では未知の経路と同じ 404 になる。
- この API だけは従来の JSON ファイルに書く。既定の場所: `data/runtime/state.<env>.local.json`、場所の指定: `RUNTIME_FILE_PATH`。無効な環境では読みも作りもしない。

## Authentication（`features.demo_login`、`ONKAN_PUBLIC_ORIGIN`、`ONKAN_TRUST_PROXY`）
- 先生はメールアドレスとパスワード、生徒は参加コードで入る。ログイン状態はクッキー `onkan_sid`（サーバー側のセッション）。決まりの詳細は `AGENTS.md` 10 章「認証」。
- `features.demo_login`（`config/env.<env>.json`）: `true` のときだけ `POST /api/v1/auth/demo-login` がある。development だけ `true`。staging と production では 404。入る先はデモの先生と生徒（`teacher_demo` / `student_demo`）の本人だけで、その行が無い DB では 404。
- `ONKAN_PUBLIC_ORIGIN`: 利用者がブラウザで開く URL の origin（例 `https://onkan.example.com`。末尾の `/` は付けても付けなくてもよい。パス・問い合わせ・`#`・ユーザー名は付けない）。状態を変えるリクエストは、`Origin` がこの値と完全に一致するときだけ受ける。staging と production では、無い・形が違うと起動しない。development で設定しないときは、`Origin` のホストとポートが `Host` と同じなら受ける（LAN の別端末から `https://<LAN IP>:8443/` で開く使い方のため。設定すると完全一致になる）。設定用リンクの URL にも使う。
- `ONKAN_TRUST_PROXY`（`true` / `1` / `yes` / `on` で有効）: リバースプロキシの後ろで動かすときだけ有効にする。有効なときだけ、回数制限に使う相手の IP を `X-Forwarded-For` の一番右から、HTTPS かどうかを `X-Forwarded-Proto` から取る。プロキシを通さずに直接さらすサーバーで有効にすると、相手がこのヘッダーを偽って回数制限を外せる。
- クッキーの `Secure` は development の HTTP 以外では必ず付く。staging を HTTP のまま試すと、ブラウザはクッキーを送らないのでログインできない。
- 回数制限はプロセスのメモリにあり、再起動で消える。

## 運営者の道具（`scripts/admin.js`）
- サーバーと同じ環境変数（`ONKAN_ENV`、`ONKAN_DB_PATH`、`ONKAN_PUBLIC_ORIGIN`）で動かす。`ONKAN_ENV` が無いと動かない（`npm run dev` の既定は入らないので、手元でも `ONKAN_ENV=development` を付ける）。サーバーが動いている最中に同じ DB へ使ってよい。
- 知らないオプションと、同じオプションの 2 回目は終了コード 2 で断る（例えば `--password` は受け付けない）。エラーにはオプションの名前だけを出し、値は出さない。
- パスワードは扱わない。画面に出す秘密は設定用リンクだけで、それは先生に渡すためのもの。

```bash
node scripts/admin.js create-teacher --email <メールアドレス> --name <名前> [--plan free|beta|studio]   # 先生を作り、設定用リンクを出す
node scripts/admin.js setup-link --email <メールアドレス>       # パスワードを忘れた先生に、設定用リンクを出し直す
node scripts/admin.js list-teachers                            # 先生の一覧（プラン、生徒の数、最終ログイン）
node scripts/admin.js set-plan --email <メールアドレス> --plan beta
node scripts/admin.js disable-teacher --email <メールアドレス>  # その先生は入れなくなる。生徒の練習は止めない
```

- 設定用リンクは `<origin>/#setup=<トークン>` の形で、7 日間・1 回だけ使える。origin は `--origin`、`ONKAN_PUBLIC_ORIGIN`、development なら `http://localhost:<PORT>` の順に決める。新しいリンクを出すと、前に出してまだ使われていないリンクは使えなくなる。パスワードが決まるまでは、いまのパスワードでも入れる。
- 終了コードは 0（成功）、1（失敗。同じメールアドレスの先生がもういる、無効にした先生にリンクを出そうとした、など）、2（使い方の誤り）。
- development の DB で、サーバーを一度も起動しないうちに先生を作ると、デモの先生と生徒は作られない（DB が空のときだけ作るため）。その DB ではデモログインは 404 になる（ほかの先生の代わりには入らない）。

## Notes
- Billing variables are optional for MVP. If missing, billing endpoints return `BILLING_NOT_CONFIGURED`.
- Staging and production must use distinct database files（`ONKAN_DB_PATH` を環境ごとに分ける）.
