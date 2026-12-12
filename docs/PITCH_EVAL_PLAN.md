# 音程検出 評価・リリース判定計画

最終更新日: 2026-08-09
状態: 評価仕様確定、実機ゲート未完了

## 1. 目的

- C4〜E5の単音で、誤った音名、とくに別オクターブを回答として確定しないことを証明する。
- 第1段attackと第2段pitchを分け、精度、棄却、遅延、連打を定量化する。
- 小音量、減衰音、音色、家庭内ノイズ、端末差、ブラウザ差をworst groupまで確認する。
- 音色profileのOFF/ONを、同一PCM・同一environment profileのpaired評価で比較する。
- 合成音や直接PCMだけを根拠にせず、電子ピアノ→空気→モバイルマイクの経路を最終ゲートにする。

完成仕様は `docs/PITCH_DETECTION_COMPLETION_PLAN.md`、実機入力画面は `docs/PITCH_LAB_SPEC.md`、キャリブレーションは `docs/PITCH_CALIBRATION_SPEC.md` を参照する。

## 2. 評価で守る原則

- 評価時のオクターブ補正は0に固定する。
- 期待音を検出器へ渡さない。採点器だけが検出後に照合する。
- `invalid` だけを分母から除く。`ambiguous`、`no_output`、`clipped`、`out_of_range` は都合よく除外しない。
- 固定出題単位をprimary trialとし、最初の非invalid takeを正式結果にする。invalidだけ同じtrialを再発行し、primary確定後のretryは診断takeとして正式KPIを置換しない。
- calibration用takeとholdoutを分ける。音色profileの採用比較ではenvironment profileとPCMを固定し、音色profileだけを独立変数にする。
- 同じ録音、同じ分割、同じKPIでbefore/afterを比較する。
- 集計は全体平均だけでなく、音、音色、強弱、SNR、端末、ブラウザ、距離、環境ごとに出す。
- 実測していない条件を「対応」と表記しない。
- Raw Chroma Accuracyは診断専用とし、オクターブを無視するため合否に使わない。

## 3. 評価レベル

### L0: 単体回帰

現行コマンド:

~~~powershell
npm.cmd test
npm.cmd run report:pitch
~~~

2026-08-09時点で現在通っている項目:

- MPM + spectrumのオクターブ候補
- C3〜E3 / C6〜E6をC4〜E5へ折り返さない
- 17鍵の同梱WAV
- 60 / 90 / 120Hz相当の時間基準
- held中の短いオクターブ揺れ
- root / legacyエンジンのバイト一致

追加予定の必須項目:

- T-602: clipping中にacceptedを出さない
- T-602: raw/effective/display note、analysis range、raw/effective target-range flag、raw KPIとeffective通常回答
- T-604: 同じPCMの決定的全時系列replayとchunk-boundary invariance。出力は `pitch_observation` / `legacy_detection` でありcanonical attack/pitchは含めない
- T-605: attackがterminal pitchより先に出る — 2026-08-10 実装・自動テスト済み
- T-605: attackごとに250ms以内のterminal pitchがちょうど1件 — 2026-08-10 実装・自動テスト済み
- T-605: 描画FPSから独立したaudio timestamp — 2026-08-10 実装・自動テスト済み（rAFを一度も回さずに検出が進むことをテストで固定）
- T-605: 1打鍵につきattackがちょうど1回。持続音でも連打でも再発火しない
- T-605: 同じPCMならchunk境界（128/441/4096/不規則）を変えてもattack/pitchイベント列が一致する
- T-605: `npm run report:pitch` の Two-stage detection 表で orphaned attack 0、締切超過 0
- 境界直外B3/F5と半音境界を検査する。raw MIDI 59.49は範囲外、59.50はC4、76.499はE5、76.50は範囲外F5となり、`Math.round()` の半開区間と一致する

L0は退行防止であり、商用品質の証明ではない。

### L1: 決定的合成系列

全17音、16/44.1/48kHzについて固定seedで生成する。

- clean harmonic
- 第2倍音が基音より0/+6/+12/+18dB強い
- missing fundamental
- 奇数倍音優勢
- 偶数倍音優勢
- 下側subharmonic
- ピアノ弦の非整数倍音
- attack 2〜200ms、短い打鍵noise
- ±20/±40/±49cent
- 4〜7Hz vibrato
- 弱音、clip、白色／pink noise、50/60Hz hum、簡易残響
- 同音連打、半音移動、同音名別オクターブ移動
- silent、stationary noise、impulse negative

時間波形とスペクトルを別々に理想生成せず、同じPCMからすべての特徴を計算する。

### L2: 外部単音コーパス

採用順:

1. University of Iowa MIS: piano C4〜E5、pp/mf/ff。
2. NSynth: keyboard/organ/string/vocal等をinstrument単位で分割。
3. Salamander Grand Piano: velocity別。公式raw sampleは短3度間隔なので、実録音keyだけを評価するか、SFZで移調した派生音であることと変更内容を明記する。
4. TinySOL: 弦・管・アコーディオン等の一般化。
5. Philharmonia: raw再配布なしのローカル参考評価。

MAESTRO、MAPS、Good-Soundsは非商用条項のため、個別許諾なしに商品開発の評価へ使わない。

直接PCMはマイク・部屋・OS音声処理を通らないため、L3/L4の代替にしない。

### L3: Onkan実録音リプレイ

専用labで、電子ピアノ→空気→ブラウザマイクを通したWAVとJSONLを取得する。

- 発音前の静音を含める。
- input settings、sample rate、楽器、音色、距離、強弱、環境を記録する。
- 一つのPCMを状態機械全体へ再生する。
- 失敗録音を最小fixtureへ昇格する場合は、同意と権利を記録する。
- raw音声をサーバーへ自動送信しない。

### L4: ライブ実機

対応予定のiOS Safari、Android Chromeで `/pitch-lab/` を使い、表示、権限、AudioWorklet、Worker、端末側補正、CPU負荷を含む経路を確認する。

正式L4 timing評価は `capability_mode=full`、つまりAudioWorkletとWorkerのfeature detectionおよびmodule loadがすべて成功したsessionだけを対象にする。失敗時は明示警告付き `legacy_pitch_only` とし、attack、Excellent/Good等のtiming grade、canonical timing KPIを出さない。pitch-only結果は診断用に保存できるが `comparable=false` とし、L4合否へ混ぜない。

## 4. Outcome定義

各意図発音を次の一つへ分類する。

- `exact`: MIDI音が一致。
- `octave_error`: MIDI差が0でなく12の倍数。
- `other_error`: それ以外の誤ったaccepted。
- `ambiguous`: 候補差不足で安全棄却。
- `no_output`: attackから `pitch_decision_deadline_ms=250` 以内にaccepted/rejected pitchがないため、deadlineで `timeout` terminal resultになった。
- `clipped`: clippingにより無効化。
- `out_of_range`: raw候補が105〜1500Hzのanalysis range外。raw/effectiveがC4〜E5のtarget range外かどうかは別flagへ記録する。
- `invalid`: ユーザーの弾き間違い、外乱、操作ミス。理由必須。

noise-onlyでは意図発音がないため、attackとacceptedの個数を時間で割る。

各attackは250ms以内にterminal pitchをちょうど1件持つ。deadline時のtimeoutはlatency 250msとして分布へ含める。terminal後に到着した同じ `attack_id` の結果は無視する。前attackが未terminalのまま新attackが来た場合は、前attackをその時点で受理再評価し、条件不足なら `superseded_by_attack` でrejectしてから新attackを開く。

## 5. KPIの式

- exact recall = exact / 有効な意図発音数
- accepted accuracy = exact / (exact + octave_error + other_error)
- coverage = (exact + octave_error + other_error) / 有効な意図発音数
- octave error rate = octave_error / 有効な意図発音数
- other error rate = other_error / 有効な意図発音数
- ambiguous rate = ambiguous / 有効な意図発音数
- no-output rate = no_output / 有効な意図発音数
- duplicate rate = 余分なaccepted / 有効な意図発音数
- false attack/min = 意図発音なしのattack / 評価分数
- false accepted/min = 意図発音なしのaccepted pitch / 評価分数

false attack は**環境を分けて数える**。`attack` は「いま音が鳴った」だけを言う段であり、部屋で実際に鳴った音に反応するのは仕様どおりの動作である。実測では、静かな部屋の無音3分を2台同時に録ると、片方に出たattack 24件のうち22件がもう1台にも同じずれで出た（偶然の一致は3.3件）。約7回/分は部屋そのものの物音であって、検出器が作り出したものではない。

- **合成negativeコーパス（無音・定常雑音・短い衝撃音）**: 意図発音が存在しないことが定義から保証されるので、false attack をそのまま合否に使う。
- **実機の録音（部屋・生活雑音）**: false attack は記録する。ただし合否には使わない。同じ部屋を2台以上で同時に録れる場合は、他の端末にも同時刻に出たものを `corroborated`、片方にしか出ないものを `device_only` として内訳を必ず添える。`device_only` だけが端末側の現象であり、改善の対象はここである。内訳は `node scripts/measure_false_attacks.js <wav> <wav> ...` が出す（1本目を軸にし、ずれは一致が最大になる位置から求める）。実機で合否に使うのは false accepted の方とする。

attack:

- onset precision / recall / F1を±50ms、±30ms、±20msで出す。
- ground-truth onsetとattack eventを時刻順の1対1で対応付ける。window内のmatch数を最大化し、同数なら総絶対時刻差を最小化する単調matchingを使う。
- 一つのground truthとeventは最大1回だけ使う。未対応eventはfalse positive、未対応ground truthはfalse negativeとする。
- signed errorとabsolute errorのp50/p95/p99を出す。
- AudioWorklet内のattack時刻と画面エフェクト表示時刻を分ける。

pitch:

- attackからaccepted/rejectedまでのp50/p95/p99。
- timeoutは250msとしてlatency分布へ含める。
- cent error分布。
- MIDI差ヒストグラム。
- note/timbre/device別confusion matrix。

## 6. 自動コーパス合格基準

C4〜E5の必須ピアノ群:

- exact recall `>= 99.5%`
- accepted accuracy `>= 99.9%`
- coverage `>= 99%`
- octave error: 0件
- clipping accepted: 0件
- 範囲外折り返し: 0件
- onset F1 `>= 99%` at ±50ms
- onset F1 `>= 98%` at ±20ms
- attack timestamp absolute error `p95 <= 20ms`
- attack→pitch確定 `p95 <= 180ms`
- duplicate rate `<= 0.1%`

拡張音色は音色ごとに同じ値を満たしたものだけ対応対象へ加える。平均で不合格音色を隠さない。

## 7. ライブ実機合格基準

- supported条件のexact recall `>= 99%`
- 各音・各端末・各対応音色のexact recall `>= 95%`
- accepted accuracy `>= 99.5%`
- octave error rate `<= 0.1%`
- 同じ端末・音色・条件で再現するoctave error: 0件
- other error rate `<= 0.5%`
- ambiguous rate `<= 3%`
- no-output rate `<= 2%`
- false attack: 合成negativeコーパスで `<= 0.1回/分`。実機の部屋では記録のみとし、合否に使わない（理由と内訳の取り方は5章）。`device_only` の割合が端末間で大きく違う場合は端末の問題として別に扱う。
- false accepted: 合成negativeコーパスと静かな部屋の無音で `<= 0.05回/分`。生活雑音（会話・テレビ・台所音が常時ある部屋）は記録のみとし、合否に使わない（2026-09-26 決定。かなりうるさくした実録音で 0.3〜0.6回/分を許容とした）。
- captured PCM onset→attack effect schedule `p95 <= 50ms`
- attack→pitch確定 `p95 <= 180ms`（締切は 250ms、答えが出かけている打鍵に限り 300ms まで延ばす）
- 8分音符のattack/accepted recall `>= 95%`
- 16分音符のattack/accepted recall `>= 90%`
- clipping accepted: 0件

サンプル数が少ない率だけで判断しない。octave errorについては必須自動コーパスで0件を要求し、実機で1件でも再現した条件は未解決に戻す。

### 7.1 ライブ時刻の測定方法

- AudioWorkletの各PCM blockは `AudioContext.currentTime` 系のaudio timeを持つ。
- セッション開始と終了で複数回 `performance.now() - audioTimeMs` のanchorを取得し、線形補間してperformance timeへ変換する。
- 開始／終了anchorから求めたclock driftが2msを超えるsessionはlatency KPIをinvalidにする。
- PCM内ground-truth onsetは、保存したpre-filter PCMをofflineで注釈し、そのsample indexをaudio timeへ変換する。
- UI側はattack callback受信時刻と、effectを設定した次の `requestAnimationFrame` callback時刻を別々に保存する。これは実paintそのものではなく「effect schedule」のKPIである。
- 物理的な鍵盤打鍵から実画面発光までを主張する場合は、音と画面を同時記録する高速度カメラまたは専用loopback rigを使い、captured-PCM KPIと混ぜない。

## 8. 実機マトリクス

### 8.1 最初の短時間確認

- 現在のモバイル1台
- 電子ピアノの主Piano音色
- 中音量
- 1m
- 静音
- C4〜E5の17半音を昇順で各3回
- C4/C5、D4/D5を各10往復
- silence 5分

### 8.2 正式ピアノマトリクス

| 軸 | 必須条件 |
|---|---|
| 端末 | iPhone/iOS Safari 2世代、Android/Chrome 2世代 |
| 楽器 | 電子ピアノ最低2機種。可能ならアコースティックピアノ1台 |
| 音色 | 各機種の主Piano音色。Strings/Harp/Organは別対応判定 |
| 強さ | 弱・中・強 |
| 距離 | 0.5m、1m、2m |
| 環境 | 静音、扇風機、通常会話 |
| 奏法 | 単発、長い減衰、8分連打、16分連打、別オクターブ交互 |
| environment profile | 同じlive streamで取得した同一profileをOFF/ON両経路へ固定適用 |
| timbre profile | OFF、ONを同一録音でpaired比較する唯一の独立変数 |
| 音 | C4〜E5の17半音を昇順 |

全直積を初回から人手で行わない。自動コーパスで不合格なbuildは実機へ進めない。実機はrisk-basedに広げ、最終release matrixでは各supported群の最低反復数を満たす。

### 8.3 拡張音色

- 電子ピアノ Strings
- Harp
- Organ
- NSynthのkeyboard/organ/string/vocal群
- TinySOLの各楽器
- 声、管、弦は音域と奏法を別仕様にする

「全音色」は有限の合格リストとして管理する。未知音色を無条件に対応扱いしない。

## 9. 反復数

- quick sweep: 17音 × 3回。
- full sweep: 17音 × 10回。
- 自動必須コーパス: 各音・各主要条件20take以上。
- octave stress: 対象ペア各100遷移以上。
- silence/noise: 条件ごと最低10分、release候補は合計60分以上。
- calibration比較: calibration用takeと別に各音5take以上のholdout。

0.1%以下を統計的に主張する場合、少数の実機takeだけに依存せず、大規模自動コーパスとゼロ再現条件を合わせて判断する。

## 10. 実施手順

1. build ID、commit、dirty状態を記録する。
2. octave補正を0にする。非0ならsessionを `non_comparable` にする。
3. 端末、ブラウザ、楽器、音色、距離、強弱、環境を入力する。
4. マイク開始後、environment calibrationを完了し、そのprofile IDとsettingsを固定する。
5. noise-onlyを必要時間記録する。
6. quickまたはfull sweepをC4からE5へ昇順実施する。
7. 無出力、弾き間違い、外乱を専用ボタンで記録する。
8. JSONL/CSVを保存する。
9. 明示的な同意がある場合だけWAVを保存する。
10. 同じWAVをbaseline/candidateへ再生する。
11. 音色profileを評価する場合、baseline=`generic + 固定environment`、candidate=`generic + 同じ固定environment + timbre` とし、calibrationに使っていない同一holdout PCMへ適用する。environment profile自体のablationは別レポートにし、音色profile採用gateへ混ぜない。
12. aggregateとworst groupを出す。

## 11. 必須記録項目

session:

- schema version、session ID、日時、engine/build ID
- dirty状態
- user agent、OS、ブラウザ、画面、DPR、secure context
- `capability_mode`（`full` / `legacy_pitch_only`）、AudioWorklet/Worker feature detection、各module load結果
- sample rate、requested constraints、`track.getSettings()`
- 楽器、音色、強弱、距離、環境、奏法
- 感度、音長、raw octave補正
- environment profile ID、timbre profile ID、profile ON/OFF
- corpus source、license、checksum

take:

- expected note/MIDI、順番、反復
- attack ID、音声時刻、表示時刻
- pitch確定時刻、確定遅延
- raw/display detected note、周波数、cent差
- outcome、reject reason
- confidence、periodicity、spectral confidence
- candidate margin、octave margin、runner-up
- RMS、noise floor、start/sustain gate
- clipping、retrigger、ambiguous frame数
- invalid reason

## 12. 失敗時の切り分け

| 症状 | 最初に見る証拠 | 禁止する短絡対応 |
|---|---|---|
| C4をC5とする | raw候補、octave competitor、倍音比、入力設定、時系列 | `octaveShift=-1` で合格 |
| 小音量だけ無出力 | SNR、noise floor、attack miss、pitch reject | 音名marginまで一緒に緩める |
| 雑音へ反応 | false attackかpitch acceptedか、flux、periodicity | 音量閾値だけを一律に上げる |
| 長い音が切れる | sustain gate、dropout長、noteoff | onset閾値を緩める |
| 同音連打を落とす | attack recall、retrigger state、release ratio | duplicate抑止を外す |
| Stringsで遅い | attack envelope、pitch latency、profile互換性 | Piano profileを無条件適用 |
| clipping | clip ratio、距離、AGC | acceptedを許す |

## 13. レポート

予定コマンド:

~~~powershell
npm.cmd run eval:pitch -- --corpus synthetic
npm.cmd run eval:pitch -- --corpus external
npm.cmd run eval:pitch -- --corpus recordings
npm.cmd run eval:pitch:compare -- --baseline <report> --candidate <report>
~~~

実装までは現行 `npm.cmd run report:pitch` を使う。このスクリプトは日付だけのファイル名を使うため、同日のbefore/after比較へ使う場合は手動で別名保存し、T-604以降はtimestamp + engine ID + dirty marker形式へ移行する。

保存先:

~~~text
reports/pitch/
  <timestamp>-<engine-id>/
    summary.json
    summary.md
    attempts.jsonl
    confusion.csv
    groups.csv
    provenance.json
~~~

raw外部音源や個人録音をreport directoryへコピーしない。manifestからローカルパスとchecksumで参照する。

## 14. リリース判定

次をすべて満たしたときだけ、対象範囲について音程検出完成とする。

- L0〜L4が同一release candidateで合格。
- オクターブ補正0。
- 必須自動コーパスのoctave error 0件。
- 実機で再現するoctave error 0件。
- 二段階attack/pitch KPI合格。
- noise、連打、clipping KPI合格。
- calibration holdoutがbaselineを悪化させない。
- 対応端末、楽器、音色、環境が文書化される。
- 不合格条件を対応対象から明示的に除外する。

それまでは「合成回帰合格」「特定実機で評価中」など、証拠の範囲だけを表記する。
