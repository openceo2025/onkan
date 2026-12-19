# 音程検出ラボ 画面・記録仕様

最終更新日: 2026-08-09
状態: T-603 (baseline lab) と T-605 (二段階・録音・WAV export) 実装済み。外部WAV replay (T-604の残り) は未実装。
URL: `https://<LAN IP>:8443/pitch-lab/`（`npm run dev:https` で自動的に有効化される）

## 1. 目的

音程検出を完成させるまで、ログイン、生徒選択、課題選択、ランダム出題、長いスクロールを通らずに、同じ手順を短時間で繰り返せる開発専用画面を提供する。

この画面は次を同時に満たす。

- 一度のユーザー操作でマイクを開始し、そのまま連続評価できる。
- C4からE5まで17半音を必ず下から上へ固定順で出題する。
- 第1段のattackと第2段のpitchを別々に表示・記録する。
- 期待音は採点器だけが知り、検出エンジンへは渡さない。
- 実機の失敗をJSONL、CSV、明示的に選択した場合だけWAVとして持ち出せる。
- 通常の生徒画面、本番API、ランタイム状態へ影響しない。

## 2. 現行導線から除去するもの

現行 `/` ではログイン、ダッシュボード、練習開始、下部の入力モニター、マイク開始を順に操作する。通常練習は自然音からランダム12問であり、検出器の17半音を同条件で比較する用途に向かない。

labでは次を使わない。

- デモログイン
- 先生／生徒API
- 課題
- 練習結果API
- ランダム出題
- 通常アプリの `app.js`
- サーバーへの生音声アップロード

ブラウザ仕様上、最初のマイク開始ボタンと権限許可は省略しない。

段階:

- T-603では現行noteonを測るbaseline labを作った。数値JSONL/CSVまでを対象にした。
- T-604で外部WAVを純粋PCM processorへ再生する。
- T-605でproduction AudioWorklet/Worker、二段階表示、明示録音、WAV exportを接続した（2026-08-10）。

## 3. 配置と静的配信

予定ファイル:

~~~text
pitch-lab/
  index.html
  styles.css
  core.js
  app.js
audio/
  onset-worklet.js
  pitch-worker.js
tests/
  pitch-lab.test.js
~~~

`pitch-lab/core.js` はDOM、MediaStream、AudioContextへ依存させず、Nodeテストから読み込める形にする。

公開条件:

- `server/server.js` のファイル単位allowlistへ必要ファイルだけを列挙する。
- `/pitch-lab` と `/pitch-lab/` だけを `pitch-lab/index.html` へ変換する。
- 判定式は `labEnabled = ONKAN_ENV !== "production" && parseBoolean(ONKAN_ENABLE_PITCH_LAB)` に固定する。
- `labEnabled` がtrueの場合だけ `/pitch-lab`、`/pitch-lab/`、`/pitch-lab/*` の明示allowlist資産を配信する。
- `audio/onset-worklet.js` と `audio/pitch-worker.js` は通常の `/` でも使うproduction資産として別allowlistに置き、labフラグで404にしない。
- `npm.cmd run dev:https` はこの環境変数を自動で有効にしてURLを表示する。
- `ONKAN_ENV=production` ではフラグ値にかかわらず `/pitch-lab`、`/pitch-lab/`、`/pitch-lab/*` をすべて404にする。通常検出に必要なWorklet/Workerだけは200で配信する。
- ディレクトリ全体の静的配信、catch-all、ファイルパスの直接結合は禁止する。

## 4. 画面レイアウト

ページ全体は `100dvh` に収め、通常操作でbodyを縦スクロールさせない。診断ログだけを内部スクロールにする。

### 4.1 上部固定バー

- `#lab-mic-toggle`: 「マイク開始」／「停止」
- `#lab-calibration-state`: 静音調整中、利用可能、再調整必要
- `#lab-input-device`: 入力デバイス名
- `#lab-secure-context`: HTTPS/secure context状態
- `#lab-capability-mode`: baseline legacy／full二段階／pitch-only fallbackと非対応理由
- `#lab-session-status`: 未開始、評価中、完了、保存済み
- `#lab-settings-toggle`: 条件設定を開く

### 4.2 中央: 出題

- `#lab-target-staff`: 五線譜
- `#lab-target-note`: lab用の期待音名。通常の生徒UIでは表示しない。
- `#lab-progress`: 例「18 / 51、2周目、C4」
- `#lab-instruction`: 「C4を1回弾いてください」
- `#lab-countdown`: タイミングモードだけに表示

### 4.3 中央: 二段階結果

attack card:

- 待機／検出
- `attack_id`
- attack時刻
- onset confidence
- RMS、SNR
- timing grade

pitch card:

- 解析中／accepted／ambiguous／clipped／out of range／timeout
- raw音名、通常利用のeffective音名、表示文字列
- 周波数、cent差
- candidate margin、octave margin
- attackから確定までの時間

attackが来た時点でカードを即時発光させる。pitch結果で同じカードを上書きせず、隣のカードへ後着表示する。

開始時に `window.AudioWorkletNode`、`audioContext.audioWorklet.addModule`、`window.Worker`、`window.MessageChannel` を確認し、`audio/onset-worklet.js` のload と Worker の `ready` 応答がそろったときだけ `capability_mode=two_stage_v1` にする。未対応またはload失敗時は、警告を常時表示して `legacy_pitch_only` に限定する。このfallbackではattack cardを「利用不可」とし、timing gradeとcanonical attackを生成せず、`timing_kpi_available=false` を記録する。通常練習はlegacy pitch判定だけで続行してよいが、正式timing KPIやL4合否へ混ぜない。

`comparable` は音程KPIの比較可否であり、オクターブ補正だけで決まる。timingが測れないことは音程KPIを無効にしないので、`legacy_pitch_only` でも補正0なら `comparable=true` のままにする。

昇順スイープには目標拍が無いため、`timing_grade` はどちらのモードでも生成しない。lab側のtiming KPIはattack時刻と `attack_to_pitch_ms`（attackからterminal pitchまでの実測遅延）である。

### 4.4 下部固定操作

- `#lab-retry`: 同じtrialへ診断用の追加takeを作る。既に確定したprimary takeを置換しない。
- `#lab-no-output`: timeout前でも明示的に無出力として確定。
- `#lab-invalid`: 弾き間違い、外部割り込みなどを集計対象外にする。理由を選ぶ。
- `#lab-undo`: commit前の現在takeに対する未保存操作だけを戻す。
- `#lab-next`: terminal pitchがなければ現在のprimary takeを `no_output` として確定して次へ進む。
- `#lab-save`: JSONL/CSV保存。
- `#lab-record-audio`: 既定OFF。ONにした後のtakeだけPCMを保持する。

キーボード操作:

- Space: 次へ
- R: 再試行
- N: 無出力
- X: 無効take
- U: 戻す

入力欄へフォーカス中はショートカットを無効にする。

### 4.5 折りたたみ診断

既定では閉じる。

- 波形
- FFT表示
- 上位候補、runner-up、octave competitor
- NSDF clarity
- 基音／奇数／偶数倍音、subharmonic evidence
- start/sustain gate
- state transition
- 直近イベントログ
- 現在のエンジンoptionとcalibration profile

診断表示の有無が判定コード、時計、結果へ影響しないこと。

## 5. 評価モード

### 5.1 Quick sweep

- MIDI 60〜76
- C4 → C#4 → … → E5
- C4→C#4→…→E5の17音sweepを3周する。
- 合計51primary trial。retryによりtake数は増えてよい。
- 初回の故障確認用

### 5.2 Full sweep

- MIDI 60〜76
- C4→C#4→…→E5の17音sweepを10周する。
- 合計170primary trial。retryによりtake数は増えてよい。
- 正式な音別評価用

### 5.3 Octave alternation

- C4/C5、C#4/C#5、D4/D5、D#4/D#5、E4/E5
- 各組10往復
- 同音名別オクターブの状態遷移とヒステリシス評価用

### 5.4 Noise-only

- silent、fan、conversation、impulse、TV/musicを条件から選ぶ
- 1条件あたり最低10分
- 期待pitchはなく、false attack、false accepted、再調整要求を測る

### 5.5 Retrigger

- 8分音符相当と16分音符相当
- クリック音はAudioContextで予定する
- attack recallとaccepted recallを別々に集計する

### 5.6 Timing

- 予定時刻に視覚cueまたはクリックを出す
- 人間の演奏誤差を含むゲームUX指標を記録する
- 検出器単体のattack誤差は、既知onsetのPCM replayで別集計する

### 5.7 Replay

- WAV + manifest、または外部corpus manifestを読み込む
- マイクと同じ検出コアを通す
- UI描画なしのbatch modeも持つ
- baseline/candidateの差分を同じtake IDで表示する

### 5.8 Calibration

`docs/PITCH_CALIBRATION_SPEC.md` のquick/full手順を実行し、同じ録音のholdoutで未校正／校正後を比較する。

### 5.9 Trialとtakeの規則

- `trial` は正式KPIの固定出題単位。quickは51、fullは170で変わらない。
- `take` は一回の演奏または待機結果。各trialに1件の `primary_take_id` と、0件以上のdiagnostic retry takeを持てる。
- 最初の非invalid takeをprimaryにする。
- `invalid` はtrialを消費せず、理由を記録して同じtrialを再発行する。
- `exact`、`octave_error`、`other_error`、`ambiguous`、`no_output`、`clipped`、`out_of_range` はprimary trialを消費し、正式KPIの分母へ入る。
- primary確定後のretryは元の結果を置換せず、`is_primary=false` の診断takeとして残す。
- undoは `commitTake()` 前の現在takeに対する未保存UI操作だけを戻せる。JSONLへtakeを追記した後はundo不可とし、保存済みprimary outcomeを変更・削除しない。必要な再確認はdiagnostic retryへ記録する。
- 各attackは250ms以内にterminal pitchを1件持つ。期限後の同じattackへのpitchは採点しない。

## 6. 出題とカンニング防止

`buildSequence(options)` はMIDI値だけから固定列を作る。既定seedや時刻に依存しない。

期待音を持ってよい場所:

- `pitch-lab/core.js` のtrial定義
- 結果照合
- 表示
- export

期待音を渡してはいけない場所:

- `OnkanPitchEngine`
- attack detector
- pitch candidate scorer
- calibration適用後の推論関数

calibrationモードでは特徴抽出の対象帯域を既知音周辺に限定してよいが、そのtakeを評価用holdoutへ再利用しない。通常評価では期待値による候補限定を禁止する。

## 7. DOM非依存core

最低限、次の関数をexportする。

~~~javascript
buildSequence(options)
classifyDetection(expectedNote, pitchEvent)
summarizeAttempts(attempts)
toJsonl(session)
toCsv(session)
validateSession(session)
~~~

`classifyDetection` の結果:

- `exact`
- `octave_error`
- `other_error`
- `ambiguous`
- `no_output`
- `clipped`
- `out_of_range`
- `invalid`

`octave_error` は音名文字列の一致だけで決めず、`abs(detected_midi - expected_midi) % 12 === 0` かつ差が0でない場合とする。

## 8. セッションデータ

JSONLの1行目はsession、以降はtake、最後はsummaryとする。

session例:

~~~json
{
  "record_type": "session",
  "schema_version": 1,
  "session_id": "20260809T103000Z-7f2a",
  "started_at": "2026-08-09T10:30:00.000Z",
  "engine_version": "git-commit-or-working-tree",
  "capability_mode": "full",
  "capability_checks": {
    "audio_worklet": true,
    "worker": true,
    "onset_module_loaded": true,
    "pitch_worker_loaded": true
  },
  "comparable": true,
  "non_comparable_reasons": [],
  "mode": "quick_sweep",
  "sequence": {"min_midi": 60, "max_midi": 76, "repeats": 3, "order": "ascending_sweeps"},
  "context": {
    "instrument": "electronic_piano",
    "timbre": "piano_1",
    "dynamics": "mf",
    "distance_m": 1,
    "environment": "quiet",
    "device_label": "user-entered-label"
  },
  "browser": {
    "user_agent": "...",
    "secure_context": true,
    "screen": {"width": 390, "height": 844, "dpr": 3}
  },
  "audio": {
    "sample_rate": 48000,
    "track_settings": {},
    "requested_constraints": {}
  },
  "tuning": {"octave": 0, "sensitivity": 50, "note_length": 25},
  "profile_id": null,
  "comparable": true
}
~~~

take例:

~~~json
{
  "record_type": "take",
  "session_id": "20260809T103000Z-7f2a",
  "trial_id": "trial-0018",
  "take_id": "take-0018",
  "trial_index": 18,
  "attempt_index": 1,
  "is_primary": true,
  "repeat": 2,
  "expected_note": "C4",
  "expected_midi": 60,
  "attack_id": "a-18",
  "attack_time_ms": 8512.3,
  "attack_display_time_ms": 8529.1,
  "pitch_time_ms": 8610.7,
  "pitch_latency_ms": 98.4,
  "raw_detected_note": "C5",
  "effective_detected_note": "C5",
  "display_detected_note": "C5",
  "detected_midi": 72,
  "frequency_hz": 523.7,
  "result": "octave_error",
  "reject_reason": null,
  "confidence": 0.88,
  "candidate_margin": 0.08,
  "octave_margin": 0.04,
  "rms": 0.031,
  "noise_floor": 0.0018,
  "clipping": false,
  "invalid_reason": null
}
~~~

必須集計:

- exact recall
- accepted accuracy
- coverage
- octave error rate
- other error rate
- ambiguous、no-output率
- false attack、false accepted / 分
- attack誤差 p50/p95/p99
- attack→pitch確定 p50/p95/p99
- duplicate率
- note、timbre、device、condition別confusion matrix
- worst group

Raw Chroma Accuracyは診断値として出せるが、オクターブを無視するため合格判定には使わない。

## 9. 音声保存とプライバシー

- 既定では数値ログだけを保持する。
- AudioWorkletは入力直後・検出filter適用前のmono Float32 PCMを短いring bufferへ保持し、同じpure processorがfilterを適用する。
- ユーザーが `録音する` を明示的にONにしたセッションだけ、発音前後を含むring bufferを永続化する。OFF時は過去bufferを直ちに破棄する。
- 回帰用exportはnative sample rateの32-bit IEEE-float WAVとする。codec遅延や波形変化が入るためMediaRecorderのWebM/Opusを正本にしない。
- 録音中は常時見える赤い表示を出す。
- 音声はブラウザ内に保持し、自動でAPIへ送らない。
- exportはWAVとJSONLを同じsession/take IDで結ぶ。
- 「この録音を削除」でIndexedDBとメモリから削除できる。
- repoの回帰fixtureへ入れる場合は、ユーザー同意、用途、ライセンス、個人音声の有無を確認する。

## 10. エラーと復帰

- secure contextでない: HTTPS URLを表示し、マイク開始を無効化する。
- permission denied: OS／ブラウザ別の再許可案内を表示する。
- input device lost: 現在takeをinvalidにし、再選択後に同じ音から再開する。
- AudioContext suspended: 画面内の再開ボタンを出す。
- calibration timeout: baselineへ進まず、静かな状態で再試行させる。
- clipping: takeを自動で `clipped` にし、距離調整を案内する。acceptedにしない。
- engine exception: 直近診断ログをexport可能にし、セッションを壊さず停止する。
- orientation change: セッションと現在takeを保持し、レイアウトだけ再計算する。

## 11. 自動テスト

### 11.1 T-603必須

`tests/pitch-lab.test.js`:

- quick/full列を17件ずつのsliceに分け、各sliceがMIDI 60〜76を欠落・重複なく昇順に持つ。
- quickは51primary trial、fullは170primary trialになる。diagnostic retryでtake総数が増えてもprimary数は変わらない。
- exact、octave、other、ambiguous、no-output、invalidを正しく分類する。
- invalidだけを分母から除く。
- octave補正が0以外なら `comparable=false` になる。
- JSONLを再読込して同じsummaryになる。
- CSV formula injectionを防ぐ。
- 期待音が検出器optionへ含まれない。

`tests/api.test.js`:

- lab有効時、labのHTML/CSS/core/appだけが200。
- lab無効時、全lab URLが404。
- `ONKAN_ENV=production` ではフラグ値にかかわらず `/pitch-lab`、`/pitch-lab/`、`/pitch-lab/*` が404。
- traversal、encoded traversal、`.certs`、`.git`、`server`、`data/runtime` は非200。
- Content-Typeが正しい。

ブラウザ手動確認:

- iOS SafariとAndroid Chromeでbodyスクロールなし。
- マイク開始後、全17音を追加のログインなしで完走できる。
- stop後にMediaStreamTrackとAudioContextが停止する。
- JSONL/CSVを端末へ保存できる。

### 11.2 T-604追加

- 同一の合成PCM／外部WAVをreplayすると、event JSONとsummaryが決定的に一致する。
- replayは期待音をprocessorへ渡さず、評価器だけが期待音を参照する。

### 11.3 T-605追加

- productionではlab URL群が404のまま、通常検出に必要なWorklet/Worker資産が200。
- canonical attackごとにterminal pitchがちょうど1件あり、期限後の遅着pitchを採点しない。
- attackごとにterminal pitchが `status=resolved` / `timeout` / `rejected` のいずれかでちょうど1件出る。締切を過ぎたattackはterminal無しで残らない。
- AudioWorklet／Worker未対応と各module load失敗では `legacy_pitch_only` になり、attack/timing gradeを生成せず `timing_kpi_available=false` になる。
- タブ非表示や描画停止でも音声イベントの時計が破綻しない。
- JSONL/CSVに加えて、明示操作した録音だけを16-bit PCM mono WAVとして端末へ保存できる。録音するのはfilterを通す前の生PCMで、リサンプルも正規化もしない。

## 12. 実装の分割

低 effort モデルは次の順に、各項目を別ターンで実装する。

1. T-603: `core.js` とNode単体テスト。DOMを作らない。— 完了
2. T-603: 静的HTML/CSSとfixture入力だけの画面。— 完了
3. T-603: server allowlistと環境フラグ、配信テスト。— 完了
4. T-603: 現行 `detector.js` のnoteon/retrigger/noteoff／frame購読を接続。— 完了
5. T-603: baselineマイクquick/full sweepとJSONL/CSV。— 完了
6. T-604: 外部WAVを純粋processorへ渡すreplay mode。
7. T-605: production AudioWorklet/Worker、canonical attack/pitch、通常画面とlabの二段階表示。— 完了
8. T-605: 明示録音、pre-filterの生PCMをWAVへ書き出すexport。— 完了
9. T-605: 自動fixture QA。— 完了（`tests/two-stage.test.js` と `tests/two-stage-browser.test.js`）
10. T-609: モバイル実機QA。

各段階で `npm.cmd test` を通し、後続機能を先取りしない。

## 13. 完了条件

- ログインなし、1回のマイク開始で評価を継続できる。
- 17半音の昇順評価と反復数が固定される。
- 期待値が検出器へ漏れない。
- attackとpitchが別表示・別記録になる。
- 無出力、無効、再試行、undoがデータを壊さない。
- 同一録音を同一検出コアへ再生できる。
- 本番配信と既存APIデータを汚さない。
- モバイルで主要操作のためのページスクロールが不要である。
