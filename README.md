# Onkan Web Service

Onkan は、ピアノ学習者が楽譜を読めるようになるための読譜トレーニング Web サービスです。
先生は生徒と課題を管理し、生徒は表示された音符を画面キーボードまたは実ピアノで答えます。

## 現行実装

- `/` は読譜トレーニング型のログイン、先生/生徒ダッシュボード、練習画面、結果画面で構成しています。
- 練習画面は音名ではなく、ト音記号、五線、符頭、符幹、必要な加線で問題を表示します。
- 画面キーボードは旧版の白鍵/黒鍵を重ねる 17 鍵 UI と WAV 再生を流用しています。
- マイク判定は共有 `pitch-engine.js` で行い、MPM の周期候補と、同一窓の線形化 FFT（基音・奇数/偶数倍音・サブハーモニック）を組み合わせます。候補差が小さい音は推測せず「判定保留」にし、受理範囲外の上下オクターブは折り返しません。開始時の静音校正、時間基準の安定化、音割れ表示も行います。
- マイク検出、画面キーボードのクリック/タッチ、物理キー入力は同じ正誤判定へ入ります。
- `/legacy/original/` には初回コミット由来の旧版読譜トレーニングを参照用として残しています。

## 最優先の開発目標

現在の最優先は、先生と生徒が実際に使えるクローズドβの公開です（2026-12-06 決定）。先生が月額を払う形で収益化し、まず先生 5〜10 人に無料で使ってもらって、続くと確かめてから課金を入れます。実装順、設計の決定、完了条件は [`docs/RELEASE_IMPLEMENTATION_PLAN.md`](./docs/RELEASE_IMPLEMENTATION_PLAN.md) にあります。

C4〜E5 の単音検出はクローズドβに足りる水準にあります。係数と閾値は、実利用者の失敗の記録が集まるまで動かしません。検出の仕様と評価は次の文書が正本です。

- 完成仕様と実装順: [`docs/PITCH_DETECTION_COMPLETION_PLAN.md`](./docs/PITCH_DETECTION_COMPLETION_PLAN.md)
- 専用評価画面の仕様: [`docs/PITCH_LAB_SPEC.md`](./docs/PITCH_LAB_SPEC.md)
- キャリブレーション仕様: [`docs/PITCH_CALIBRATION_SPEC.md`](./docs/PITCH_CALIBRATION_SPEC.md)
- KPIと実機リリースゲート: [`docs/PITCH_EVAL_PLAN.md`](./docs/PITCH_EVAL_PLAN.md)

オクターブ補正は最終表示の補助であり、検出精度の合格手段には使いません。評価時は必ず補正0とし、同じ録音を変更前後の検出器へ再生して比較します。

## 起動

通常のローカル起動:

```bash
npm run dev
```

既定では `http://localhost:8080/` で起動します。`localhost` で開く場合はブラウザが安全なコンテキストとして扱うため、マイクを使えます。`npm run dev` と `npm run dev:https` は `config/development.env` から `ONKAN_ENV=development` を入れます（下の「環境」）。

LAN 内の別端末からマイクを使う場合:

```bash
npm run dev:https
```

このコマンドは `.certs/` に開発用 CA とサーバー証明書を生成し、`https://localhost:8443/` と `https://<このPCのLAN IP>:8443/` で起動します。LAN の `http://192.168...:8080/` ではブラウザがマイク API を無効にするため、実ピアノ判定は HTTPS 側を使ってください。

端末側では `.certs/onkan-dev-ca.crt` をインストールして信頼してください。警告画面を通過するだけでは安全なコンテキストと認められず、マイクが無効になる場合があります。`.certs/` はローカル生成物なのでコミットしません。

## テスト

```bash
npm test
npm run report:pitch
```

`npm test` は17鍵WAV、オクターブ範囲外、表示FPS差、短いオクターブ揺れを含む回帰です。`report:pitch` は実際の検知器を合成条件で実行します。どちらも現状は実録音の状態遷移を再生する評価ではありません。商用品質の最終判断には [`docs/PITCH_EVAL_PLAN.md`](./docs/PITCH_EVAL_PLAN.md) の自動コーパスとモバイル・電子ピアノ実機評価が必要です。

## 環境

サーバーと `scripts/admin.js` は、`ONKAN_ENV`（`development` / `staging` / `production`）が無い・空・どれでもないときは起動しません。本番で付け忘れたまま development として動かないようにするためです。開発の既定を入れるのは `npm run dev` と `npm run dev:https` だけで、`npm start` は入れません。

```bash
npm run dev                                  # development（config/development.env）
ONKAN_ENV=staging npm start                  # staging と production は ONKAN_PUBLIC_ORIGIN と ONKAN_TRUST_PROXY も必須
ONKAN_ENV=production npm start
```

PowerShell では `$env:ONKAN_ENV = "production"` のように先に設定してから `npm start` を実行します（`ONKAN_ENV=… npm start` の形は使えません）。

- 設定ファイル: `config/env.*.json`。環境変数の一覧は [`docs/ENVIRONMENT.md`](./docs/ENVIRONMENT.md)
- 保存先: `data/runtime/onkan.<env>.local.sqlite`（旧ゲーム用 API だけ `data/runtime/state.<env>.local.json`）
- どちらもローカル生成物で、コミット対象外です。

## 主な API

- `POST /api/v1/auth/demo-login`
- `GET /api/v1/me`
- `GET /api/v1/students`
- `POST /api/v1/students`
- `GET /api/v1/assignments`
- `POST /api/v1/assignments`
- `GET /api/v1/training-results`
- `POST /api/v1/training-results`
- `GET /api/v1/progress`
- `GET /api/v1/health`
- `GET /api/v1/songs`
- `GET /api/v1/songs/{song_id}`
- `GET /api/v1/songs/{song_id}/chart`
- `POST /api/v1/sessions`
- `POST /api/v1/sessions/{session_id}/events`
- `POST /api/v1/sessions/{session_id}/result`
- `GET /api/v1/leaderboards/{song_id}`
- `GET /api/v1/me/entitlements`
- `GET /api/v1/me/subscription`
- `POST /api/v1/billing/checkout-session`
- `POST /api/v1/billing/webhook`
- `POST /api/v1/client-errors`

## 実運用前の残作業

- デモログインを本番認証に置き換える。
- パスワード保存、セッション管理、CSRF 対策を実装する。
- 先生向け課金導線と Stripe 本接続を行う。
- 生徒、課題、履歴データを本番 DB へ移行する。
- 利用可能な曲、教材曲、譜面データの権利確認と登録フローを整える。
- `docs/PITCH_EVAL_PLAN.md` の複数モバイル・電子ピアノ実機マトリクスを完了する。
- 独自ドメイン、DNS、公開サーバー、公開用証明書はユーザー側で準備する。
