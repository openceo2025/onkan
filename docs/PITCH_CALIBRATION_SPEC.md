# 音程検出キャリブレーション仕様

最終更新日: 2026-08-12
状態: 設計確定。14章の実装順 1〜8 実装済み。残るは 9（実機before/afterレポート）で、これは T-609 の実機評価に含まれる
依存: 録音リプレイ、二段階attack/pitch、実録音baseline

実装状況（14章の番号に対応）:

| # | 内容 | 状態 |
|---|---|---|
| 1 | schema、validator、単体テスト | 2026-08-12 実装。`pitch-calibration.js`、`tests/calibration.test.js` |
| 2 | DOM非依存の特徴集計 | 2026-08-12 実装。`analyseEnvironment` / `analyseTake` / `summariseTakes` / `derive*Adjustments` |
| 3 | generic/baselineとcandidateのoffline比較 | 2026-08-12 実装。`comparePairedTakes` |
| 4 | environment calibration UI | 2026-08-14 実装。`createEnvironmentCalibrationRun` と `/pitch-lab/` の環境キャリブレーション画面 |
| 5 | quick instrument flow | 2026-08-14 実装。`createQuickInstrumentRun` と `/pitch-lab/` の音色キャリブレーション画面 |
| 6 | holdout採用判定 | 2026-08-12 実装。`evaluateAdoption` |
| 7 | IndexedDB保存、選択、削除、version失効 | 2026-08-12 実装。`createProfileStore` / `profileKey` / `createIndexedDbAdapter` / `detectProfileDrift` |
| 8 | full calibrationと音色切替 | 2026-08-14 実装。`createFullInstrumentRun` / `createHoldoutCollector` と `/pitch-lab/` の full・holdout・プロファイル管理 |
| 9 | 実機before/afterレポート | 未実装（T-609） |

実装順 1 の範囲で確定したこと:

- `pitch-calibration.js` はDOM・AudioContext・IndexedDBを知らない純粋関数だけで構成する。
- validatorは未知フィールドを黙って無視せず、禁止名が一つでもあればprofile全体を拒否する。無視すると、将来schemaを足したときに禁止フィールドが素通りする経路が生まれる。
- `toEngineOptions` は `generic → environment → timbre → absolute clamp` の順で engine options を作り、`applied` / `pending` / `clamped` を返す。`pending` は「schemaとしては妥当だが、まだエンジンへ反映していない調整」であり、黙って捨てない。捨てると、profileが効いていないのに効いているつもりの評価が回る。
- 現時点で実際にエンジンへ反映するのは `noise_floor_db` → `noiseFloorInitial`、`onset_snr_delta_db` → `noiseFactorStart`、`onset_flux_multiplier` → `attackFluxDb`、`minimum_observation_delta_ms` → `retriggerMinMs` の4つだけである。`harmonic_tolerance_scale`、`partial_weight_multipliers`、`noise_band_weight`、`vibrato_tracking_cents` は候補採点経路の変更を伴うので `pending` のままにしてある。閾値・係数の変更は再現する失敗fixtureとコーパス評価を先に用意してから行う、という T-606 以来の規則に従う。

実装順 2・3・6 の範囲で確定したこと:

- 特徴集計はエンジンを明示的に注入して使う。Node では `global.OnkanPitchEngine` が解決しない（各モジュールの `this` に載るため）ので、暗黙のフォールバックで空の profile を作らないよう `analyseEnvironment` / `analyseTake` は engine が無ければ例外にする。ブラウザでは `window` 経由で解決する。
- **`stationary_flux_p95` を調整値の駆動に使ってはならない。** 仕様 6.1 が求める記録項目なので測るが、総パワーで正規化した値なので静かな環境ほど大きく出る。48kHz 8秒の実測で 無音 0.577 に対し扇風機 0.336、空調ハム 0.397 だった。これで `onset_flux_multiplier` を決めると、無音のときに最も flux 閾値を締める逆向きの調整になる。`onset_flux_multiplier` は突発音の頻度（分あたりの impulse 数）から決める。
- 非定常さの正体は静音中のレベルの暴れ幅（p90 − p25）である。同じ実測で 無音 1.2 / 扇風機 2.0 / 空調ハム 2.6 / 打音 2.1 / 会話 18.7 dB となり、定常な環境は 3dB 以内、会話だけが大きく離れる。`onset_snr_delta_db` は 3dB を作用点、15dB で上限 +6dB に届く傾きにした。
- 帯域ウェイトは先に平均 1 へ正規化してから 1 度だけ clamp する。clamp してから正規化すると平均が 1 からずれ、帯域全体の重みが暗黙に上下する。
- 期待音は倍音位置の測定基準にだけ使い、測定値を期待音へ寄せない。C4 の take を C#4 の期待で測ると cent 中央値は 0 ではなく約 −100 になる。これをテストで固定しているので、将来「期待音へ寄せる」実装が入れば必ず落ちる。
- 期待音から 60 cent 以上ずれた take は `wrong_note_for_expected_fundamental` で落とし、その take から音色を学ばない。60 cent は調律の狂ったピアノ（実用上 50 cent 程度まで）を残しつつ隣の鍵（100 cent）を落とせる位置に置く。矯正はせず、落とすだけである。
- `comparePairedTakes` は同じ PCM と同じ environment profile を baseline と candidate へ流し、timbre profile だけを独立変数にする。期待音は検出器へ渡さず、PCM を流し終えたあとにしか突き合わせない。
- `evaluateAdoption` の quick は 8 件の安全 take で octave / other / false accepted が 0 のときだけ `session_provisional` を返し、`persistent` は常に false になる。persistent は 51 件以上かつ各音 3 件以上の holdout、take ID の非重複、p95 遅延 180ms 以内、baseline が当てていた take を誤りへ変えないこと、音ごとの worst group が悪化しないこと、coverage を accepted accuracy の低下で買っていないことをすべて満たしたときだけ `persistent_active` を返す。

実装順 7 の範囲で確定したこと:

- `createProfileStore({ adapter, keyValue, engineVersion })` が保存庫である。`adapter` は非同期 key-value で、ブラウザでは `createIndexedDbAdapter`、テストでは `createMemoryAdapter` を渡す。`keyValue` は active profile ID だけを持つ同期ストレージ（ブラウザでは `localStorage`）で、profile 本体は入れない。
- `save()` は environment profile を拒否する。live MediaStream にしか属さないものを永続化する経路を作らない。validator を通らない profile も保存しない。壊れた profile を後から選べてしまうと「なぜか補正が効いている」状態の原因が追えなくなる。
- **保存は有効化ではない。** `save()` した profile の `activated` は false のままで、`activate(profileId, adoption)` は `adoption.decision === "persistent_active"` のときだけ通る。`session_provisional` と `rejected` は例外になる。activation state は保存 JSON の自己申告ではなく、採用判定の結果だけが internal registry に入る。
- `select(context)` は一致しなければ `{ profile: null, status: "generic" }` と理由を返し、**別の profile で代用しない**。理由は `no_active_profile` / `active_profile_missing` / `not_activated` / `schema_version_changed` / `engine_version_changed` / `device_changed` / `sample_rate_changed` / `input_settings_changed` / `instrument_changed` / `timbre_changed` / `diagnostics_drift`。似た profile を当てて誤判定するより、補正なしで正しく鳴らないほうが原因を追える。
- `detectProfileDrift` は profile 自身が持つ MAD を尺度にする。固定の dB 幅で判定すると、ばらつきの大きい音色ほど誤って失効し、小さい音色ほど失効しなくなる。MAD が 0 の profile で無限大にならないよう床（0.05）を置く。
- `remove()` は profile と activation の両方を消し、`deactivate()` は profile を残したまま適用を止める（再実行できるようにするため）。`clearAll()` が全リセットである。
- IndexedDB 経路は structuredClone で値を複製するので、メモリ adapter のような参照共有が無い。同じ store 契約を偽 IndexedDB でも実行して配線を固定してある。

実装順 4 の範囲で確定したこと:

- 進行は `createEnvironmentCalibrationRun` が持つ。3秒の静音 + 2秒の室内音 = 5秒で、750ms では終わらせない。画面側は PCM を渡し、状態を読み、評価するだけである。
- **会話の検出に周期性を使ってはならない。** 扇風機のハムは `periodicity_p95` が 0.88 まで上がるので、周期性で判定すると正常な室内音を会話として弾き、普通の部屋で永久に再試行になる。判定は静音区間のレベルの暴れ幅（p90−p25）で行い、閾値 8dB は定常環境（1.2〜2.6dB）と会話（18.7dB）のあいだに置く。
- 有効な静音は収録全体（5秒）から数える。quiet 区間（3秒）だけで数えると hop の切り捨てで上限が 2997ms になり、「3秒以上」の条件に構造的に到達できない。
- 「false attack 候補を表示する」は、実際の attack 段をその静音へ流して件数をそのまま数える。別の近似式で数えると、画面の数字と本番の挙動がずれる。
- 適用は `detector.applyCalibration(options)` で行う。tuning（感度・音の長さ）と calibration はどちらも `noiseFactorStart` と `retriggerMinMs` を書くので、detector 側で合成順を `generic → environment` に固定し、tuning を動かしても calibration が消えないようにした。`stop()` で MediaStream が終わるときに calibration も破棄する（`track_ended` で失効する契約）。
- 画面は開発専用 lab（`/pitch-lab/`）に置く。通常画面へ入れるのは、採用判定まで通した profile を実機で確認できる T-609 以降にする。`pitch-calibration.js` は lab の allowlist に入れてあるので production では 404 のままである。
- 録音は full 二段階のときしか取れないので、`legacy_pitch_only` の端末では実行を断る。取れないまま数字を出すと嘘になる。

実装順 5 の範囲で確定したこと:

- 収録は 8 音 × 2 周 = 16 take。**pass ごとにまとめて 8 音を回す**（C4→C5 を 2 周）。同じ音を 2 回続けて弾かせると、2 回目の take が 1 回目の減衰を拾って `overlapping_notes` で落ちやすい。
- 1 周目を特徴抽出、2 周目を安全確認に使い、同じ take を兼用しない。兼用すると、学習に使った音で学習結果を検証することになり、必ず良く見える。take ID が交わっていないことを profile の `validation_evidence` と store の両方で検査する。
- 品質を満たさない take は profile へ入れず、その音のまま録り直させる。`pushTake` は step を消費しない。
- quick の結果は `session_provisional` にとどまり、`persistent` は必ず false になる。保存庫の `activate` も受け付けない。8 件では 99% 台の精度を推定できない。
- **`harmonic_tolerance_scale` をエンジンへ配線した。** これを繋ぐまで timbre profile で実際にエンジンへ届くのは `minimum_observation_delta_ms` だけで、quick flow が何も変えられず「調整しました」という表示が実質的に嘘になっていた。engine option `harmonicToleranceScale` の既定は 1.0 で、profile を当てない限り従来と完全に同じ挙動になる。倍音を探す幅だけを倍率で変え、倍音の位置・音名・受理音域は動かさない。位置を動かすと周波数→MIDI 変換を変えたのと同じになる。
- 既定 1.0 が no-op であることは、`npm run report:pitch` の出力が変更前とヘッダ 3 行以外バイト一致であることで確認した。合成4条件、二段階KPI、オクターブコーパス、T-607の雑音表がすべて一致している。
- まだ `pending` なのは `partial_weight_multipliers`、`noise_band_weight`、`vibrato_tracking_cents` の 3 つである。

実装順 8 の範囲で確定したこと:

- full は C4〜E5 の 17 半音を各 2 回、**特徴抽出だけ**に使う（34 take）。採否は別 run の holdout でしか決めない。`finish()` は `needsHoldout: true` / `persistent: false` を返す。
- **holdout は raw 音声を溜めずに集める。** take が届いた時点で baseline と candidate を両方走らせ、結果だけを残して PCM を捨てる。仕様 11 章が raw 音声の保持を lab の明示録音だけに限っているので、51 件を持ち回る設計にすると必ず破る。この設計なら snapshot を別セッションへ持ち越しても音声は残らない。
- 中断・再開は PCM を含まない snapshot で行う。sample rate family と強弱が違う snapshot は拒否する。sample rate が変わった収録を継ぎ足すと、倍音位置が bin 単位でずれた特徴が混ざる。
- holdout の snapshot は profile_id で縛る。別 profile の holdout を継ぎ足すと、比べていない profile を採用してしまう。
- calibration に使った take ID は holdout として受け付けない。同じ take ID の二重登録も弾く。
- 永続 active の条件は合計 51 件以上かつ各音 3 件以上。足りないうちは `holdout_not_ready` で必ず却下する。画面は不足している音を優先して出題する。均等に埋めないと各音 3 件の条件がいつまでも埋まらない。
- 音色を切り替えると profile key が変わり、前の音色の profile は当たらない（`timbre_changed` で generic へ戻る）。`getSettings()` が変わった場合も同様に `input_settings_changed` を返す。これが仕様 4.5 の「再調整を案内する」の実体である。
- 採用が決まって初めて `attachEvidence` で holdout の take ID を profile へ書き戻し、保存と有効化を行う。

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
