# Onkan Web Service

スマホでアクセスし、実際のピアノ演奏をマイク判定する音楽ゲーム型トレーニングアプリです。

## 現在の実装範囲
- スマホ向け画面遷移
  - 開始
  - マイク許可
  - 曲選択
  - 遅延キャリブレーション
  - プレイ
  - リザルト
- リアルタイム音高検出（FFTベース）
- 流れる音符レンダラ
- 判定（Perfect / Great / Good / Miss）
- スコア・コンボ計算
- ローカルAPI
  - `/api/v1/health`
  - `/api/v1/songs`
  - `/api/v1/songs/{song_id}`
  - `/api/v1/songs/{song_id}/chart`
  - `/api/v1/sessions`
  - `/api/v1/sessions/{session_id}/events`
  - `/api/v1/sessions/{session_id}/result`
  - `/api/v1/leaderboards/{song_id}`

## 必要環境
- Node.js 18+
- Chrome / Safari / Edge の最新版

## 起動方法
```bash
npm start
```

デフォルトで `http://localhost:8080` を起動します。

現行アプリは `http://localhost:8080/`、旧版の読譜トレーニングアプリは
`http://localhost:8080/legacy/original/` で並列に開けます。

## テスト
```bash
npm test
```

## 環境切替
```bash
ONKAN_ENV=development npm start
ONKAN_ENV=staging npm start
ONKAN_ENV=production npm start
```

- 環境設定ファイル: `config/env.*.json`
- ランタイム状態ファイル: `data/runtime/state.<env>.local.json`（実行時に自動生成）

## プロジェクト構成（主要）
- `index.html` / `styles.css`: UI
- `app.js`: 画面遷移・ゲーム進行・API接続
- `detector.js`: マイク初期化と音高検出
- `monitoring.js`: クライアントエラー送信
- `server/server.js`: API + 静的配信サーバー
- `legacy/original`: 初回コミット `8a8d570` から復元した旧版アプリ
- `data/songs.json`: 曲メタデータ
- `data/charts/*.json`: 譜面データ
- `TECH_SPEC.md`: 技術仕様書
- `tasks.json`: タスク管理の正本
- `tasks`: 人間向けサマリ

## ドキュメント
- APIエラーモデル: `docs/API_ERROR_CODES.md`
- 判定実測計画: `docs/PITCH_EVAL_PLAN.md`
- ライセンス運用: `docs/LICENSE_POLICY.md`
- イベント定義: `docs/EVENT_SCHEMA.md`
- デプロイ方針: `docs/DEPLOYMENT_DECISION.md`
- 環境設定: `docs/ENVIRONMENT.md`

## 注意
- マイク許可は初回アクセス時に必要です。
- HTTPS配信時は混在コンテンツを避けるため、外部HTTP素材は使用しないでください。
