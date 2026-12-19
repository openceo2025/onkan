# 音程検出機能 完成仕様・実装計画

最終更新日: 2026-08-12
状態: T-601〜T-607 完了。T-608（キャリブレーション）、T-609（実機リリースゲート）が未実装
対象: 単音の立ち上がり検出、C4〜E5 の音程判定、雑音抑制、利用環境キャリブレーション

## 1. この文書の位置づけ

この文書を、Onkan の音程検出機能を商品レベルへ到達させるための正本とする。

- 実機評価の手順と集計方法は `docs/PITCH_EVAL_PLAN.md` を正本とする。
- 専用評価画面は `docs/PITCH_LAB_SPEC.md` を正本とする。
- キャリブレーションは `docs/PITCH_CALIBRATION_SPEC.md` を正本とする。
- 実装順と状態は `tasks.json` を正本とする。
- この文書に「計画」「予定」と書かれた機能は、現行実装済みとは扱わない。

## 2. 最初に固定する判断

音程検出の完成は、特定端末でオクターブ補正を `-1` にすることでも、合成波テストだけを100%にすることでもない。

完成までの順序を次に固定する。

1. 実際の失敗を録音・数値ログとして再現可能にする。
2. 同じ音声を変更前後の同じ検出コードへ入力し、KPI差を自動比較できるようにする。
3. 「音が鳴った瞬間」と「音程が確定した瞬間」を別イベントにする。
4. 実録音に基づいてオクターブ判定と無音／雑音判定を改善する。
5. 固定アルゴリズムを十分に高めた後で、環境・音色プロファイルによるキャリブレーションを加える。
6. 外部コーパス、録音リプレイ、モバイル実機の全ゲートを通して初めて完成とする。

禁止事項:

- 再現 fixture を追加せずに閾値だけを変更しない。
- 低い音へ常に寄せる、または高い音へ常に寄せる補正でオクターブ問題を隠さない。
- 評価時に期待音を検出器へ渡さない。
- オクターブ補正が0以外の結果を正式KPIへ混ぜない。
- キャリブレーションで基準周波数、半音境界、MIDI番号、受理音域、オクターブを移動しない。
- 合成音、直接入力した音源、1台の実機だけで「商用品質」と表記しない。

## 3. 完成の対象範囲

### 3.1 最初の商品リリースで保証する範囲

- 単音。和音、伴奏が重なる演奏、複数人の同時発音は対象外。
- 音域は現行と同じ C4〜E5（MIDI 60〜76）の17半音。
- 入力はsecure context上のブラウザマイク。本番はHTTPS、開発は対応UAのlocalhost/loopbackまたはHTTPSを使う。
- 主対象はアコースティックピアノと電子ピアノの Piano 系音色。
- 電子ピアノの Strings、Harp、Organ は「拡張音色」として別集計し、合格した音色だけを対応対象に加える。
- 声楽、管楽器、弦楽器は将来の対応層とし、データが揃うまで一括して「全楽器対応」とは表記しない。
- ピッチ基準は A4=440Hz、最も近い半音への `Math.round()` を維持する。各MIDI音の区間は概ね -50 cent以上、+50 cent未満である。

### 3.2 対象外だが、安全に扱うもの

- 和音や音域外音は、範囲内の別音へ折り返さず `ambiguous` または `out_of_range` として棄却する。
- クリッピング中は診断表示だけでなく回答確定を禁止する。
- 音楽、テレビ、会話などの中に対象音高が含まれる場合、単音検出器だけで「ユーザーの意図」を完全には識別できない。定常雑音や短い衝撃音は抑制するが、別のピアノ音を意図音と区別することは保証しない。
- 部屋で実際に鳴った物音に第1段の `attack` が反応することは、抑制対象ではなく仕様どおりの動作である。静かな部屋でも物音は毎分数回ある（2台同時録音の実測で約7回/分）。**`attack` は「いま音が鳴った」しか言わない段なので、ここを無音室基準で締めると弱い打鍵と連打を落とすだけになる。** 実機の部屋で保証するのは「意図しない音が**答えにならない**こと」であり、KPI も false accepted 側で見る（PITCH_EVAL_PLAN 5章・7章）。

## 4. 2026-08-09 時点の現行実装

### 4.1 できていること

- `pitch-engine.js` は4096サンプルの MPM/NSDF 候補と、同じ長さのFFTによる倍音証拠を組み合わせる。
- 基音、奇数／偶数倍音、下側サブハーモニック、候補間 margin、octave margin を別々に採点する。
- 探索は105〜1500Hz、製品の受理音域は MIDI 60〜76で、範囲外音を受理範囲へ折り返さない。範囲外音は音名を保ったまま `out_of_range` として観測でき、回答にはならない。
- 750msの静音校正と、公称8秒窓の適応ノイズフロアがある。ただし履歴上限480点のため、90/120Hzで毎frame処理される場合の実効窓は約5.3/4秒になる。
- `silent → pending → held`、音変更、noteoff、同音再トリガーはミリ秒で管理される。
- `detector.js` には感度、音の長さ、最終段のオクターブ補正があり、設定を `localStorage` に保存する。
- ルート版と `legacy/original/` は同じエンジンコピーを使い、バイト一致テストがある。
- 既存の2026-07-19合成レポートでは、clean、第二倍音優勢、quiet 条件の exact recall は100%、基音がほぼない条件は94.9% exact、5.1% safe rejection、octave error は0だった。
- T-602完了時点（2026-08-09）で追加済み:
  - クリッピング中は新規 `noteon`、音変更、`retrigger`、回答イベントを出さない。frameの `rejectReason` は `clipped` になる。
  - `raw_note` / `raw_midi`、`effective_note` / `effective_midi`、`display_note` を分けて出す。analysis range（105〜1500Hz）と受理音域のフラグ `rawInTargetRange` / `effectiveInTargetRange` を分離した。
  - `detector.js` に `onEvent(callback)`（`noteon` / `retrigger` / `noteoff`）と、既定100ms間隔へ間引いた `onFrame(callback)` を追加した。`setDiagnostics` で候補内訳と各gateの通過可否を出せる。
  - 回答経路のゲートは `detector.js` の `isAnswerable` に一本化し、`app.js` の固定margin二重判定を削除した。
- 2026-08-09 に `npm.cmd test` を実行し、27件すべて合格した。`npm.cmd run report:pitch` の出力はT-602の変更前と一致し、pitch係数の退行がないことを確認した。

### 4.2 まだできていないこと

- 実機で1オクターブ高くなる音声を保存し、同じPCMで再現する仕組みがない。
- 音程確定より前に出る独立した高速 `attack` はない。外部イベントは `noteon` / `retrigger` / `noteoff` だけである。
- 分析は `requestAnimationFrame` から呼ばれるため、描画と音声判定のスケジューリングが分離されていない。
- 4096サンプル窓の音程確定時刻を、音の物理的な立ち上がり時刻としても使っている。
- 現行の「キャリブレーション」は起動時の短いノイズフロア推定であり、音色・倍音構造・立ち上がり・ビブラートを学習する機能ではない。
- 合成レポートは単一フレーム中心で、ブラウザと同じ状態遷移を録音全体に対して再生していない。
- 現行合成レポートは時間波形へnoiseを加える一方で理想スペクトルを別生成しており、同一PCMから両方を求めていない。
- 時間波形用とスペクトル用のAnalyserNodeも順番に別読出しするため、attack中に厳密な同一PCM窓とは限らない。
- 実機結果、入力設定、候補スコア、runner-up、オクターブ競合を一つの評価ファイルへ出力できない。診断は `onFrame` で購読できるが、ファイルへ保存する画面はT-603まで存在しない。

### 4.3 実機の1オクターブ高い症状について

現時点で原因を断定しない。候補は次のとおりである。

- 電子ピアノ音色で基音より第2倍音が強く、MPMの半周期候補が優勢になる。
- 端末側のノイズ抑制、AGC、マイク周波数特性で基音が弱くなる。
- 発音直後の過渡成分と4096サンプル窓内の発音前無音が混ざる。
- FFTビン幅、固定倍音許容幅、ピアノ弦の非調和性により、真の基音側の倍音証拠が低くなる。
- NSDF候補を短いlag、つまり高周波側から走査し、先頭10候補で打ち切るため、倍音の強い音色で真の低い基音候補が候補集合から弱くなる。
- 最初に誤ったオクターブで `held` へ入った後、オクターブ変更ヒステリシスが正しい候補への復帰も遅らせる。
- 音色固有の倍音比に対して、固定の `PARTIAL_WEIGHTS` とスコア係数が適合しない。

必要な証拠は、発音前を含むPCM、期待音、入力設定、時系列の候補スコア、各倍音特徴、状態遷移である。この証拠なしに係数を推測で変更しない。

## 5. 二段階検出の完成仕様

### 5.1 概念

~~~
MediaStream
  ├─ 短窓・音声クロック経路 ─→ attack detector ─→ attack event
  └─ 発音位置にそろえた長窓 ─→ pitch candidates
                                      ├─ accepted ─→ pitch event
                                      └─ rejected ─→ ambiguous / noise / clipped

attack event + pitch event
  └─ attack_id で結合 ─→ タイミング判定と音程判定を別々に表示・記録
~~~

### 5.2 第1段: attack

目的は「マイクへ音が到達した瞬間」を、音名確定より先に検出することである。

- AudioWorklet の短い hop を第一候補とする。
- 小さい時間窓から log-RMS、立ち上がり比、短時間エネルギー差、必要なら spectral flux を計算する。
- 定常的な扇風機音や持続音では繰り返し attack を出さない。
- attack は音名を持たない。期待音も参照しない。
- attackごとに単調増加する `attack_id` を発行する。
- 時刻は描画フレーム時刻ではなく、AudioContext の音声時刻を基準にする。
- UIは attack を受けた時点で即時の中立エフェクト、またはタイミング評価を表示できる。
- クリッピングでも診断用 attack は記録してよいが、得点対象にはしない。

ブラウザ、OS、マイクのバッファを含む物理入力から表示までを常に1桁msにする保証は現実的ではない。目標を次に分ける。

- PCMが処理可能になってからの内部 attack 検出誤差: p95 10ms以下。
- 既知onset付き録音の attack timestamp 絶対誤差: p95 20ms以下。
- captured PCM onsetからattack effectを次の描画frameへscheduleするまで: p95 50ms以下。物理打鍵から実paintまでは高速度カメラ等の別測定とする。

### 5.3 第2段: pitch

目的は、attack後に十分な周期を観測し、誤った音を推測せず正確な音程を確定することである。

- 現行4096サンプルの MPM + spectrum を出発点とする。
- attack位置を基準にした複数窓の候補推移を使い、単一フレームだけで決めない。
- `f/2`、`f`、`2f` を対称に比較する。低い方を常に優先しない。
- 基音が弱い音では、奇数次を含む倍音列と周期証拠が揃うときだけ missing fundamental を受理する。
- 候補差が不足する場合は `ambiguous` とする。本番練習では同じ出題を継続するが、評価labでは失敗outcomeとして固定primary trialを消費する。
- clipping、音域外、信頼不足はそれぞれ別の reject reason にする。
- `pitch_decision_deadline_ms` はattackから250msとする。各attackはdeadlineまでにacceptedまたはrejectedのterminal pitchをちょうど1件出す。
- deadline時に未確定なら `timeout` でrejectedとし、latencyは250msとして集計する。同じattackへの遅着pitchは無視する。
- pitch判定のin-flight contextは常に最大1件とする。新しいattackを受けた時点で前attackが未terminalなら、そのattackまでに集めた窓だけで受理条件を再評価し、満たさなければ `superseded_by_attack` で即時rejectしてから新contextを開く。
- pitch窓はattackのPCM sample indexに固定し、次attackのsample index以降を前attackへ混ぜない。同音連打もこの規則で別attackへ決定的に分離する。
- `raw_note` は補正前の推定、`effective_note` はユーザーが明示的に選んだ手動オクターブ補正をraw MIDIへ加えた音、`display_note` は表示文字列とする。
- 音響推定のanalysis rangeは105〜1500Hz、製品のtarget rangeはC4〜E5として分離する。証拠が十分でanalysis range内ならraw pitchを確定し、`raw_in_target_range` と `effective_in_target_range` を別々に持つ。
- 正式KPIは常に `raw_note` / raw MIDIを期待音と比較し、補正が0以外のsessionは `comparable=false` とする。通常練習の回答だけは、補正0ならraw、ユーザーが補正を明示した場合だけeffective MIDIを使う。effective MIDIがtarget range外なら回答イベントを出さない。
- 手動補正はraw推定後の決定的な±12半音変換であり、候補探索、confidence、octave margin、calibration、raw KPIを変えない。範囲外raw候補を自動で折り返さない。

### 5.4 イベント契約

最終canonical eventは `calibration`、`attack`、`pitch`、`noteoff`、`error` とする。既存 `onDetection(callback)` は後方互換のため残す。全canonical eventを受ける `onEvent(callback)` と、間引いた診断用 `onFrame(callback)` を追加する。

- T-602では現行の `noteon`、`retrigger`、`noteoff` とframeを観測可能にするだけで、未実装のattackを捏造しない。
- T-605でcanonical v1へ移行し、accepted pitchからlegacy `noteon` / `retrigger` を一度だけ派生させる。
- 同音再発音は新しい `attack_id` とpitchを持つ。canonical eventに独立した `retrigger` typeは作らない。
- `noteoff` は最後の `attack_id`、raw/effective note、`audio_time_ms` を持つ。
- `calibration` は `started`、`ready`、`failed`、`needs_recalibration` を持つ。
- callback例外は検出を停止させず、`error` または診断ログへ隔離する。

attack例:

~~~json
{
  "schema_version": 1,
  "type": "attack",
  "attack_id": "a-42",
  "audio_time_ms": 1532.67,
  "emitted_time_ms": 1540.21,
  "onset_confidence": 0.94,
  "rms": 0.031,
  "snr_db": 18.4,
  "clipping": false
}
~~~

pitch例:

~~~json
{
  "schema_version": 1,
  "type": "pitch",
  "attack_id": "a-42",
  "status": "accepted",
  "reject_reason": null,
  "raw_midi": 60,
  "raw_note": "C4",
  "effective_midi": 60,
  "effective_note": "C4",
  "display_note": "C4",
  "raw_in_target_range": true,
  "effective_in_target_range": true,
  "frequency_hz": 261.9,
  "cents_from_raw_note": 1.8,
  "confirmed_time_ms": 1621.4,
  "latency_from_attack_ms": 88.73,
  "confidence": 0.91,
  "candidate_margin": 0.12,
  "octave_margin": 0.15,
  "octave_shift": 0,
  "profile_id": null
}
~~~

reject時の `status` は `rejected`、`reject_reason` は次のいずれかとする。

- `ambiguous`
- `noise`
- `clipped`
- `out_of_range`
- `timeout`
- `superseded_by_attack`

すべての時間フィールドは同じ時計へ正規化する。タイミング得点には `confirmed_time_ms` ではなく `audio_time_ms` を使う。terminal pitch後の同じ `attack_id` を再採点しない。

### 5.5 UIでの採点

- attack受信時: 予定時刻がある曲／timing modeでは Excellent / Good / Late / Early を確定し、通常の読譜問題では即時エフェクトと反応時刻だけを確定する。
- pitch accepted時: 音程の Correct / Wrong を別表示する。通常練習では補正0ならraw MIDI、明示補正中だけeffective MIDIを回答へ使い、評価labでは常にraw MIDIを採点する。
- pitch rejected時: 通常の読譜問題では「判定保留」「入力大」「音域外」を表示し、問題を消費せず再試行可能にする。評価labではprimary trialを消費してKPI分母へ含め、追加retryは診断takeとして別記録する。
- 一つの `attack_id` は一度だけ得点へ反映する。
- 同音連打は新しい `attack_id` を持つ。
- タイミングと音程を一つのラベルへ潰さず、保存結果にも両方を残す。

## 6. 音程アルゴリズムの改善方針

### 6.1 先に行う構造整理

ブラウザ入力と判定ロジックを分け、ライブと録音リプレイが同じコードを通るようにする。

推奨責務:

- `pitch-engine.js`: DOMと画面を知らない純粋な候補計算、状態追跡、イベント生成。
- `detector.js`: MediaStream、AudioContext、AudioWorklet、描画側への橋渡し。
- `scripts/run_pitch_corpus.js`: WAVをフレーム列へ変換し、同じ純粋コアへ渡す。
- `pitch-lab/core.js`: 期待値との照合、集計、export。期待値を検出器へ渡さない。

状態機械全体を録音で再生できないまま、`__test.analyzePitchFrame` だけを増やして完了としない。

### 6.2 比較する候補

一度に複数方式を本番へ混ぜず、録音コーパス上で実験IDを付けて比較する。

- 現行 MPM + 固定倍音スコアを baseline とする。
- 発音位置にそろえた窓と、2〜4フレームの候補軌跡。
- ピアノの高次倍音ずれを許す inharmonic harmonic sieve。
- `f/2`、`f`、`2f` の基音、奇数次、偶数次、欠損倍音を明示した対数尤度。
- 音色プロファイルなし／ありの比較。
- 必要な場合だけ、説明可能なロジスティック回帰等で係数を学習する。モデル、特徴、学習分割、係数を固定ファイルへ保存し、ブラウザ内で決定的に実行できること。

採用条件:

- holdoutで exact recall が改善する。
- octave error、other error、false accepted のいずれも悪化しない。
- 特定データセットや1音だけの改善ではない。
- p95遅延とCPU予算を満たす。
- 改善に対応する失敗fixtureと回帰テストが追加される。

## 7. 無音・雑音・意図音の分離

RMSだけで「意図音」を定義しない。次の独立した証拠を持つ。

- セッション開始時と直近静音区間から得る適応 noise floor。
- noise floor に対する SNR。
- 短時間エネルギーの立ち上がり。
- 定常音との差を表す spectral flux または同等の変化量。
- MPMの周期性。
- 候補音高が数フレームで継続するか。
- clipping率。

状態を次に分離する。

1. `idle`: 静音または定常雑音。
2. `attack_candidate`: 急な変化を検出したが、まだ得点対象ではない。
3. `pitch_pending`: attackは確定し、音程証拠を収集中。
4. `held`: 音程 accepted。
5. `release`: noteoffまたは同音再トリガー待ち。

noise floor は held 中の演奏を学習材料にしない。環境音が急変した場合は自動で閾値を跳ね上げず、「環境を再調整してください」と通知できるようにする。

## 8. 評価コーパス

### 8.1 三層に分ける

1. 合成信号: 権利問題がなく、missing fundamental、倍音優勢、非調和性、ビブラート、ノイズ、クリッピングを決定的に生成する。
2. 外部単音データ: 楽器・音色・強弱の多様性を増やす。出典、ライセンス、checksum、分割をmanifestへ固定する。
3. Onkan実録音: 電子ピアノ→空気→端末マイクの失敗を再現する。明示操作時だけローカル保存し、サーバーへ自動送信しない。

直接WAVを解析する試験はマイク経路の代替ではない。アルゴリズム自体の改善を先に自動化し、最後にスピーカー／実楽器→モバイルマイクで検証する。

### 8.2 外部音源の採用ルール

- 最初は自作合成信号と、CC BY 3.0／4.0など商用利用・派生利用の可否を個別確認済みの単音コーパスを優先する。CC BY-SA、CC BY-ND、CC BY-NCを一括して「CC BY系」と扱わない。
- 外部ファイルは既定でgit管理しない。`data/pitch-eval/sources.json` にURL、取得日、license、attribution、SHA-256、利用区分を記録する。
- raw音源の再配布が許されない場合はローカル評価専用とし、fixtureへコピーしない。
- 非商用限定データは、商品開発の合格証拠へ混ぜず、許諾がない限り取得スクリプトの既定候補からも外す。
- CIはネットワークへ依存させない。ライセンス上コミット可能な小fixtureか、決定的合成信号だけを必須CIに使う。

候補と最終判断は、この文書末尾の一次資料と `docs/LICENSE_POLICY.md` に従う。

## 9. KPIと完成条件

集計ではユーザーの弾き間違い等の `invalid` だけを除外する。`no_output`、`ambiguous`、`clipped`、`out_of_range` は有効な意図発音の分母から除外しない。平均だけでなく音、音色、端末、距離、強弱、環境ごとの最悪群を出す。

| KPI | 定義 | 最初の商品リリース基準 |
|---|---|---:|
| exact recall | exact / 有効な意図発音数 | 必須自動ピアノ群99.5%以上、実機supported条件99%以上 |
| accepted accuracy | exact / accepted数 | 自動99.9%以上、実機99.5%以上 |
| coverage | accepted数 / 有効な意図発音数 | 99%以上 |
| octave error rate | 誤オクターブ / 有効な意図発音数 | 必須自動コーパス0件、実機0.1%以下かつ再現する誤り0件 |
| other pitch error rate | 別音名誤り / 有効な意図発音数 | 0.5%以下 |
| ambiguous rate | ambiguous / 有効な意図発音数 | 3%以下 |
| no-output rate | timeout / 有効な意図発音数 | 2%以下 |
| false attack | 意図発音なしで出たattack / 分 | 合成negativeコーパスで0.1回/分以下。実機の部屋は記録のみで合否に使わない（3.2節） |
| false accepted | 意図発音なしでacceptedになったpitch / 分 | 0.05回/分以下 |
| onset F1 | 既知onsetとのprecision/recall調和平均 | ±50msで99%以上、±20msで98%以上 |
| attack timestamp error | 既知onsetとの差の絶対値 | p50 8ms以下、p95 20ms以下 |
| attack表示schedule遅延 | captured PCM onsetからeffectを設定する描画frameまで | p95 50ms以下 |
| pitch latency | attackからaccepted/rejectedまで | p50 110ms以下、p95 180ms以下 |
| 8分音符連打 recall | 各attack/accepted pitchの再現率 | 95%以上 |
| 16分音符連打 recall | 各attack/accepted pitchの再現率 | 90%以上 |
| duplicate rate | 1発音に複数accepted | 0.1%以下 |

追加条件:

- clipping中の accepted は0件。
- C3〜E3、C6〜E6が C4〜E5へ折り返される件数は0件。
- 60/90/120Hz表示、画面非表示、描画負荷で音程結果と音声時刻が変わらない。
- オクターブ補正0で合格する。非0セッションは参考値に限定する。
- calibration後はholdout exact recallが悪化せず、octave/other/false acceptedのいずれも増えない。
- 複数モバイルの実機マトリクスを通過するまで「商用レベル達成」と記載しない。

## 10. 実装フェーズ

一つのタスクで複数フェーズをまとめて実装しない。T-602/T-603はpitch係数を変えず、テスト結果と既存2026-07-19 baselineを記録する。T-604でtimestamp + engine ID + dirty marker付きの上書きされないreport形式を実装し、それ以降は各フェーズの開始／終了を同一コーパスで比較する。

### 自動化を先に終える境界

T-602〜T-608は、原則としてユーザーに電子ピアノ演奏を依頼せず、自作合成信号、許諾済み外部単音、既存WAV、fixture入力で実装・自動評価する。専用labもfixture/replay modeで先に完成させる。

ユーザーへ最初に依頼する標準タイミングはT-609である。そこで固有の電子ピアノ／モバイルだけに失敗が出た場合は、labからWAV + JSONLをexportし、該当原因に応じてT-606、T-607、T-608へ戻す。この戻りを前提にし、ユーザーが毎回手作業で回帰確認する開発ループにしない。

### Phase 0: 仕様固定 — T-601

成果物:

- 本文書
- `docs/PITCH_LAB_SPEC.md`
- `docs/PITCH_CALIBRATION_SPEC.md`
- 更新した `docs/PITCH_EVAL_PLAN.md` と `tasks.json`

完了条件: 現行と計画を区別し、KPI、禁止事項、依存順、責任ファイルが矛盾しない。

### Phase 1: 可観測性と安全修正 — T-602（2026-08-09 完了）

対象:

- `pitch-engine.js`
- `legacy/original/pitch-engine.js`
- `detector.js`
- `app.js`
- `tests/pitch-engine.test.js`

手順:

1. 現行 `noteon` / `retrigger` / `noteoff` の購読と診断フレーム購読を追加する。attackはT-605まで追加しない。
2. candidate、runner-up、倍音証拠、各gate、reject reasonをlab modeだけで出せるようにする。
3. clipping中の `noteon` / `retrigger` を禁止するテストを先に追加して修正する。
4. 補正前 `raw_note` / raw MIDI、明示補正後の `effective_note` / effective MIDI、表示用 `display_note` を分ける。analysis range、raw/effectiveのtarget-range flag、raw正式KPI、effective通常回答を別々にテストする。
5. `app.js` の回答入口でもclippingを拒否し、エンジンと異なる固定marginの二重判定を正本にしない。
6. legacy互換の `onDetection` を壊さない。

完了条件: clipping回帰、raw/effective/display分離、現行イベント順、root/legacy一致を含む `npm.cmd test` が通る。

実装結果:

- 追加した失敗テストは `tests/pitch-engine.test.js` のクリッピング3件（回答抑止、減衰後の歪んだ再打鍵、解除後の復帰）と `tests/detector.test.js` の回答経路1件。
- 変更ファイルは `pitch-engine.js`、`legacy/original/pitch-engine.js`、`detector.js`、`app.js`、`tests/pitch-engine.test.js`、`tests/detector.test.js`、`tests/helpers/tone.js`。
- `npm.cmd test` は27件合格。`npm.cmd run report:pitch` の出力は変更前と完全一致。

### Phase 2: 検出専用lab — T-603（2026-08-09 完了）

対象と詳細は `docs/PITCH_LAB_SPEC.md` に従う。

完了条件:

- ログインせず `/pitch-lab/` を開ける。
- 一度のマイク許可で全17音を下から上へ3回／10回評価できる。
- 期待音を検出器へ渡さず、結果だけを照合する。
- JSONL/CSVと入力設定をローカルへ保存できる。
- 本番環境では既定404、内部ファイルのallowlistを広げない。
- この段階は現行noteonを測るbaseline labである。attack二段階表示、PCM録音、WAV exportは未実装と明示し、T-605より先に擬似値を出さない。

実装結果:

- 追加した失敗テストは `tests/pitch-lab.test.js` の18件と `tests/api.test.js` のlab配信3件。lab有効時200／lab無効時404／production 404を先に固定してから `server/server.js` を変更した。
- 追加ファイルは `pitch-lab/index.html`、`pitch-lab/styles.css`、`pitch-lab/core.js`、`pitch-lab/app.js`、`tests/pitch-lab.test.js`、`tests/helpers/lab-dom.js`。変更ファイルは `server/server.js`、`scripts/dev_https.js`、`tests/api.test.js`、`AGENTS.md`、`tasks.json`、`tasks`、本文書。
- 出題順は `buildSequence()` がMIDI値だけから作る固定列で、seedも時刻も使わない。17件ずつのsliceがMIDI 60〜76を欠落・重複なく昇順に持つことをテストで固定した。
- 期待音の隔離は二重で担保した。`buildDetectorOptions()` の戻り値が `{diagnostics:{enabled,frameIntervalMs}}` だけであること、および `pitch-lab/app.js` の検出器・エンジン呼び出しに期待値が現れないことをテストで検査する。
- `tests/helpers/lab-dom.js` が `pitch-lab/index.html` の実在id だけを持つ最小DOMを作り、`index.html` の script 順で4ファイルを読み込む。合成トーンでマイク開始から次の半音への前進までを1プロセスで通す。
- `pitch-engine.js`、`legacy/original/pitch-engine.js`、`detector.js`、`app.js` はこのターンで変更していない。`npm.cmd test` は48件合格（変更前27件）。`npm.cmd run report:pitch` の出力は変更前と完全一致。

### Phase 3: 純粋PCM処理、リプレイ、外部コーパス — T-604（2026-08-12 完了）

T-605 が共有 processor を必要としたため、手順1〜3にあたる `OnkanPitchEngine.createProcessor` と
chunk境界不変性は 2026-08-10 に先行実装済みだった。残りの手順5〜7を 2026-08-12 に実装した。

実装結果（2026-08-12 完了）:

- 台帳 `data/pitch-eval/sources.json` を先に作り、`scripts/run_pitch_corpus.js` は台帳に無い
  音源を1バイトも読まない。sha256 が合わない書庫も読まない。生の書庫と規約キャプチャは
  `.gitignore` で Git の外に置いたので、このrunnerはローカル評価でありCIのゲートではない。
  CIが守るのは `tests/corpus.test.js`（24件）の方である。
- 採用音源は **TinySOL**（CC BY 4.0、44.1kHz mono 16-bit WAV、C4-E5のordinario 1,038件）と
  **Salamander Grand Piano V3 44.1kHz16bit**（CC BY 3.0、Yamaha C5実録音、C4-E5の実録音鍵
  C4/D#4/F#4/A4/C5/D#5 × 16ベロシティ層 = 96件）。どちらも無改変で読んでいる。TinySOL は
  MD5 が Zenodo 公表値と一致した。Philharmonia（as is 再配布不可）、Iowa MIS（正式条文なし）、
  MAESTRO/MAPS/Good-Sounds（非商用）、NSynth（16kHz配布で再標本化必須）は不採用とし、
  理由を台帳の `excluded_sources` に残した。
- **助走区間が必須だと判明した。** コーパスのWAVは打鍵の瞬間から始まるが、実機のマイクは
  打鍵より前から開いている。助走なしで流すと起動直後750msの静音校正が音そのものをノイズ
  フロアとして学習し、ゲートが自分で自分を埋めて**全件 no-output** になった。検出器の欠陥では
  なくリプレイ手順の欠落なので、エンジンの係数ではなくrunner側に決定的な助走
  （1200ms、振幅0.0004、seed固定）を入れて直した。
- 解析長は打鍵後4.0秒で切る。terminal pitch は締切内に必ず確定するので減衰末尾は判定を
  変えず時間だけ増やし、上限なしでは全量1回に90分かかって「baselineとcandidateを同じ分割で
  比べる」というT-604の目的自体が実行不能になるためである。切り口のクリックが偽のattackを
  生まないよう、切る場合だけ30msのfade-outを掛ける。**打ち切りが判定を変えないことは
  Salamander全96件＋TinySOL 40件の計136件で全長と突き合わせ、差0件を実測した。**
- 分割は録音・楽器の単位でのみ切る。TinySOL は楽器単位（holdout は Viola / Flute / Oboe /
  Trumpet in C の4楽器＝弦・フルート・ダブルリード・金管を1つずつ）、Salamander は
  ベロシティ層単位（holdout は v2/v6/v10/v14 で pp・mf・ff に散らす）。holdout の綴り間違いで
  分割が空になる事故は `checkSplitPolicy` が落とす。
- レポート名は `pitch-corpus-<timestamp>-<engine sha256 先頭12桁>[-dirty]` にした。
  `scripts/generate_pitch_eval_report.js` も同じ規則に揃え、命名ロジックは1箇所で共有している。

KPI 実測（1,134件、44.1kHz、engine `013331ea399a`）:

| 項目 | 結果 |
|---|---:|
| exact | 941 |
| **octave error** | **0** |
| other error | 1 |
| out of range | 7 |
| no-output | 185 |
| train exact recall | 84.2% |
| holdout exact recall | 80.1% |
| Salamander（実ピアノ全16層） | **96 / 96 = 100%** |

読み方を誤らないための注記:

- **オクターブ誤検出は実楽器1,134件で0件**だった。T-606 の合格証拠は100%合成コーパス
  だったが、実音源でも崩れていない。
- **商品の対象楽器であるピアノは全ベロシティ層で100%**である。最弱の v1 から最強の v16 まで
  取りこぼしが無い。
- no-output 185件のうち**172件（93%）は attack が1件も出ていない**。さらに153件（83%）が pp に
  集中している（ppは全体の32%）。第1段は打鍵検出器なので、弓奏の緩やかな立ち上がりでは
  発火しないという設計どおりの挙動である。Violin 60.2% / Viola 63.5% はこれで説明できる。
  オンカンは鍵盤の音感訓練なので、これらは商品の対象外の楽器における限界であって退行ではない。
- out_of_range 7件はすべて安全側の挙動である。うち5件は Bassoon が実音より低い C3/C#3 を
  拾ったもので、受理音域外として**答えずに捨てている**。誤ったオクターブで問題を消費するより
  望ましい。
- 同一engineで全量を2回走らせ、item配列がバイト一致し、レポートが別名で保存され、
  regressions 0 であることを確認した（決定性とbaseline比較経路の検証）。


対象:

- `pitch-engine.js`
- `legacy/original/pitch-engine.js`
- `scripts/run_pitch_corpus.js`
- `scripts/generate_pitch_eval_report.js`
- `data/pitch-eval/sources.json`
- `tests/fixtures/pitch/` のうち再配布可能な小fixture
- `tests/pitch-engine.test.js`

手順:

1. `OnkanPitchEngine.createProcessor(options)` 相当のDOM/AudioContext非依存APIを追加する。`pushSamples(samples, startSampleIndex)` は連続したmono Float32 PCMだけを受け、時刻はsample indexとsample rateから導出する。gap、overlap、sample rate途中変更は明示エラーにする。
2. filter、同一PCMからのFFT、候補計算、状態機械をこのprocessorの一つの実装へ集約する。T-604の出力は固定hopごとの `pitch_observation` と互換用 `legacy_detection`（`noteon` / `retrigger` / `noteoff`）であり、`attack_id`、canonical `attack`、terminal `pitch` はまだ生成しない。
3. 外部WAVと合成PCMをprocessorへ流すrunnerを作る。ライブ側の移行はT-605で行い、別の判定器を作らない。
4. 合成、外部、既存録音をsource/instrument/timbre単位で分割する。録音／instrument単位で分け、frame単位でtrainとholdoutへ分割しない。
5. baselineとcandidateを同じ分割で比較し、confusion matrixとworst groupを出す。
6. report名をtimestamp + engine ID + dirty markerにし、同日実行で上書きしない。

完了条件: 許諾済み実楽器音源を含むcorpusを純粋processorで決定的に再生し、同じWAVを全量、128、441、4096、不規則固定seedのchunkへ分けても、run metadataを除く `pitch_observation` / `legacy_detection` JSONが一致する。ブラウザPCM captureとcanonical attack/pitch合成はT-605へ送り、ユーザー固有実機の収録はT-609まで要求しない。

### Phase 4: 二段階検出 — T-605（2026-08-10 完了）

対象:

- production資産の `audio/onset-worklet.js` とpitch処理用Worker
- `pitch-engine.js`
- `legacy/original/pitch-engine.js`
- `detector.js`
- `app.js`、`index.html`、`styles.css`
- labの二段階表示、任意PCM録音、WAV export
- `server/server.js`
- `tests/pitch-engine.test.js`、`tests/api.test.js`

手順:

1. 既知onset合成波で失敗するattackテストを追加する。
2. AudioWorkletでは軽量な短窓attackとPCM転送だけを行う。4096点MPM/FFTを音声render callback内で実行しない。
3. 重いpitch processorはWorkerまたは音声render thread外で動かし、T-604の純粋processorをそのまま使う。
4. PCM ring bufferから発音位置にそろえたpitch窓を作り、`attack_id` でterminal pitchを結ぶ。
5. WorkletとWorkerを通常 `/` でも使うproduction allowlist資産として配信し、lab専用フラグの内側へ置かない。
6. 通常練習画面に即時attack effectと後着pitch正誤を追加し、labでは二段階カードと明示録音／WAV exportを有効にする。
7. rAFは描画専用にし、検出結果を決める時計から外す。
8. 開始前にAudioWorkletとWorkerをfeature-detectし、module load失敗も捕捉する。full mode不可なら明示警告付き `legacy_pitch_only` へ限定し、attack/timing gradeを出さず、正式timing KPIへ混ぜない。

完了条件: 合成・外部・既存録音でattack timestamp、terminal deadline、event order、描画レート独立性の自動KPIを満たし、full／非対応／module load失敗の各capability pathをテストする。実機可視遅延と新規ユーザー録音はT-609で判定する。

#### 実装結果（2026-08-10）

- 先に追加した失敗テスト: `tests/two-stage.test.js` 16件、`tests/two-stage-browser.test.js` 11件。
- 追加ファイル: `audio/onset-worklet.js`、`audio/pitch-worker.js`、`tests/two-stage.test.js`、`tests/two-stage-browser.test.js`。
- 変更ファイル: `pitch-engine.js`、`legacy/original/pitch-engine.js`、`detector.js`、`app.js`、`index.html`、`styles.css`、`pitch-lab/*`、`server/server.js`、`scripts/generate_pitch_eval_report.js`、`tests/api.test.js`、`tests/pitch-lab.test.js`、`tests/helpers/tone.js`、`AGENTS.md`、`tasks.json`、`tasks`、本文書。
- 自動KPI（`npm run report:pitch` の Two-stage detection 表、C4〜E5の17音昇順スイープ）:
  - 44.1kHz: attack 17/17、orphaned attack 0、attack誤差 最大3.2ms、terminal遅延 最大92.9ms、締切超過 0、音名正解 17/17
  - 48kHz: attack 17/17、orphaned attack 0、attack誤差 最大2.7ms、terminal遅延 最大85.3ms、締切超過 0、音名正解 17/17
- `npm test` は78件合格（このターン前は48件）。

#### 手順2からの意図的な逸脱

手順2は「AudioWorkletでは軽量な短窓attackとPCM転送だけを行う」としていたが、
実装では attack 判定を worklet に置かず、共有エンジンの `createAttackDetector` に一本化した。

理由は、AudioWorkletGlobalScope が `importScripts` も module import も使えず、
worklet に attack を置くと判定式が二重実装になるため。二重になると、
ライブの attack 時刻と録音リプレイの attack 時刻が静かにずれても誰も気づけない。

worklet は 1 render quantum（128サンプル）ごとに絶対sample index付きでPCMを渡すだけなので、
worklet 側でのバッファ遅延は発生しない。増えるのは port 経由の転送遅延だけであり、
可能な場合はメインスレッドを経由しない直行 MessagePort を使う。
実機での可視遅延は当初計画どおり T-609 で測る。

### Phase 5: オクターブ誤検出の解消 — T-606

手順:

1. octave errorを出す決定的fixtureを先に固定する。合成でしか再現しない場合はその事実を記録し、実音源に存在しない失敗を捏造しない。
2. 候補軌跡と特徴量をbaselineレポートへ出す。
3. 一度に一つの仮説だけを実験する。
4. train/devで係数を選び、holdoutと利用可能な保存済み録音で判定する。
5. octave correctionを0に固定して改善を確認する。

完了条件: 必須外部コーパスと利用可能な保存済み実録音でoctave KPIを満たし、別オクターブ交互演奏と音域外棄却が退行しない。ユーザー固有実機はT-609で最終確認する。

実装結果（2026-08-11 完了）:

- 固定した失敗fixtureは `tests/fixtures/pitch/octave-cases.js`。6音色 × C4〜E5の17半音 × 44.1/48kHz。変更前は102ケース中51件が1オクターブ上かtimeoutで、`organ_4ft_dominant` / `epiano_weak_f0` / `epiano_weak_f0_mic_rolloff` が 0/17 だった。100%合成であり、実音源での確認はT-609。
- 原因は「基音が弱いこと」ではなく、`spectralEvidence()` の2つのオクターブ判定が非対称だったことである。1オクターブ下を否定する `evenOnlyPenalty` は重み0.82で、1オクターブ上を否定する `subharmonicSupport` は重み0.38かつ不感帯0.10だった。この非対称が検出器に「高い方のオクターブを選ぶ」偏りとして残り、ユーザー報告の「1オクターブ高く出る」症状そのものになっていた。
- 仮説は一度に一つずつ検証した。
  - 仮説1: `evenOnlyPenalty` は「偶数次より弱い」ではなく「奇数次が雑音床に埋もれている」ことだけを罰するべき。エレピや4'主体のオルガンは偶数次が優勢でも奇数次を必ず残す実在の音色であり、差だけで罰すると真の基音を1オクターブ上へ譲る。`oddAbsence` でゲートした。この1点だけでoctave errorは51件→0件になったが、確定できずtimeoutになる分が19.6%残った。
  - 仮説2: 上下のオクターブ証拠は同じ物理的事実を反対側から見たものなので、同じ重みで効かせる。`OCTAVE_EVIDENCE_WEIGHT = 1.00` を両側へ適用した。この値は score の正の項の合計 (0.18 + 0.72 + 0.10) と等しく、決定的なオクターブ証拠がその候補の倍音的支持をちょうど打ち消せることを意味する。
- 不感帯 `SUBHARMONIC_LEAK_MAG = 0.02` は train の最良値ではなく実測から決めた。同梱実録音17音での真の基音における `subharmonicSupport` は最大0.0013、本物の1オクターブ上候補は最小0.19で、その間に置いた。合成コーパスの漏れ量(0.0001)だけを見て不感帯を0付近まで詰めると、実録音のリバーブや共鳴に対して過適合する。
- train は偶数MIDI、holdout は奇数MIDI。register と交絡させないため低域/高域では割っていない。係数選択は train だけで行い、holdout は採否の判定にだけ使った。結果は train 100.0% / holdout 99.0% exact recall、accepted accuracy 100.0%、coverage 99.5%、octave error 0件。残る1件は `organ_4ft_dominant/C#5` @44.1kHz の timeout（誤答ではなく棄却）。
- 独立した退行確認: 同梱実録音17音のオクターブ一致、C3〜E3/C6〜E6の折り返し0/40、二段階KPI（attack 17/17、orphaned 0、deadline超過0）はいずれも変化なし。`nearly_missing_fundamental` は exact recall 94.9% → 100.0% に改善した。
- `tests/pitch-engine.test.js` の「基音がほぼ無い入力」テストは、`ambiguous` で棄却する想定から、正しく C4 を確定する想定へ変更した。棄却は1オクターブ上を答えないという意味では正しかったが、弾いた音を答えられない点では失敗である。オクターブ余裕0.276で確定するようになったので、条件を緩めるのではなく強めている。
- 変更ファイル: `pitch-engine.js`、`legacy/original/pitch-engine.js`（バイト一致）、`tests/octave.test.js`（新規）、`tests/pitch-engine.test.js`、`scripts/generate_pitch_eval_report.js`。`npm.cmd test` は83件合格（変更前78件）。

### Phase 6: 無音・雑音・連打 — T-607

手順:

1. 静音、扇風機、会話、衝撃音、減衰音、同音連打の録音を分ける。
2. attack gateとpitch identity gateを別々に評価する。
3. held中の音をnoise floorへ混ぜない。
4. 環境急変を自動誤学習せず、再調整要求にする。

完了条件: 合成・外部・既存録音でfalse attack、false accepted、no-output、連打の自動KPIをすべて満たす。家庭のライブ雑音はT-609で判定する。

実装結果（2026-08-12 完了）:

- 固定した失敗fixtureは `tests/fixtures/pitch/noise-cases.js` の10シーン。negativeは無音30s・扇風機30s・空調ハム30s・衝撃音30s（この4つがゲート対象で計2.00分×2レート＝4.00分）と会話15s。positiveは扇風機下の単音8、減衰しきる前の打ち直し6、8分連打16、16分連打16、途中で雑音が+20dB跳ねる部屋4。採点は `tests/helpers/noise-kpi.js` にまとめ、`tests/noise.test.js` と `npm run report:pitch` が同じ数え方を使う。期待音はPCMを流し終えたあとにしか使わない。
- 手順2（attack gateとpitch identity gateの分離）: attack段の判定を「基準より `attackRiseDb` 高い」だけから、「短時間で `attackFluxDb` 跳ねた」かつ「`attackConfirmMs` 後も `attackSustainDb` 残っている」の二段確認へ変えた。前者だけだと数百msかけた環境変化を拾い、後者だけだと環境音の中で常時揺れている帯を拾う。報告する `sampleIndex` は候補を立てた時点のままなので、確認時間は emit を遅らせるだけで attack 時刻を動かさない。実際、`npm run report:pitch` の Two-stage 表は変更前と完全一致（attack誤差 最大3.2ms / 2.7ms、orphaned 0、締切超過 0）だった。
- 手順3（held中の音をnoise floorへ混ぜない）: 学習条件を `state !== "held"` から「`silent` かつ候補音も無く、離鍵から `noiseFloorHoldMs` 経過後」へ狭めた。従来は離鍵直後の減衰音を環境音として学習でき、その分だけ閾値が上がって次の弱い打鍵を自分で埋めていた。
- 手順4（環境急変を自動誤学習しない）: `calibration` イベント（`started` / `ready` / `failed` / `needs_recalibration`）を tracker から出し、`createProcessor` と `detector.js` の `onCalibration` へ配線した。急変時も noise floor の時定数は変えず、代わりに再調整要求を1回だけ出す。`failed` は校正窓が終わる時点でクリッピングしている場合で、そのときは黙って採用せず測り直す。
- 途中で見つかった重い不具合: 環境急変に含まれる124Hzのハムを状態機械が `B2`（受理音域外）として `held` で掴んだまま離さず、`state !== "silent"` の間は環境追従を止める設計だったため、noise floor と環境推定が11秒間**永久に凍結**して以後どんな急変も検出できなくなっていた。受理音域外の音も状態機械で確定させること自体は仕様（AGENTS.md）なので、直したのは状態機械ではなく環境追従側である。環境の急変判定は「受理音域内で保持している音（＝ユーザーの演奏）」以外のフレームで回す。noise floor の学習条件は狭いままにしてあるので、ハムを自動で閾値へ取り込むことはない。
- KPI結果（44.1kHz と 48kHz の合計）: ゲート対象negativeコーパス4.00分で false attack 0件（0.000/min、上限0.1）、false accepted 0件（0.000/min、上限0.05）。意図発音100件で exact 99、no-output 1.0%（上限2%）、duplicate 0.0%（上限0.1%）、octave error 0、other error 0。8分連打 recall 100%（上限95%以上）、16分連打 recall 96.9%（上限90%以上）。attack timestamp 誤差 p50 6.0ms / p95 16.3ms（上限 8ms / 20ms）。
- 意図的に直さなかった既知の限界を2件記録する。どちらも回答へは渡らない。
  - 空調が立ち上がる瞬間に attack が1件出る（flux 6.4dB）。`attackFluxDb` を7.2へ上げれば消えるが、このコーパスで最も弱い実打鍵の flux は8.2dBなので余裕が1.0dBしか残らない。合成の弱打鍵しか手元にない段階で詰めると、実機のピアニッシモの打ち直しを落とす方が損失が大きい。T-606で `SUBHARMONIC_LEAK_MAG` を train 最良値ではなく実測の間に置いたのと同じ判断で、閾値は6.0のままにする。この attack の1.2秒後に `needs_recalibration` が出るので、ユーザーには理由が示される。
  - 会話の音節onsetは attack になる。完成計画 3.2 が抑制を約束しているのは定常雑音と短い衝撃音だけで、音節onsetは物理的に本物の立ち上がりである。よって会話シーンは false attack をゲートにせず記録のみとし、C4〜E5のanswerableなpitchにならないことだけをゲートにした。
- fixtureを緩めて通す逃げ道を塞ぐテストを2件入れた。`repeat_sixteenth` と `decay_and_restrike` は前の音が環境音より12dB以上残っている状態で次の打鍵が来ること、`repeat_eighth` は16打鍵が250ms間隔で、前の音が完全な無音にはなっていないことを固定する。`repeat_eighth` の残響が小さいのはペダルを踏まない連打としてダンパーが弦を止めるためで、これは仕様どおりである。
- 変更ファイル: `pitch-engine.js`、`legacy/original/pitch-engine.js`（バイト一致）、`detector.js`、`scripts/generate_pitch_eval_report.js`、`tests/fixtures/pitch/noise-cases.js`（新規）、`tests/helpers/noise-kpi.js`（新規）、`tests/noise.test.js`（新規）。実テストは101件合格（変更前83件、追加18件）。`npm run report:pitch` の差分は日付とT-607セクションの追加だけで、T-605・T-606の表は完全に一致した。作業用の一時計測スクリプト `engine-test.js` は `node --test` に収集されてテスト数を汚すため、完了時に削除した。

### Phase 7: キャリブレーション — T-608

`docs/PITCH_CALIBRATION_SPEC.md` に従う。

完了条件:

- 未校正baselineを保存する。
- calibration用takeとholdout takeが分離される。
- 周波数／オクターブを動かさないschema validatorがある。
- profile採用条件を満たさない場合はbaselineへ自動復帰する。

進捗（2026-08-12、`docs/PITCH_CALIBRATION_SPEC.md` 14章の実装順1のみ完了）:

- 追加ファイルは `pitch-calibration.js` と `tests/calibration.test.js`（25件）。`pitch-engine.js`、`legacy/original/pitch-engine.js`、`detector.js`、`app.js` はこのターンで変更していない。よって `npm run report:pitch` の出力は変わらないので、新しい日付のレポートは作っていない。`npm test` は150件合格（変更前125件）。
- 2026-08-12 追記: 実装順2（DOM非依存の特徴集計）、3（offline比較）、6（holdout採用判定）も実装した。`npm test` は167件合格。UI（4・5・8）とIndexedDB保存（7）が残るので T-608 は DONE にしない。
- 実装順2の実測で、`stationary_flux_p95` が環境の非定常性を測れていないことが分かった。総パワーで正規化した値なので静かな環境ほど大きく出る（48kHz 8秒で無音0.577 > 扇風機0.336 > 空調ハム0.397）。これで `onset_flux_multiplier` を決めると無音時に最も flux 閾値を締める逆向きの調整になるため、倍率は分あたりのimpulse数から、SNR delta は静音中のレベル暴れ幅（p90−p25。定常1.2〜2.6dB、会話18.7dB）から導出するように直した。仕様6.1が求める記録項目なので `stationary_flux_p95` の測定自体は残す。
- キャリブレーションが期待音へ測定値を寄せないことを、cent の実測で固定した。C4のtakeをC#4の期待で測ると cent 中央値は 0 ではなく約 −100 になる。寄せる実装が入れば必ず落ちる。期待音から60cent以上ずれたtakeは `wrong_note_for_expected_fundamental` で落とし、その take から音色を学ばない。
- 2026-08-14 追記: 実装順7（IndexedDB保存、選択、削除、version失効）も実装した。`npm test` は183件合格。残るのは画面側の実装順4・5・8だけなので、自動評価できる範囲はここで揃った。
- 実装順7で固定した規則は二つある。第一に、保存は有効化ではない。`activate` は `evaluateAdoption` が `persistent_active` を返したときだけ通り、`session_provisional` と `rejected` は例外になる。activation state は保存JSONの自己申告ではなく registry が持つ。第二に、`select` は一致しなければ generic へ戻し、別の profile で代用しない。似た profile を当てて誤判定するより、補正なしで正しく鳴らないほうが原因を追える。
- 実行時の観測ずれによる失効は profile 自身の MAD を尺度にする。固定の dB 幅で判定すると、ばらつきの大きい音色ほど誤って失効し、小さい音色ほど失効しなくなる。
- 2026-08-14 追記: 実装順4（environment calibration UI）も実装した。画面は開発専用labにだけ置き、通常画面へは入れない。`npm test` は192件合格。残るのは実装順5（quick instrument flow）と8（full calibrationと音色切替）。
- 実装順4で分かった落とし穴を2つ記録する。第一に、環境測定で会話を検出するのに周期性を使ってはならない。扇風機のハムは `periodicity_p95` が0.88まで上がるので、正常な室内音を会話として弾き、普通の部屋で永久に再試行になる。第二に、有効な静音は収録全体（5秒）から数える。3秒区間だけで数えるとhopの切り捨てで上限が2997msになり、「3秒以上」という条件に構造的に到達できない。
- tuning（感度・音の長さ）と environment calibration はどちらも `noiseFactorStart` と `retriggerMinMs` を書く。detector 側で合成順を `generic → environment` に固定し、感度つまみを動かしても環境補正が消えないようにした。
- 2026-08-14 追記: 実装順5（quick instrument flow）も実装した。残るのは実装順8（full calibrationと音色切替）だけである。`npm test` は200件合格。
- 実装順5で `harmonic_tolerance_scale` をエンジンへ配線した。これを繋ぐまで timbre profile で実際にエンジンへ届くのは `minimum_observation_delta_ms` だけで、quick flow が何も変えられず「この音色で調整しました」という表示が実質的に嘘になっていた。engine option `harmonicToleranceScale` の既定は1.0で、profile を当てない限り従来と完全に同じ挙動になる。倍音を探す幅だけを倍率で変え、位置・音名・受理音域は動かさない。既定が no-op であることは `npm run report:pitch` の出力が変更前とヘッダ3行以外バイト一致であることで確認した。
- 2026-08-14 追記: 実装順8（full calibrationと音色切替）を実装し、T-608 を完了した。`npm test` は212件合格。実装順9（実機before/afterレポート）は T-609 の実機評価に含まれる。
- holdout は raw 音声を溜めずに集める。take が届いた時点で baseline と candidate を両方走らせ、結果だけを残して PCM を捨てる。仕様11章が raw 音声の保持を lab の明示録音だけに限っているので、51件を持ち回る設計にすると必ず破る。中断・再開と holdout の持ち越しは PCM を含まない snapshot で行い、sample rate family・強弱・profile_id で縛る。
- 実装したのは schema、validator、適用マッピング、特徴集計、offline比較、採用判定、保存庫、環境測定と音色収録（quick/full）と holdout 蓄積の進行、および `/pitch-lab/` の画面である。
- **ここまでが自動評価だけで到達できる範囲である。** T-609 は複数端末・電子ピアノ・音色の実機演奏が要るので、次はユーザーの実機評価から始まる。合成コーパスと外部コーパスの合格は商用品質を意味しない。
- validator は未知フィールドを黙って無視せず拒否する。禁止名は入れ子のどこにあっても profile 全体を不正にし、`accepted` / `active` の自己申告と、raw `deviceId` / device label / salt の混入も落とす。
- environment profile は import と永続化を schema の段階で拒否する。timbre profile は `session_id` を持てず、絶対SNR/flux閾値も持てない。責務が重なると、部屋を変えただけで楽器プロファイルを作り直す設計になる。
- `toEngineOptions` が実際にエンジンへ反映するのは4つだけで、倍音重み・harmonic tolerance・帯域ウェイト・vibrato幅は `pending` として返す。これらは候補採点経路の変更を伴うので、再現する失敗fixtureとコーパス評価を先に用意してから着手する（T-606で確立した規則）。`pending` を黙って捨てないのは、profileが効いていないのに効いているつもりの採用判定が回るのを防ぐためである。
- 「キャリブレーションが音名を動かさない」ことは schema だけでなく実挙動でも固定した。同じPCMに対し profile 適用の有無で `rawMidi` が一致することをテストしている。schema だけで守ると、適用コードが別経路で音名を動かしても気づけない。

### Phase 8: 対応範囲の確定と実機リリースゲート — T-609

`docs/PITCH_EVAL_PLAN.md` の全マトリクスを実施する。

完了条件:

- 合格した端末、ブラウザ、楽器、音色、距離、環境を明示できる。
- 不合格音色を「対応」と表記しない。
- 録音、JSONL、集計レポート、エンジン版が追跡可能である。
- T-306の実機検証を閉じられる証拠が揃う。

## 11. 低 effort モデル向け実装ルール

各ターンは `tasks.json` の1タスクだけを対象にする。

開始時:

1. `git status --short` で既存変更を確認する。
2. この文書と対象の詳細仕様を読む。
3. baselineの `npm.cmd test` と該当評価コマンドを実行する。
4. 失敗fixture、変更対象ファイル、成功KPIを先に宣言する。

実装中:

1. 期待音を判定器へ入力しない。
2. magic numberを追加する場合は名前、単位、根拠を持たせる。
3. 診断ログは判定結果を変えない。
4. `pitch-engine.js` を変えたらlegacyコピーを同期する。
5. 既存 `onDetection` の互換性を維持する。
6. 外部データを無断でコミットしない。
7. raw録音をサーバーへ送らない。

終了時:

1. `npm.cmd test` と `npm.cmd run report:pitch` を実行する。
2. 同じcorpusでbefore/afterを比較する。
3. changed-file scopeを確認する。
4. `AGENTS.md`、`tasks.json`、`tasks` を実装事実に合わせる。
5. 実機未評価なら「完成」「商用品質」にしない。

## 12. 次の実装ターンへ渡す指示

T-605は2026-08-10、T-606は2026-08-11、T-607は2026-08-12、T-604は2026-08-12に完了した。
次の実装はT-608だけを行う。

T-604で外部の実楽器音源を流せるようになったので、T-606（オクターブ）とT-607（雑音）の
合格証拠が合成コーパスだけだった件は解消している。実楽器1,134件でオクターブ誤検出0件、
ピアノ全16ベロシティ層100%を確認済みである。以後、検出側の係数を動かしたターンは
`npm run report:corpus` を baseline 付きで回し、regressions 0 を確認すること。
生コーパスはGitに無いので、初回は `data/pitch-eval/sources.json` の source_url から
再取得して sha256 を照合する必要がある。

T-604で分かった限界のうちT-608が引き継ぐものは1つだけである。no-outputの83%がppに集中し、
その93%はattackが1件も出ていない。これは第1段が打鍵検出器である以上、弓奏では設計どおりだが、
「弱い打鍵で拾えない」側の余裕がどれだけあるかはキャリブレーションの守備範囲でもある。
T-608で閾値を動かす場合は、必ずコーパスrunnerでno-outputとfalse acceptedの両方を見ること。
片方だけ良くする調整は必ずもう片方を壊す。

次のモデルは、以下をそのまま作業境界として使う。

~~~text
目的:
  周波数もオクターブも動かさずに、その人の環境と楽器に合わせて
  入力ゲートだけを安全に寄せるキャリブレーションを実装する。

最初に読む:
  AGENTS.md
  docs/PITCH_CALIBRATION_SPEC.md（正本。ここに書かれた禁止事項を緩めない）
  docs/PITCH_DETECTION_COMPLETION_PLAN.md の Phase 7 と 第9章のKPI
  pitch-engine.js の createTracker と noise floor / 環境追従（すでにある。作り直さない）
  scripts/run_pitch_corpus.js（合否はこのrunnerで測る。作り直さない）
  pitch-lab/core.js の tuning と comparable 判定

変更してよい:
  pitch-engine.js
  legacy/original/pitch-engine.js（バイト一致を保つ）
  detector.js
  scripts/run_pitch_corpus.js
  tests/calibration.test.js（新規）
  tests/fixtures/pitch/
  docs/PITCH_CALIBRATION_SPEC.md
  docs/PITCH_DETECTION_COMPLETION_PLAN.md
  AGENTS.md
  tasks.json
  tasks

手順:
  1. 先に失敗するテストを追加する。周波数倍率・MIDIバイアス・オクターブ変換・
     期待音への寄せをしたら落ちるテストを最初に置く。
  2. 調整範囲をboundedにし、その範囲全体が外部コーパスで事前合格することを示す。
  3. quickは「このセッションで試す」だけ。persistent activationはfull holdoutを通す。
  4. baseline と candidate を同じ分割で比較し、regressions 0 を確認する。
  5. npm.cmd test、npm.cmd run report:pitch、npm.cmd run report:corpus を実行する。
  6. T-608だけをDONEにし、実装事実をAGENTS.mdへ反映する。

このターンでしない:
  周波数倍率 / MIDIバイアス / オクターブ変換 / 期待音への寄せ
  オクターブ判定ロジックの変更（T-606）
  台帳に無い音源の読み込み
  個人の少数holdoutからの母比率主張
  実機未評価のまま「完成」「商用品質」と書くこと

完了報告:
  先に追加した失敗テスト
  bounded adjustment の範囲と、その範囲がコーパスで合格した証拠
  npm.cmd test結果、report:pitchの差分、report:corpusのregressions
  変更ファイル一覧
~~~

## 13. 一次資料とデータ候補

ライセンスは取得時点で再確認し、`docs/LICENSE_POLICY.md` の台帳要件を満たすこと。

- Web Audio API 1.0 Recommendation: https://www.w3.org/TR/webaudio-1.0/
- Media Capture and Streams: https://www.w3.org/TR/mediacapture-streams/
- Secure Contexts: https://www.w3.org/TR/secure-contexts/
- AudioWorklet: https://www.w3.org/TR/webaudio-1.0/#AudioWorklet
- NSynth dataset / paper: https://magenta.tensorflow.org/datasets/nsynth
- TinySOL official dataset: https://doi.org/10.5281/zenodo.3685367
- University of Iowa Musical Instrument Samples: https://theremin.music.uiowa.edu/MIS.html
- Salamander Grand Piano source: https://github.com/sfzinstruments/SalamanderGrandPiano
- Philharmonia Orchestra sound samples: https://philharmonia.co.uk/resources/sound-samples/
- MAESTRO: https://magenta.tensorflow.org/datasets/maestro
- MAPS: https://adasp.telecom-paris.fr/resources/2010-07-08-maps-database/
- Good-Sounds: https://www.upf.edu/web/mtg/good-sounds

採用優先:

1. 自作の決定的合成信号。
2. CC BY 4.0のNSynthとTinySOL。
3. CC BY 3.0のSalamander Grand Piano。raw sampleは短3度間隔なので、実録音keyだけを使うか、SFZ移調を派生処理としてmanifestとattributionへ明記する。
4. Iowa MISは公式利用文言をmanifestへ保存し、raw再配布前に書面確認する。
5. Philharmoniaはraw/as-is再配布を避け、条件を満たすローカル検証に限定する。

MAESTRO、MAPS、Good-Soundsなど非商用条項を含むデータは、許諾なしで商品開発の合格コーパスへ採用しない。Good-Soundsの公式ページは自動取得を拒否する場合があるため、人手の権利確認先としてのみ扱い、fetch scriptの入力にしない。
