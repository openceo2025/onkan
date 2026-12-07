# Environment Configuration

## Profiles
- `development`
- `staging`
- `production`

## Required Variables
- `PORT` (default: `8080`)
- `ONKAN_ENV` (`development|staging|production`)
- `API_LOG_LEVEL` (`debug|info|warn|error`)
- `ONKAN_DB_PATH`（任意。既定は `data/runtime/onkan.<env>.local.sqlite`）

## Billing (future)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`

## Example `.env`

```bash
ONKAN_ENV=development
PORT=8080
API_LOG_LEVEL=info
```

## Node
- Node 24 以上（`package.json` の `engines`）。保存先に `node:sqlite` を使い、その扱いは Node の版で違うので、本番と CI も 24 系に揃える（`docs/RELEASE_IMPLEMENTATION_PLAN.md` D2）。

## Database（SQLite）
- 先生・生徒・宿題・練習結果・エラー報告の保存先。読み書きは `server/db.js` だけが行う。
- 既定の場所: `data/runtime/onkan.<env>.local.sqlite`
- 場所の指定: `ONKAN_DB_PATH`
- WAL で開くので、同じ場所に `-wal` と `-shm` もできる。どれも `.gitignore` 済み。DB を写すときは 3 つをまとめて扱うか、サーバーを止めてから写す（バックアップの手順は WP-5 で `docs/DEPLOY.md` に書く）。
- スキーマは起動のたびに未適用のマイグレーションを流す。この版のサーバーが知らない新しいスキーマの DB を開くと、書き込む前に起動を止める。
- デモの先生と生徒（`teacher_demo` / `student_demo`）は、`development` で DB が空のときだけ作る。staging と production では作らない。

## Legacy game API（`features.legacy_game_api`）
- 旧ゲーム用の API（`songs`、`sessions`、`leaderboards`、`me/entitlements`、`me/subscription`）は `config/env.<env>.json` の `features.legacy_game_api` が `true` のときだけ動く。`development` だけ `true`。無効な環境では未知の経路と同じ 404 になる。
- この API だけは従来の JSON ファイルに書く。既定の場所: `data/runtime/state.<env>.local.json`、場所の指定: `RUNTIME_FILE_PATH`。無効な環境では読みも作りもしない。

## Notes
- Billing variables are optional for MVP. If missing, billing endpoints return `BILLING_NOT_CONFIGURED`.
- Staging and production must use distinct database files（`ONKAN_DB_PATH` を環境ごとに分ける）.
