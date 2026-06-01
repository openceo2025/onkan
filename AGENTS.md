# Onkan Web Service 現行実装仕様（2026-06-01）

## 1. 目的
- このファイルは、エージェント作業時の現行実装の事実ベース仕様を定義する。
- 実装変更時は、このファイルも更新する。

## 2. 構成
- フロントエンド（静的）
  - `index.html`
  - `styles.css`
  - `app.js`
  - `detector.js`
  - `monitoring.js`
- 旧版アプリ（静的、初回コミット `8a8d570` から復元）
  - `legacy/original/index.html`
  - `legacy/original/styles.css`
  - `legacy/original/eq.js`
  - `legacy/original/piano.js`
  - `legacy/original/score.js`
  - `legacy/original/training.js`
  - `legacy/original/wav/*.wav`
- バックエンド（Node HTTPサーバー）
  - `server/server.js`
- データ
  - `data/songs.json`
  - `data/charts/*.json`
  - `data/runtime/state.*.json`
- ドキュメント
  - `TECH_SPEC.md`
  - `tasks.json`（タスク正本）

## 3. 画面フロー
- `screen-landing` -> `screen-mic` -> `screen-song-select` -> `screen-calibration` -> `screen-play` -> `screen-result`
- スマホ前提で、マイク許可後にプレイへ遷移。
- 現行アプリは `/`、旧版アプリは `/legacy/original/` で同じ静的配信サーバーから並列に起動可能。

## 4. API（`/api/v1`）
- `GET /health`
- `GET /songs`
- `GET /songs/{song_id}`
- `GET /songs/{song_id}/chart`
- `POST /sessions`
- `POST /sessions/{session_id}/events`
- `POST /sessions/{session_id}/result`
- `GET /leaderboards/{song_id}`
- `GET /me/entitlements`
- `GET /me/subscription`
- `POST /billing/checkout-session`（未設定時 `BILLING_NOT_CONFIGURED`）
- `POST /billing/webhook`（受信スタブ）
- `POST /client-errors`

## 5. 判定実装
- `detector.js`
  - `getUserMedia` + `AnalyserNode` FFT
  - 動的ノイズしきい値
  - 安定フレーム数による平滑化
  - 検出イベントを `window.onkanPitchDetector.onDetection(cb)` で配信
- `app.js`
  - 譜面ノートと検出ノートの時間差で `Perfect/Great/Good/Miss`
  - スコア/コンボ/イベント記録
  - セッション結果をAPIへ送信

## 6. 有料コンテンツの現状
- `songs.json` に `is_free=false` を含む曲を定義可能。
- API側で entitlements を評価し、ロック状態を `is_locked` で返す。
- UI側でロック曲は選択不可表示。

## 7. 環境切替
- `ONKAN_ENV=development|staging|production`
- 設定ファイル: `config/env.*.json`
- ランタイム保存先: `data/runtime/state.<env>.local.json`（自動生成）

## 8. CI/CD
- `.github/workflows/ci-cd.yml`
  - push/PR: `npm test`
  - main: `DEPLOY_WEBHOOK_URL` 設定時のみデプロイWebhook実行

## 9. 既知の未完了項目
- 実機ノイズ計測とFPS計測（`T-301`, `T-304`）
- 独自ドメイン/DNS/証明書（`T-102`, `T-103`）
- Stripe本接続（`T-502`, `T-503`）
