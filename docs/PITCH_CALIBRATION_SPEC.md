# 音程検出キャリブレーション仕様

最終更新日: 2026-08-09
状態: 設計確定、未実装
依存: 録音リプレイ、二段階attack/pitch、実録音baseline

## 1. 目的

固定アルゴリズムだけでは吸収しきれない、次の環境差を最後に補う。

- 部屋と端末のノイズ
- マイクの周波数特性
- 端末側に残るecho cancellation、noise suppression、AGC
- 楽器、電子ピアノ音色ごとの倍音包絡
- attack、decay、sustainの差
- ピアノ弦の非調和性
- 声や持続楽器のビブラート幅
- ユーザーが通常出す音量とSNR

キャリブレーションは「80点の共通検出器を100点へ近づける」最終層である。実録音コーパスで固定アルゴリズムを十分に改善する前に、端末ごとの補正へ逃げない。

## 2. 絶対に変えてはいけないもの

プロファイルschemaと適用コードの両方で、次を禁止する。

- A4基準周波数の変更
- 周波数全体への倍率
- centの一括加算
- MIDI番号の加減算
- `C5をC4として扱う` などの変換表
- octave shift
- min/max MIDIの変更
- 期待音へ近い候補を優先する処理
- calibrationに使った同じtakeによる合格判定

手動のオクターブ補正は別機能として残せるが、raw判定後の決定的な±12半音変換に限定する。補正値はcalibration profileへ入れず、正式KPIは常にrawで採点し、補正0以外のセッションは `comparable=false` とする。通常練習の回答だけはユーザーが明示した補正後のeffective MIDIを使える。

## 3. 二種類の調整を分離する

### 3.1 Environment calibration

セッションごとに短時間実行する。

対象:

- 無音時noise floor
- 周波数帯別の定常ノイズ
- false attackを防ぐSNRとenergy-rise threshold
- 端末の実際の `MediaStreamTrack.getSettings()`

保存期間:

- 現在のlive MediaStreamだけ。メモリ内に保持し、IndexedDBへ永続化しない。
- 同じtrackを維持した画面遷移中だけ再利用できる。track停止、page reload、`devicechange`、sample rateまたは音声処理設定の変更で必ず破棄する。
- 新しい `getUserMedia()` 呼び出しでは同じ入力deviceでも再実行する。

### 3.2 Instrument/timbre profile

ユーザーが既知のドレミを演奏して作る。

対象:

- 正規化した倍音包絡
- 奇数／偶数倍音比
- spectral slope
- inharmonicity
- attack/decay/sustain分布
- 通常RMS/SNR
- 安定音のcent分散
- vibrato depth/rate
- 必要な観測時間

保存期間:

- version付きでIndexedDBへ保存する。
- instrumentとtimbreを別キーにする。
- profileと入力設定の互換性が低い場合はgeneric baselineへ戻す。

環境noise floorと楽器timbreを一つのプロファイルへ混ぜない。部屋を変えただけで楽器プロファイルを作り直す設計にしない。

## 4. ユーザーフロー

### 4.1 開始前

表示するもの:

- 所要時間
- 周囲を静かにする案内
- マイクとの距離を途中で変えない案内
- 単音だけを弾き、ペダルを使わない案内
- 電子ピアノの音色名入力
- Piano / Strings / Harp / Organ / Voice / Other
- 入力音声は端末内で処理し、自動送信しない説明

### 4.2 Environment calibration

1. 3秒間、何も鳴らさない。
2. 2秒間、普段どおりの室内音を保つ。
3. 突発音や会話が入った場合は自動で再試行する。
4. noise floor、帯域別noise、false attack候補を表示する。

750msだけで終えず、最低5秒のうち有効な静音区間を3秒以上取得する。

### 4.3 Quick instrument calibration

固定順:

1. C4
2. D4
3. E4
4. F4
5. G4
6. A4
7. B4
8. C5

各音2回。1回目を特徴抽出、2回目をquick safety checkへ使い、同一takeを兼用しない。8件だけでは99%台の精度を推定できないため、quick profileは現在セッション限定の `provisional` とし、永続activeにしない。

画面には五線譜、音名、鍵盤位置を表示してよい。これはcalibration専用であり、通常の検出評価では期待音をエンジンへ渡さない。

### 4.4 Full instrument calibration

labまたは問題が残る環境で使う。

- C4〜E5の17半音を各2回、特徴抽出用に収録する
- 別runまたは以後の練習から、各音3回以上、合計51件以上のprimary holdoutを蓄積する
- holdoutが揃うまではcandidateまたはsession限定provisionalであり、永続activeにしない
- 可能なら弱・中・強を別runにする
- 音色を切り替えたら別profileを作る

声楽では、無理な音域を歌わせない。対応音域の拡張はcalibrationではなく製品仕様変更として扱う。

### 4.5 完了

- generic baselineとcalibrated candidateのholdout比較を表示する。
- quickでは「このセッションで試す」だけを許可する。persistent activationはfull holdoutと自動corpus安全性を通過した場合だけ有効にする。
- 不合格なら、原因候補と再試行を表示し、generic baselineを維持する。
- ユーザーはいつでもprofileを無効化、再実行、削除できる。

## 5. takeの品質判定

期待音が既知でも、期待音へ検出結果を矯正しない。takeは特徴抽出前に次を確認する。

- clippingしていない。
- attack前の静音が十分ある。
- SNRが最低値を上回る。
- 単音の周期性が一定時間続く。
- 期待基音付近またはその倍音列に説明可能な証拠がある。
- 複数音や外部音の重なりが強くない。

失敗したtakeはprofileへ入れず、「音が大きすぎます」「もう少し近づけてください」「別の音が重なりました」など理由別に再試行する。

期待音そのものを候補採点の加点には使わない。calibration専用の特徴抽出では、既知基音 `f0` に対する `n × f0` 近傍の倍音測定に使ってよい。

## 6. 収集する特徴

音量はdBまたはlog値で扱い、端末間で生振幅を直接比較しない。

### 6.1 Environment

- broadband noise floor: p25 / p50 / p90
- 低／中／高帯域のnoise power
- stationary spectral flux分布
- 無音中のperiodicity分布
- impulse count
- 実際のsample rate
- requested constraints
- `track.getSettings()`

### 6.2 Attack

- attack前noiseに対するSNR
- log-RMS rise
- energy derivative
- spectral flux
- attackから安定周期までの時間
- peakまでの時間
- onset候補の二重発火間隔

### 6.3 Timbre

- 第1〜第8部分音のlog power ratio
- odd/even ratio
- spectral slope
- missing fundamental傾向
- 各部分音のcent offset
- inharmonicity係数の頑健推定
- attack、decay、sustainの時間分布

### 6.4 Pitch stability

- 安定区間のcent median
- cent MAD
- vibrato depth p50/p95
- vibrato rate
- pitch dropout長

基準音高のずれを学習しない。cent medianは品質診断と許容幅の評価に使い、周波数の補正には使わない。

## 7. プロファイルschema

### 7.1 入力識別子

`sample_rate_family` は次の純粋関数で作る。

- 44100、48000、88200、96000Hzはそれぞれ `hz_44100`、`hz_48000`、`hz_88200`、`hz_96000`。
- それ以外の有限な正の整数値は `hz_other_<整数sample_rate>`。
- 値なし、非整数、0以下はprofile作成を拒否する。近いrateへ丸めて再利用しない。

`input_device_fingerprint` はpermission取得後のorigin-scoped `deviceId` と、`sample_rate_family`、`channelCount`、`echoCancellation`、`noiseSuppression`、`autoGainControl` をキー順固定JSONにし、originごとにIndexedDBへ作る128-bit random saltを前置してWeb Crypto SHA-256で求め、`sha256:<lowercase hex>` とする。raw `deviceId`、device label、saltはprofile exportへ含めない。`deviceId` が空なら `ephemeral:<session_id>` とし、profileは現在のMediaStream以外で再利用不可にする。

### 7.2 Environment profile

~~~json
{
  "schema_version": 1,
  "profile_id": "env-20260809-a31c",
  "engine_version": "git-commit-or-build-id",
  "created_at": "2026-08-09T10:20:00.000Z",
  "kind": "environment",
  "session_id": "session-20260809-43be",
  "lifetime": "media_stream",
  "input_device_fingerprint": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "sample_rate_family": "hz_48000",
  "input_settings": {
    "sample_rate": 48000,
    "channel_count": 1,
    "echo_cancellation": false,
    "noise_suppression": false,
    "auto_gain_control": false
  },
  "features": {
    "broadband_noise_db_p25": -67.2,
    "broadband_noise_db_p50": -63.8,
    "broadband_noise_db_p90": -58.1,
    "noise_band_power": [0.18, 0.47, 0.35],
    "stationary_flux_p95": 0.014,
    "periodicity_p95": 0.21,
    "impulse_count": 0,
    "valid_silence_ms": 3420
  },
  "environment_adjustments": {
    "noise_floor_db": -67.2,
    "onset_snr_delta_db": 10.0,
    "onset_flux_multiplier": 1.08,
    "noise_band_weight": [0.9, 1.2, 0.9]
  },
  "expires_on": ["track_ended", "page_unload", "devicechange", "input_settings_change"]
}
~~~

`session_id`、fingerprint、実際のsettingsが現在のlive streamと一致する場合だけ適用する。environment profileをimportまたは永続activeにしてはならない。

### 7.3 Instrument/timbre profile

例:

~~~json
{
  "schema_version": 1,
  "profile_id": "profile-20260809-7f2a",
  "engine_version": "git-commit-or-build-id",
  "created_at": "2026-08-09T10:30:00.000Z",
  "kind": "instrument_timbre",
  "instrument": "electronic_piano",
  "timbre": "piano_1",
  "input_compatibility": {
    "input_device_fingerprint": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "sample_rate_family": "hz_48000",
    "channel_count": 1,
    "echo_cancellation": false,
    "noise_suppression": false,
    "auto_gain_control": false
  },
  "features": {
    "harmonic_log_ratio_median": [0, -0.7, -1.2, -1.8, -2.1, -2.5, -2.9, -3.2],
    "harmonic_log_ratio_mad": [0.1, 0.2, 0.2, 0.3, 0.3, 0.4, 0.4, 0.5],
    "odd_even_ratio_median": 0.83,
    "spectral_slope_median": -1.7,
    "inharmonicity_median": 0.0003,
    "attack_ms_p50": 18,
    "attack_ms_p95": 42,
    "decay_ms_p50": 760,
    "stable_cents_mad": 5.2,
    "vibrato_depth_cents_p95": 0
  },
  "timbre_adjustments": {
    "harmonic_tolerance_scale": 1.08,
    "partial_weight_multipliers": [1.0, 1.08, 0.96, 1.04, 1.0, 0.94, 0.92, 0.9],
    "minimum_observation_delta_ms": 12,
    "vibrato_tracking_cents": 0
  },
  "validation_evidence": {
    "calibration_take_ids": [],
    "holdout_take_ids": [],
    "baseline_report_id": "report-before",
    "candidate_report_id": "report-after"
  }
}
~~~

schema validatorは未知フィールドを無視せず拒否する。特に次の名前または同等の値があれば不正profileとする。

- `octave`
- `octave_shift`
- `midi_shift`
- `frequency_multiplier`
- `reference_hz`
- `note_mapping`
- `min_midi`
- `max_midi`

`accepted` や `active` をimport JSONの自己申告値として受け取らない。activation stateはvalidatorと評価器がreport ID、take分離、再計算KPIから導出し、別の内部registryへ保存する。

## 8. 適用方法

generic detectorの判定をprofileで全面置換しない。適用可能な調整をallowlist化する。

責務:

- environment profileが絶対noise floor、attack SNR delta、attack flux倍率、noise帯域ウェイトを所有する。
- timbre profileは部分音の期待比と分散、harmonic tolerance、部分音weight倍率、最小観測時間delta、vibrato追跡幅だけを所有する。
- 合成順は `generic → environment → timbre → absolute clamp` とする。
- timbre profileは絶対SNR/flux thresholdを持たず、environment profileは倍音モデルを持たない。

schema version 1の初期安全範囲:

| 調整値 | 所有 | 許容範囲 |
|---|---|---:|
| `noise_floor_db` | environment | -120〜-10dBFS |
| `onset_snr_delta_db` | environment | generic比 -3〜+6dB、最終値6〜30dB |
| `onset_flux_multiplier` | environment | 0.8〜1.5 |
| `noise_band_weight` | environment | 各帯域0.5〜2.0、適用前に正規化 |
| `harmonic_tolerance_scale` | timbre | 0.85〜1.25 |
| `partial_weight_multiplier` | timbre | 各部分音0.7〜1.3、適用後に正規化 |
| `minimum_observation_delta_ms` | timbre | -20〜+60ms、最終値60〜180ms |
| `vibrato_tracking_cents` | timbre | 0〜40 cent |

`pitch_decision_deadline_ms=250`、octave margin、MIDI境界はprofileで変更できない。上記範囲を変える場合はschema versionを上げ、許容範囲全体を自動コーパスで再評価する。

禁止:

- 候補周波数の移動
- MIDI変換の変更
- octave候補への固定bias
- 受理範囲の変更
- 正解ラベルによる推論時加点

profile適用後もgeneric証拠をログへ残し、baselineとcandidateの差を説明できるようにする。

## 9. 採用判定

同一PCMと同一environment profileをbaseline/candidateへ流し、calibrationに使わなかったholdoutだけで比較する。baselineは `generic + environment`、candidateは `generic + 同じenvironment + timbre` とし、timbre profileだけを独立変数にする。

個人の少数holdoutから99.5%等の母比率を主張しない。商品KPIは、多数の外部／保存済みprofileを含むT-608自動corpusとT-609実機マトリクスで判定する。個人profileの採用判定は、既にcorpusで安全性を確認したbounded adjustmentの中で悪化を防ぐためのpaired gateである。

quick provisionalの必要条件:

- 8件のsafety takeでoctave error、other pitch error、false accepted、clipping acceptedが0。
- generic baselineがacceptedしたtakeをcandidateが誤りへ変えない。
- 現在セッションを終了したらinactiveになる。

persistent activationの必要条件:

- calibrationと重ならないprimary holdoutが各音3件以上、合計51件以上ある。
- 使用したadjustment範囲が自動corpusで事前合格している。

- octave errorが増えない。
- other pitch errorが増えない。
- false acceptedが増えない。
- clipping acceptedは0。
- exact recallが改善する、またはbaselineが既に合格値なら同等を維持する。
- worst note / worst conditionが悪化しない。
- p95 pitch latencyが180msを超えない。

- paired holdoutのexact数がbaseline以上である。
- coverageを増やすためにaccepted accuracyを下げない。

条件を一つでも満たさないprofileは保存してもactiveにしない。51件は個人profileの安全gateであり、99%台の統計的証明ではない。

## 10. Profileの選択と失効

profile key:

~~~text
engine_schema_version
input_device_fingerprint
instrument
timbre
sample_rate_family
~~~

environment profileはこの永続profile keyを使わず、`session_id + input_device_fingerprint + sample_rate_family + input settings` の完全一致だけでlive streamへ結び付ける。

次の場合はinactiveにする。

- engine schemaが変わった。
- 入力デバイスが変わった。
- sample rateが大きく変わった。
- 端末音声処理設定が変わった。
- ユーザーが音色変更を選んだ。
- runtime diagnosticsがprofile分布から大きく外れた。

自動的に別profileへ切り替えて誤判定するより、genericへ戻して再調整を案内する。

## 11. 保存とプライバシー

- profileはIndexedDBへ保存する。
- `localStorage` にはactive profile IDだけを保存できる。
- raw音声はprofile本体へ埋め込まない。
- raw音声の保存はlabの明示録音だけにする。
- profile exportには個人名、メール、端末の永続識別子を入れない。
- profile削除と全リセットを常に提供する。
- サーバー同期は別の同意・プライバシー設計ができるまで実装しない。

## 12. 自動評価

外部単音データでは、instrument単位の分割を優先する。フレーム単位や同じ録音の切り分けによるtrain/holdout leakを禁止する。

評価単位:

- generic baseline
- calibration takeで作ったprofile
- 同じinstrument/timbreのholdout
- 別velocity holdout
- 別note holdout
- 未知timbre
- noise条件

必須レポート:

- before/after exact recall
- accepted accuracy
- coverage
- octave/other error
- ambiguous/no-output
- false attack/accepted
- attack/pitch latency
- note/timbre/condition別worst group
- profileが変更したallowlist値

## 13. テスト

単体:

- schema round-trip。
- environment schema、sample-rate分類、salt付きfingerprintを決定的に検証する。raw device IDとsaltがexportへ出ない。
- 新しいMediaStream、track終了、devicechange、input settings変更でenvironment profileが失効する。
- 禁止フィールドを拒否する。
- NaN、Infinity、負の時間、極端な閾値を拒否する。
- engine version不一致でinactiveになる。
- profileが周波数→MIDI変換を変えない。
- holdout IDがcalibration IDと重なればレポートを無効にする。
- 不合格profileはactiveにならない。
- 削除後にgenericへ戻る。

統合:

- 8音quick flowを完走できる。
- full flowは17音×2 calibration takeを固定順で作り、別runまたは後続利用から各音3件以上のholdoutを集める。
- 途中中断から同じ音で再開できる。
- 音色切替で別profileになる。
- `getSettings()` 変更で再調整案内が出る。
- 同一environment profileと同一PCMを固定し、timbre profileだけOFF/ONして比較できる。

実機:

- 同じ電子ピアノ音色でbefore/afterをpaired比較する。
- Piano / Strings / Harp / Organを別profileとして評価する。
- 弱・中・強、距離、家庭ノイズで悪化がない。
- calibration用演奏を正式スコアへ混ぜない。

## 14. 実装順

低 effort モデルは次を別々の変更として実装する。

1. schema、validator、単体テスト。
2. DOM非依存の特徴集計。
3. generic/baselineとcandidateのoffline比較。
4. environment calibration UI。
5. quick instrument flow。
6. holdout採用判定。
7. IndexedDB保存、選択、削除、version失効。
8. full calibrationと音色切替。
9. 実機before/afterレポート。

どの段階でも、オクターブ補正や周波数倍率を追加して合格させない。

## 15. 完了条件

- ユーザーがいつでも実行、再実行、無効化、削除できる。
- 周波数やオクターブを動かすフィールドが存在しない。
- 環境と楽器／音色プロファイルが分離される。
- calibration takeとholdoutが分離される。
- profileはholdoutで改善が証明された場合だけactiveになる。
- 未知または不整合なprofileではgeneric detectorへ安全に戻る。
- calibrationなしの共通検出器自体が先に商品KPIへ近づいている。
