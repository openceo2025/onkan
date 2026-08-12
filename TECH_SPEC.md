# Onkan Web Service 技術仕様書

ドキュメント版: v0.1
作成日: 2026-02-22
対象リリース: MVP（無料公開）〜将来の有料化

> **現行性に関する注意（2026-08-09）**
> この文書の曲ゲーム、単純FFT、8192点解析、単一のタイミング／音高判定に関する記述は初期MVP構想であり、現行ルート実装または次期音程検出仕様の正本ではない。現行実装は `AGENTS.md`、音程検出の次期仕様は `docs/PITCH_DETECTION_COMPLETION_PLAN.md`、評価は `docs/PITCH_EVAL_PLAN.md` を参照する。今後、この文書を根拠に旧フローゲームや単純ピーク検出を追加しない。

## 1. 目的
- スマホ利用を前提とした音感トレーニング/音楽ゲーム Web サービスを定義する。
- 曲選択、譜面スクロール、リアルタイム判定、視覚フィードバック、結果保存までを最小機能で提供する。
- 将来の有料コンテンツ化を見据え、API/データ構造を先に拡張可能な形で固定する。

## 2. スコープ
- 本仕様に含む:
  - API
  - データ構造
  - 画面遷移
  - 判定仕様（タイミング/音高）
- 本仕様に含まない:
  - 決済画面の詳細UI
  - 高度な不正検知（後続フェーズ）
  - ネイティブアプリ化

## 3. システム構成
- フロントエンド:
  - `index.html` + JS/CSS（現行構成をベース）
  - スマホ向け UI（縦画面優先）
  - PWA 対応（後続）
- バックエンド:
  - REST API（`/api/v1`）
  - セッション管理、スコア保存、ランキング、コンテンツ権限制御
- データストア:
  - RDB（例: PostgreSQL）
  - 分析イベント保管（将来）
- CDN/配信:
  - 独自ドメイン + HTTPS 必須

## 4. API 仕様

### 4.1 共通
- Base URL: `/api/v1`
- Content-Type: `application/json; charset=utf-8`
- 認証:
  - MVP: 匿名デバイスID（`X-Device-Id`）
  - 将来: JWT Bearer（ログインユーザー）
- 時刻: ISO-8601 UTC
- エラーフォーマット:

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "song_id is required",
    "details": {
      "field": "song_id"
    }
  }
}
```

### 4.2 エンドポイント一覧（MVP）

#### GET `/health`
- 用途: 死活監視
- 200 例:

```json
{ "status": "ok", "time": "2026-02-22T08:00:00Z" }
```

#### GET `/songs`
- 用途: 曲一覧取得
- Query:
  - `difficulty`（任意, `easy|normal|hard`）
  - `free_only`（任意, `true|false`）
- 200 例:

```json
{
  "songs": [
    {
      "song_id": "song_001",
      "title": "Menuet in G Major",
      "composer": "J.S. Bach",
      "difficulty": "easy",
      "bpm": 96,
      "duration_sec": 72,
      "is_free": true
    }
  ]
}
```

#### GET `/songs/{song_id}`
- 用途: 曲詳細取得
- 200 例:

```json
{
  "song_id": "song_001",
  "title": "Menuet in G Major",
  "composer": "J.S. Bach",
  "license_type": "PUBLIC_DOMAIN",
  "audio_preview_url": "https://cdn.example.com/audio/song_001_preview.mp3",
  "chart_id": "chart_001_v1",
  "bpm": 96,
  "time_signature": "4/4",
  "difficulty": "easy",
  "is_free": true
}
```

#### GET `/songs/{song_id}/chart`
- 用途: 譜面データ取得
- 200 例:

```json
{
  "chart_id": "chart_001_v1",
  "song_id": "song_001",
  "offset_ms": 1200,
  "lane_count": 1,
  "notes": [
    {
      "note_id": "n0001",
      "time_ms": 1600,
      "duration_ms": 0,
      "pitch": "C4",
      "allow_deviation_cents": 35
    }
  ],
  "judge_windows_ms": {
    "perfect": 70,
    "great": 120,
    "good": 180
  }
}
```

#### POST `/sessions`
- 用途: 演奏セッション開始
- Request:

```json
{
  "song_id": "song_001",
  "chart_id": "chart_001_v1",
  "client": {
    "platform": "ios_safari",
    "app_version": "0.1.0"
  },
  "calibration": {
    "latency_ms": 80
  }
}
```

- 201 例:

```json
{
  "session_id": "sess_abc123",
  "started_at": "2026-02-22T08:00:00Z"
}
```

#### POST `/sessions/{session_id}/events`
- 用途: プレイ中イベントのバッチ送信（任意）
- Request:

```json
{
  "events": [
    {
      "event_type": "hit",
      "time_ms": 1610,
      "note_id": "n0001",
      "detected_pitch": "C4",
      "timing_error_ms": 10,
      "pitch_error_cents": 7,
      "judgement": "perfect"
    }
  ]
}
```

- 202 例:

```json
{ "accepted": 1 }
```

#### POST `/sessions/{session_id}/result`
- 用途: 最終結果保存
- Request:

```json
{
  "score": 984000,
  "max_combo": 132,
  "counts": {
    "perfect": 120,
    "great": 10,
    "good": 2,
    "miss": 1
  },
  "accuracy": 0.962,
  "clear": true
}
```

- 201 例:

```json
{
  "result_id": "res_001",
  "rank": "S",
  "best_score_updated": true
}
```

#### GET `/leaderboards/{song_id}`
- 用途: ランキング取得
- Query: `period=daily|weekly|all`
- 200 例:

```json
{
  "song_id": "song_001",
  "period": "weekly",
  "entries": [
    { "rank": 1, "user_name": "PianistA", "score": 995000 }
  ]
}
```

### 4.3 将来追加 API（有料化）
- GET `/me/entitlements`
- GET `/me/subscription`
- POST `/billing/checkout-session`
- POST `/billing/webhook`

## 5. データ構造

### 5.1 Song
| field | type | required | note |
|---|---|---|---|
| song_id | string | yes | 一意ID |
| title | string | yes | 表示名 |
| composer | string | yes | 作曲者 |
| difficulty | enum | yes | `easy/normal/hard` |
| bpm | integer | yes | BPM |
| duration_sec | integer | yes | 曲長 |
| is_free | boolean | yes | 無料フラグ |
| license_type | enum | yes | `PUBLIC_DOMAIN/CC0/LICENSED` |
| chart_id | string | yes | 使用譜面ID |

### 5.2 Chart
| field | type | required | note |
|---|---|---|---|
| chart_id | string | yes | 一意ID |
| song_id | string | yes | 紐づく曲 |
| offset_ms | integer | yes | 再生開始オフセット |
| lane_count | integer | yes | MVPは1 |
| notes | Note[] | yes | 音符列 |
| judge_windows_ms | object | yes | 判定窓 |

### 5.3 Note
| field | type | required | note |
|---|---|---|---|
| note_id | string | yes | 一意ID |
| time_ms | integer | yes | 出現タイミング |
| duration_ms | integer | yes | 0で単音 |
| pitch | string | yes | 例: `C4` |
| allow_deviation_cents | integer | yes | 音高許容幅 |

### 5.4 PlaySession
| field | type | required | note |
|---|---|---|---|
| session_id | string | yes | 一意ID |
| user_id | string/null | no | 未ログイン許容 |
| song_id | string | yes | 対象曲 |
| chart_id | string | yes | 対象譜面 |
| started_at | datetime | yes | 開始時刻 |
| latency_ms | integer | yes | 補正値 |
| status | enum | yes | `active/finished/aborted` |

### 5.5 Result
| field | type | required | note |
|---|---|---|---|
| result_id | string | yes | 一意ID |
| session_id | string | yes | セッション参照 |
| score | integer | yes | 最終スコア |
| max_combo | integer | yes | 最大コンボ |
| perfect | integer | yes | 判定数 |
| great | integer | yes | 判定数 |
| good | integer | yes | 判定数 |
| miss | integer | yes | 判定数 |
| accuracy | number | yes | 0.0-1.0 |
| clear | boolean | yes | クリア可否 |
| rank | enum | yes | `C/B/A/S/SS` |

### 5.6 Entitlement（将来）
| field | type | required | note |
|---|---|---|---|
| user_id | string | yes | ユーザーID |
| content_id | string | yes | 曲/パックID |
| access_type | enum | yes | `free/purchased/subscription` |
| valid_until | datetime/null | no | 期限 |

## 6. 画面遷移仕様（スマホ）

### 6.1 画面一覧
- `S0` ランディング/開始
- `S1` マイク許可案内
- `S2` 曲選択
- `S3` プレイ前キャリブレーション
- `S4` プレイ画面（流れる音符）
- `S5` リザルト
- `S6` 設定

### 6.2 遷移
- `S0 -> S1`: 「はじめる」タップ
- `S1 -> S2`: マイク許可成功
- `S1 -> S1`: マイク拒否（再案内）
- `S2 -> S3`: 曲を選択
- `S3 -> S4`: キャリブレーション完了またはスキップ
- `S4 -> S5`: 曲終了 or 中断
- `S5 -> S2`: 別の曲へ
- `S5 -> S4`: リトライ
- `S* -> S6`: 設定導線

### 6.3 画面要件
- S1:
  - マイク利用目的を明示
  - 拒否時の再許可手順リンク
- S2:
  - 無料曲のみ表示（初期）
  - 難易度フィルタ
- S4:
  - 上部: 曲名/進行バー/スコア
  - 中央: 流れる音符と判定ライン
  - 下部: リアルタイム判定（Perfect等）とコンボ
  - バックグラウンドで音高検出と判定
- S5:
  - スコア、判定内訳、最大コンボ、ベスト更新表示

## 7. 判定仕様

### 7.1 入力処理
- サンプリング:
  - `AnalyserNode` + FFT（現実装は `fftSize=8192`）
- 推定:
  - フレームごとに周波数ピーク検出
  - ノイズしきい値（動的）を超える場合のみ有効
- マッピング:
  - ピッチ -> 音名（C4〜E5をMVP対象）

### 7.2 タイミング判定
- 各ノートに対し `timing_error_ms = detected_time - note_time`
- 判定窓（初期値）:
  - `Perfect`: `|error| <= 70ms`
  - `Great`: `|error| <= 120ms`
  - `Good`: `|error| <= 180ms`
  - `Miss`: 上記以外

### 7.3 音高判定
- 各ノートに対し `pitch_error_cents` を算出
- 判定条件:
  - `|pitch_error_cents| <= allow_deviation_cents` を音高一致とする
  - MVP初期値: `allow_deviation_cents = 35`
- 総合判定:
  - タイミング一致かつ音高一致で `Perfect/Great/Good`
  - 片方でも不一致なら1段階降格
  - 大きく外れた場合は `Miss`

### 7.4 スコア計算
- 基本点:
  - `Perfect=1000`, `Great=700`, `Good=400`, `Miss=0`
- コンボ係数:
  - `combo_multiplier = 1 + min(combo, 100) * 0.002`
- ノート得点:
  - `note_score = base * combo_multiplier`
- 最終スコア:
  - `sum(note_score)` を 1,000,000 基準に正規化

### 7.5 視覚フィードバック
- 判定文字:
  - Perfect=青, Great=緑, Good=黄, Miss=赤
- ノート表示:
  - 正解: ノート発光 + コンボ増加
  - ミス: ノートを赤表示して消去
- レイテンシ補正:
  - 端末ごと `latency_ms` を保持し次回反映

## 8. 非機能要件
- パフォーマンス:
  - スマホ60fps目標（最低30fps）
  - 判定遅延体感 100ms 以内
- 可用性:
  - API 99.9%（目標）
- セキュリティ:
  - HTTPS 強制
  - API rate limit
  - 入力バリデーション
- プライバシー:
  - 生音声はサーバー送信しない（MVP）
  - 送信は判定結果/統計データのみ

## 9. リリース段階
- Phase 1（MVP無料）:
  - 曲選択、プレイ、判定、結果、保存
- Phase 2（運用改善）:
  - ランキング、分析、誤判定改善
- Phase 3（有料化）:
  - 有料曲パック、サブスク、権限制御

## 10. 実装上の補足（現行コード連携）
- 既存 `eq.js` の FFT/閾値更新ロジックを判定エンジンの基盤として利用する。
- 既存 `score.js` の五線譜表示は、MVPでは「流れるノートUI」へ段階的に置き換える。
- 既存 `training.js` は単音練習モードとして残し、ゲームモードと並行提供する。
## Legacy Original App
- `legacy/original/` contains the restored first committed app from commit `8a8d570`.
- It is served by the same static server as the current app.
- Current app URL: `/`
- Original app URL: `/legacy/original/`
- Original app files: `index.html`, `styles.css`, `eq.js`, `piano.js`, `score.js`, `training.js`, `wav/*.wav`.
