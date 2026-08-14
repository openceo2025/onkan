# Onkan Web Service 現行実装仕様・開発方針（2026-08-09）

## 1. 目的

- このファイルは、エージェント作業時の現行実装の事実ベース仕様と今後の開発方針を定義する。
- 実装変更時は、このファイルも更新する。

## 2. プロダクト方針

- Onkan の中心価値は「ピアノ学習者が楽譜を読めるようになる」こと。
- 収益化・利用シーンの主対象は、ピアノの先生とその生徒。
- 現行ルート画面は、読譜トレーニング型のログイン、先生/生徒画面、練習画面へ置き換え済み。
- 旧ルートの流れる譜面ゲームは本流ではない。新規開発では原則として伸ばさない。
- 今後の本流は、旧版アプリ `legacy/original/` の読譜トレーニング体験を発展させる。
- メイン画面の雰囲気は、旧版の落ち着いた授業向け UI を踏襲する。
- 生徒が家にピアノを持っていない場合でも、画面上のキーボードで疑似トレーニングできることを重視する。
- ルート練習画面の画面キーボードは、旧版の白鍵/黒鍵を重ねる 17 鍵 UI と WAV 再生を本流側へ流用している。
- ルート練習画面は、旧版のイコライザー風 FFT 表示と検出音表示を本流側へ流用している。
- 現在の最優先ゴールは音程検出機能の商品化である。完成仕様と実装順は `docs/PITCH_DETECTION_COMPLETION_PLAN.md`、評価画面は `docs/PITCH_LAB_SPEC.md`、キャリブレーションは `docs/PITCH_CALIBRATION_SPEC.md`、KPIと実機ゲートは `docs/PITCH_EVAL_PLAN.md` を正本とする。
- マイク判定は共有エンジン `pitch-engine.js`（`OnkanPitchEngine`）で行う。4096 サンプルの MPM（NSDF の正の lobe ごとの key maximum）で複数の周期候補を出し、同じFFTサイズ・同じfilter経路にある別のAnalyserNodeから平滑化なしのスペクトルを読み、dBから線形パワーへ戻して再評価する。時間波形とスペクトルは別々に順次取得するため、同一PCM窓である保証はない。基音、素数次を含む倍音列、奇数/偶数倍音の構造、下側のサブハーモニック、1位/2位スコア差、同音名の別オクターブ候補差を別々の証拠として扱う。候補差が不足するフレームは推測せず `ambiguous` として棄却する。
- オクターブ判定は上下対称に行う。1オクターブ下を否定する `evenOnlyPenalty` と1オクターブ上を否定する `subharmonicSupport` は、どちらも「候補の奇数倍音位置にエネルギーがあるか」という同じ事実を反対側から見たものなので、`OCTAVE_EVIDENCE_WEIGHT`（1.00、score の正の項の合計と同値）を両側へ等しく掛ける。片側だけ弱めると検出器に高いオクターブを選ぶ偏りが残る。`evenOnlyPenalty` は「偶数次より弱い」ではなく「奇数次が雑音床に埋もれている」度合い（`ODD_PARTIAL_PRESENT_MAG` = 0.10、最強倍音より -20dB）でゲートする。偶数次が優勢でも奇数次を残す音色（エレピ、4'主体のオルガン）は実在するので、差だけで減点してはならない。`SUBHARMONIC_LEAK_MAG`（0.02）は同梱実録音での実測漏れ量（最大0.0013）と本物の1オクターブ上候補（最小0.19）の間に置く。合成コーパスの漏れ量だけを見て詰めない。探索音域は105〜1500Hz、受理音域はC4〜E5で、上下の音域外音を受理範囲へ折り返さない。音名は最も近い半音へ `Math.round()` し、各MIDI音の区間は概ね -50 cent以上、+50 cent未満になる。
- 環境音として noise floor へ学習してよいのは、確定音も候補音も無い `silent` フレームで、かつ離鍵から `noiseFloorHoldMs`（400ms）が経過したものだけである。離鍵直後はまだ弦が鳴っているので、そこを環境音として覚えると閾値が上がり、次の弱い打鍵を自分で埋めてしまう。
- 環境の急変判定は noise floor の学習より広い範囲で回す。ユーザーの演奏と呼べるのは受理音域内で保持している音だけで、それ以外のフレームは環境として `noiseSurgeTrackMs`（250ms）の追従で見る。ここを学習条件と同じにすると、受理音域外のハム（124Hzを `B2` として掴んだ状態など）が `held` のまま続くあいだ環境追従が止まり、以後どれだけ環境が変わっても二度と検出できなくなる。受理音域外の音を状態機械で確定させること自体は仕様なので、直すのは状態機械ではなく環境追従側である。
- 環境レベルが noise floor の `noiseSurgeRatio`（5.0倍）を `noiseSurgeConfirmMs`（900ms）超え続けたら、閾値を跳ね上げる代わりに `calibration` イベントの `needs_recalibration` を出す。`noiseSurgeReleaseRatio`（3.0倍）まで戻るまで再通知しない。`calibration` は `started` / `ready` / `failed` / `needs_recalibration` を持ち、`failed` は校正窓が終わる時点でクリッピングしている場合で、そのときは黙って採用せず測り直す。`calibration` は音名を持たないので `onEvent` の音名ストリームへは混ぜず、`detector.js` の `onCalibration` で購読する。
- 起動後750msは静音校正を行い、公称8秒の log-RMS 下位25%点から適応ノイズフロアを求める。ただし履歴は最大480点なので、90/120Hzで毎frame処理される場合の実効窓は約5.3/4秒になる。silent→pending→held、音変更、noteoff、同音再トリガーはフレーム数ではなくミリ秒で管理し、判定解析は18ms以上の間隔に制限する。held中の同音名・別オクターブへの変更は通常の音変更より長く確認し、短い揺れを無視する。候補が曖昧なら「判定保留」を表示し、回答イベントを出さない。
- 現行の音声処理呼び出しは `requestAnimationFrame` 駆動である。`detector.js` は既存の `onDetection` に加えて、現行の `noteon` / `retrigger` / `noteoff` をそのまま配る `onEvent(callback)` と、既定100ms間隔へ間引いた診断フレームを配る `onFrame(callback)` を公開する。診断は `setDiagnostics({ enabled, frameIntervalMs })` で切り替え、候補内訳、runner-up、各gateの通過可否、`reject_reason`（`clipped` / `noise` / `ambiguous` / `out_of_range`）を出すが、判定結果は変えない。新APIは `noise_floor` と `start_gate` を別々に出し、`threshold` という名前を使わない（`onDetection` の payload は互換のため `threshold` を保持する）。
- 検出は二段階である。第1段の `attack` は音が鳴った瞬間だけを出し、音名を持たない。第2段の terminal `pitch` は同じ `attack_id` で後から届き、そこで初めて音名が決まる。`attack` から terminal までは `pitchDecisionDeadlineMs`（既定250ms）が締切で、確定できなくても必ず1件 `status="timeout"` を出す。attackがterminal無しで残ることはない。
- 第1段は `createAttackDetector` が唯一の実装である。短窓 log-RMS の立ち上がりだけを見て、4096点のNSDF/FFTを使わない。判定は絶対sample index上の固定hop境界でだけ行うので、chunk境界にも描画FPSにも依存しない。立ち上がりを検出したら基準値を現在値へ引き上げ、不応期中は判定せず基準だけを上へ追従させる。これをしないと同じ1打鍵から attack が繰り返し出る。
- 立ち上がりの判定は二段になっている。候補は「基準より `attackRiseDb`（7.5dB）高い」だけでなく「`attackFluxLookbackMs`（23ms）前より `attackFluxDb`（6.0dB）跳ねた」ことも要求し、確定は「`attackConfirmMs`（30ms）後にまだ `attackSustainDb`（5.0dB）残っている」ことを要求する。前者だけだと空調が入るような数百msかけた環境変化を拾い、後者だけだと環境音の中で常時揺れている帯を拾う。持続確認は机の打音や鍵盤の機械音のように数ミリ秒で崩れる衝撃音を落とす。報告する `sampleIndex` は候補を立てた時点のままなので、確認時間は emit を遅らせるだけで attack 時刻を動かさない。確認の30msは terminal の最初の窓（attack + 4096サンプル ≈ 93ms）より内側なので pitch 遅延も変えない。`attackFluxDb` はこのコーパスで最も弱い実打鍵の8.2dBと空調立ち上がりの6.4dBの間に置く余地があるが、余裕が1.0dBしか残らないので上げない。実機のピアニッシモの打ち直しを落とす損失の方が大きい。
- 第2段は attack sample index を起点に `pitchWindowHopSamples` ずつ窓をずらし、`pitchAgreementWindows` 窓で同じ raw MIDI が揃うか、`pitchFastAcceptMargin` / `pitchFastAcceptOctaveMargin` を満たす窓が出たときだけ受理する。受理条件は通常の identity gate より厳しいので、受理範囲は広がらず確定時刻だけ早くなる。
- クリッピングした発音は attack を出すが、terminal は必ず `status="rejected"` / `rejectReason="clipped"` になり、legacy noteon を派生させない。回答へは渡らない。
- 検出専用の評価画面は `/pitch-lab/` にある。ログイン、生徒選択、課題選択を通らず、一度のマイク許可のままC4〜E5の17半音を昇順で繰り返し測る開発専用画面である。出題はランダムにしない。`pitch-lab/core.js` はDOM・MediaStream・AudioContextへ依存しないので、Nodeテストから直接呼べる。
- labの期待音は `pitch-lab/core.js` の出題定義・採点・表示・exportだけが持つ。検出器へ渡してよい設定は `buildDetectorOptions()` の戻り値だけで、期待音・期待MIDI・出題列を含めない。`pitch-lab/app.js` から検出器・エンジンへ期待値を渡さないことをテストで固定している。
- labの `trial` は固定出題単位（quick 51／full 170／octave alternation 100）、`take` は一回の演奏結果。`invalid` はtrialを消費せず正式KPIの分母から外れ、primary確定後の再試行は `is_primary=false` の診断takeとして残る。undoは未確定の現在takeだけを戻し、確定済みprimaryを書き換えない。
- labのKPI判定はraw MIDIを正本にする。オクターブ補正が0以外のセッションは `comparable=false` になり、`non_comparable_reasons` に記録される。`raw_chroma_accuracy` はオクターブを無視する診断値であり、合格判定に使わない。
- labの `capability_mode` は検出器が実際に開始できた経路をそのまま写す。`two_stage_v1` なら attack 時刻・`attack_to_pitch_ms`・`timing_kpi_available=true` を持ち、`legacy_pitch_only` なら attack 時刻を一切持たず `timing_kpi_available=false` になる。`validateSession` は両方向を検査し、実際の経路より良い capability を主張する記録を失敗にする。
- labの昇順スイープには目標拍が無いので、`timing_grade` はどちらのモードでも作らない。目標のない grade を捏造しないことを `validateSession` で固定している。timing側で測るのは attack 時刻と `attack_to_pitch_ms`（terminal遅延）である。`prompt_to_pitch_ms` は出題表示からnoteonまでの人間の反応時間を含む参考値であって、attack誤差KPIではない。
- labの `comparable` は音程KPIの話であり、オクターブ補正だけで決まる。timingが測れないことは音程KPIを無効にしない。
- labの録音は明示操作のときだけ行う。常時録音しない。記録されるのはfilterを通す前の生PCMで、同じPCMを `createProcessor` へ流し直せばそのときのライブ判定を再現できる。`encodeWav` は16bit mono WAVへ包むだけで、リサンプルも正規化もしない。
- labの配信条件は `labEnabled = ONKAN_ENV !== "production" && parseBoolean(ONKAN_ENABLE_PITCH_LAB)` に固定する。`/pitch-lab`、`/pitch-lab/`、`/pitch-lab/*` は4ファイルのallowlistだけを配信し、production ではフラグ値にかかわらず全て404にする。通常検出に必要な `pitch-engine.js` と `detector.js` はlabフラグと無関係に200のままにする。
- `npm run dev:https` は `ONKAN_ENABLE_PITCH_LAB` を既定で有効にし、lab URLを表示する。`npm start` では明示的にフラグを立てない限りlabは404になる。
- クリッピング中は新規 `noteon`、音変更、`retrigger`、回答イベントを発火しない。エンジンは `strongNote` と retrigger をクリッピングで遮断し、frameの `rejectReason` を `clipped` にする。`detector.js` の `isAnswerable` がクリッピングと受理音域外を `onDetection` 経路から外し、`app.js` の回答入口でも再確認する。画面表示は従来どおり「入力大」を出す。
- 現行の起動時750ms校正はノイズフロアだけを対象とし、楽器音色、倍音構造、attack/decay、非調和性、ビブラートを学習する本来のキャリブレーションではない。本来のキャリブレーションは固定アルゴリズムと録音リプレイの改善後にT-608で実装する。
- `pitch-calibration.js`（`OnkanPitchCalibration`）はキャリブレーションの schema・validator・特徴集計・offline比較・採用判定・保存庫・環境測定・音色収録（quick/full）・holdout蓄積で、`docs/PITCH_CALIBRATION_SPEC.md` 14章の実装順1〜8にあたる。DOMもAudioContextも知らず、ストレージは注入で受け取る。残るのは実装順9（実機before/after）で、これはT-609の実機評価に含まれる。
- **holdoutはraw音声を溜めずに集める。** takeが届いた時点でbaselineとcandidateを両方走らせ、結果だけを残してPCMを捨てる。仕様11章がraw音声の保持をlabの明示録音だけに限っているので、51件を持ち回る設計にすると必ず破る。full収録の中断・再開もholdoutの持ち越しも、PCMを含まないsnapshotで行う。
- full収録は17半音×2周を**特徴抽出だけ**に使い、採否は別runのholdout（合計51件以上かつ各音3件以上）でしか決めない。calibrationに使ったtake IDはholdoutとして受け付けない。snapshotはsample rate family・強弱・profile_idで縛る。sample rateが変わった収録を継ぎ足すと倍音位置がbin単位でずれた特徴が混ざり、別profileのholdoutを継ぎ足すと比べていないprofileを採用してしまう。
- quick 音色キャリブレーションは C4〜C5 の8音を2周（pass ごとに8音を回す。同じ音を続けて弾かせると2回目が1回目の減衰を拾って `overlapping_notes` で落ちる）。1周目を特徴抽出、2周目を安全確認に使い、同じ take を兼用しない。兼用すると学習に使った音で学習結果を検証することになり必ず良く見える。結果は `session_provisional` にとどまり、保存庫の `activate` も受け付けない。
- timbre profile が動かしてよい候補採点パラメータは `harmonicToleranceScale`（既定1.0）だけである。倍音を探す幅の倍率で、既定では従来と完全に同じ挙動になる。倍音の位置・音名・受理音域は動かさない。位置を動かすと周波数→MIDI変換を変えたのと同じになる。`partial_weight_multipliers` / `noise_band_weight` / `vibrato_tracking_cents` はまだ `pending` で、`toEngineOptions` が明示的に返す。
- 環境キャリブレーションの画面は開発専用 lab（`/pitch-lab/`）にだけある。3秒の静音 + 2秒の室内音 = 5秒で測り、noise floor・帯域別noise・false attack候補・有効な静音を表示する。`pitch-calibration.js` は lab の allowlist に入れてあるので production では404のままで、通常画面はまだ読み込まない。通常画面へ入れるのは実機で確認できるT-609以降にする。
- **環境測定で会話を検出するのに周期性を使ってはならない。** 扇風機のハムは `periodicity_p95` が0.88まで上がるので、周期性で判定すると正常な室内音を会話として弾き、普通の部屋で永久に再試行になる。判定は静音区間のレベルの暴れ幅（p90−p25）で行う。有効な静音は収録全体（5秒）から数える。3秒区間だけで数えるとhopの切り捨てで上限が2997msになり「3秒以上」に構造的に到達できない。
- `detector.applyCalibration(options)` / `clearCalibration()` が environment profile 由来の engine option を適用する。tuning（感度・音の長さ）と calibration はどちらも `noiseFactorStart` と `retriggerMinMs` を書くので、合成順を `generic → environment` に固定してある。逆にすると感度つまみを動かした瞬間に環境補正が黙って消える。`stop()` では calibration を破棄する（`track_ended` で失効する契約）。
- profile の保存庫は `createProfileStore({ adapter, keyValue, engineVersion })`。`adapter` は非同期key-value（ブラウザは `createIndexedDbAdapter`、テストは `createMemoryAdapter`）、`keyValue` は active profile ID **だけ**を持つ同期ストレージで、profile本体を入れない。environment profile は保存できない。
- **保存は有効化ではない。** `activate` は `evaluateAdoption` が `persistent_active` を返したときだけ通り、`session_provisional` と `rejected` は例外になる。activation state は保存JSONの自己申告ではなくregistryが持つ。
- `select` は入力・音色・engine version・schema versionのいずれかが変わったら `status: "generic"` と理由を返し、**別のprofileで代用しない**。似たprofileを当てて誤判定するより、補正なしで正しく鳴らないほうが原因を追える。実行時の観測ずれ（`detectProfileDrift`）はprofile自身のMADを尺度にする。固定dB幅で判定すると、ばらつきの大きい音色ほど誤って失効する。
- 特徴集計はエンジンを明示注入で受け取る。Nodeでは `global.OnkanPitchEngine` が解決しない（各モジュールの `this` に載るため）ので、engineが無ければ例外にする。暗黙のフォールバックで空のprofileを作らせないためである。ブラウザでは `window` 経由で解決する。
- **`stationary_flux_p95` を調整値の駆動に使ってはならない。** 仕様6.1が求める記録項目なので測るが、総パワーで正規化した値なので静かな環境ほど大きく出る（48kHz 8秒の実測で無音0.577 > 扇風機0.336）。これで `onset_flux_multiplier` を決めると無音時に最も締める逆向きの調整になる。倍率は分あたりのimpulse数から決め、`onset_snr_delta_db` は静音中のレベルの暴れ幅（p90−p25。定常は3dB以内、会話は18.7dB）から決める。
- キャリブレーションの期待音は倍音位置の測定基準にだけ使い、測定値を期待音へ寄せない。C4のtakeをC#4の期待で測るとcent中央値は0ではなく約−100になることをテストで固定してある。期待音から60cent以上ずれたtakeは落とし、そのtakeから音色を学ばない。矯正はしない。
- validator は未知フィールドを黙って無視せず拒否する。`octave` / `octave_shift` / `midi_shift` / `frequency_multiplier` / `reference_hz` / `note_mapping` / `min_midi` / `max_midi` は入れ子のどこにあっても profile 全体を不正にする。`accepted` / `active` を import JSON の自己申告として受け取らない。raw `deviceId`、device label、saltがprofileへ出ていないことも検査する。
- environment profile は現在の live MediaStream にしか属さない。import と永続化を schema の段階で拒否し、`environmentMatchesStream` が session_id・fingerprint・sample rate family・入力設定の完全一致とtrack生存を要求する。別の端末や別の `getUserMedia` で測った noise floor を再利用すると、実際より低い床を根拠に attack を通してしまう。
- `sample_rate_family` は 44100/48000/88200/96000 をそれぞれ `hz_<rate>`、他の正の整数を `hz_other_<rate>` にする純粋関数で、近いrateへ丸めない。丸めると 44100 用の profile が 48000 の入力へ当たり、倍音位置がbin単位でずれたまま「合っている」ことになる。
- `toEngineOptions` は `generic → environment → timbre → absolute clamp` の順に options を作り、`applied` / `pending` / `clamped` を返す。実際にエンジンへ反映するのは `noise_floor_db` → `noiseFloorInitial`、`onset_snr_delta_db` → `noiseFactorStart`、`onset_flux_multiplier` → `attackFluxDb`、`minimum_observation_delta_ms` → `retriggerMinMs` の4つだけで、倍音重み・harmonic tolerance・帯域ウェイト・vibrato幅は候補採点経路の変更を伴うため `pending` として明示的に返す。黙って捨てると、profileが効いていないのに効いているつもりの評価が回る。
- ルート練習画面の入力モニターにマイク判定のユーザーチューニング UI がある: オクターブ補正（-2〜+2。自動判定後も端末固有のずれが継続する場合だけ使う最終補正）、感度（0〜100。RMS/SNRの入力ゲートだけを調整し、音名・オクターブ識別条件は変えない）、音の長さ（0〜100。onset/change/noteoff/連打間隔をミリ秒で調整。既定25 = 16分音符想定）。設定は `localStorage`（`onkan_detector_tuning`）に保存され、`detector.js` の `setTuning`/`getTuning` がエンジンの `updateOptions` へ実行中に反映する。取得後の `MediaStreamTrack.getSettings()` で端末側音声補正が残った場合は画面へ注意を出す。
- オクターブ補正は、候補選択と倍音判定が終わったraw MIDIを±12ずつ動かす決定的変換である。候補探索、confidence、octave margin、raw KPIを変えない。エンジンとイベントは補正前の `raw_note` / `raw_midi`、明示補正後の `effective_note` / `effective_midi`、表示用 `display_note` を分けて出す。
- 音響推定のanalysis rangeは105〜1500Hzで、C4〜E5の受理音域は `rawInTargetRange` / `effectiveInTargetRange` のフラグとして別に持つ。analysis range内なら受理音域外の音も状態機械で確定し、イベントとして観測できる。ただし範囲外raw候補を受理音域へ折り返さず、`effective_in_target_range` が false の発音は回答へ渡さない（練習画面の表示は「音域外」）。
- 正式KPIは常にraw MIDIを正本とし、補正非0のsessionは比較不能にする。通常練習の回答だけは、補正0ならraw、ユーザーが補正を明示した場合はeffective MIDIを使う。
- `OnkanPitchEngine.createProcessor({ sampleRate, onEvent })` はDOMもAudioContextも知らない。既定では固定hopの `pitch_observation` と互換 `legacy_detection` だけを出し、`twoStage: true` のときだけ canonical `attack` / `pitch` を追加する。時刻はsample indexとsampleRateからしか作らないので、同じPCMは128/441/4096/不規則のどのchunk分割でも同じイベント列になる。`pushSamples(samples, startSampleIndex)` は欠落・重複を黙って詰め直さず例外にする。
- ライブ (`create`) と録音リプレイ (`createProcessor`) は同じ `createTracker` を通る。状態機械の実装は一つしかない。
- full二段階modeはAudioWorkletとWorkerのfeature detection、`audio/onset-worklet.js` のmodule load、Workerからの `ready` 応答がすべて成功したときだけ使う。どれか一つでも欠けたら黙って劣化させず、`detector.getCapability()` が `legacy_pitch_only` と失敗理由を返し、画面に警告を出す。この経路では attack、timing grade、正式timing KPIを一切生成しない。
- `audio/onset-worklet.js` は音声render threadで PCM を 128 サンプルずつ絶対sample index付きで渡すだけで、音名も attack も決めない。attack判定を worklet に置かないのは実装を二重に持たないためで、ライブと録音リプレイで同じ attack sample index になることをテストで固定している。可能ならメインスレッドを経由せず、`MessageChannel` の直行portでWorkerへ流す。port を渡せない環境ではメインスレッド中継へ落ちるが、full modeであること自体は変わらない。
- `audio/pitch-worker.js` は `importScripts` で `pitch-engine.js` を読み、`createProcessor` をそのまま動かす。Worker専用の判定器は作らない。作った瞬間にライブ・録音リプレイ・KPIが別々の実装を測ることになる。
- full modeでは `requestAnimationFrame` は描画専用になる。検出はWorkletとWorkerが進めるので、rAFが一度も回らなくても attack と terminal pitch は届く。`legacy_pitch_only` のときだけ rAF が `engine.process()` を駆動する。
- full modeの音名の正本は canonical `pitch` である。accepted pitchから legacy `noteon` / `retrigger` を一度だけ派生させ、processorの `legacy_detection` からは canonical に対応物のない `noteoff` だけを配る。回答の可否判定は `detector.js` の `isAnswerable` のままで、canonical pitchはlegacy種別へ写してからそこへ入る。
- ルート版は `detector.js`、旧版は `legacy/original/eq.js` が同エンジンを利用する。エンジンを変更したら `pitch-engine.js` と `legacy/original/pitch-engine.js` をバイト一致で同期し、テストで確認すること。
- ルート練習画面では、マイク検出、画面キーボードのクリック/タッチ、物理キー入力が同じ正誤判定へ入り、正解時は表示音符にクリア演出を出す。
- ルート練習画面の入力モニターには二段階フィードバックがある。第1段は attack で即座に「鳴った」を点け、第2段は terminal pitch が届いてから音程の正誤を出す。二つを同じ枠にまとめると、体感レスポンスが音程確定の待ち時間に引きずられる。`legacy_pitch_only` のときは二段階カードを隠し、タイミング判定が無いことを画面に明示する。
- ルート画面は、落ち着いた紙面調のログイン/ダッシュボードと、旧版の集中感を引き継ぐ暗色の練習画面で構成する。
- 練習画面は音名を問題として見せず、ト音記号、五線、符頭、符幹、必要な加線で読譜問題を表示する。
- 生徒は先生からの課題を選んで練習でき、課題の `note_range` がランダム出題音域へ反映される。
- 練習終了後は、正答率、正解数、平均反応時間、見直す音を結果画面で確認できる。
- マイク判定は練習終了またはダッシュボード復帰時に MediaStream と AudioContext を停止する。
- 実ピアノがある場合は、マイク音声から音程を検知して正誤判定する。
- **マイク利用には HTTPS が必須。** `getUserMedia` は安全なコンテキスト（HTTPS または localhost）でしか動作しない。HTTP ではブラウザがマイク API を無効化するため、音声判定が使えない。
- LAN 内の別端末から実ピアノ判定を使う場合は `npm run dev:https` で HTTPS 起動し、`https://<このPCのLAN IP>:8443/` を開く。

## 3. 開発時サーバー起動

### HTTPS 起動（マイク対応・通常開発時）

```bash
npm run dev:https
```

- 初回実行時に `.certs/` 以下に自己署名証明書を自動生成する。
- デフォルトポート: **8443**
- アクセス URL:
  - この PC: `https://localhost:8443/`
  - LAN 他端末: `https://<PCのLAN IP>:8443/`
  - 検出ラボ（ログイン不要・開発専用）: `https://localhost:8443/pitch-lab/` および `https://<PCのLAN IP>:8443/pitch-lab/`
- モバイルで確実に安全なコンテキストとして扱わせるには、`.certs/onkan-dev-ca.crt` を端末へ入れて信頼する。証明書警告の単純な回避だけではマイク API が有効にならないブラウザがある。
- ヘルスチェック: `https://localhost:8443/api/v1/health`
- 開発 CA の秘密鍵が配信・漏洩した可能性がある場合は、静的配信を修正してから `npm run cert:dev -- --force` で CA と leaf 証明書を両方再生成する。

### HTTP 起動（マイク不要時・簡易確認）

```bash
npm start
```

- デフォルトポート: **8080**
- 同じPCの `http://localhost:8080/` は対応ブラウザでsecure contextのlocalhost例外となり、マイクを使える。
- LAN他端末からの `http://<PCのLAN IP>:8080/` はsecure contextではないためマイクを使えない。LAN実機はHTTPS側を使う。
- HTTPは主に画面キーボード / 物理キー入力と同一PCでの簡易確認用。

### 永続起動（Claude セッション終了後も生存させる）

PowerShell から独立プロセスとして起動:

```powershell
# HTTPS 永続起動
$env:ONKAN_HTTPS = "true"
$env:ONKAN_CERT_FILE = "$PWD\.certs\onkan-dev-cert.pem"
$env:ONKAN_KEY_FILE = "$PWD\.certs\onkan-dev-key.pem"
$env:PORT = "8443"
Start-Process -FilePath node -ArgumentList "server\server.js" -WorkingDirectory $PWD -WindowStyle Hidden

# 起動確認
curl -sk https://localhost:8443/api/v1/health
```

### 停止

```powershell
# ポート指定でプロセスを特定して停止
Get-NetTCPConnection -LocalPort 8443 | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

## 4. 現行画面

- `/`
  - ログイン画面。
  - デモ先生アカウント、デモ生徒アカウントで入れる。
  - 先生: 生徒管理、課題作成、進捗確認。
  - 生徒: 課題確認、ランダム音符の読譜トレーニング、履歴確認。
  - 練習画面は旧版の鍵盤表現を流用し、クリック/タッチと A/W/S/E... の物理キー入力に対応する。
  - 練習後は結果画面で正答率、反応時間、見直す音を確認する。
- `/legacy/original/`
  - 初回コミット `8a8d570` から復元した旧版読譜トレーニング。
  - 今後の本流 UI と体験の基準。
- `/pitch-lab/`
  - 音程検出の開発専用評価画面。開発環境で `ONKAN_ENABLE_PITCH_LAB` を有効にしたときだけ配信する。
  - ログインなし、1回のマイク開始で17半音を昇順に評価し、JSONL/CSV を端末へ保存する。
  - 二段階カード（attack / pitch）、任意のPCM録音、WAV保存を持つ。録音とWAV保存は full 二段階のときだけ有効になる。
  - 生徒向け画面ではないので、本番導線から参照しない。

## 5. アカウント構成

- 現行は試験運用向けのデモログイン。
- 先生アカウント
  - 生徒管理。
  - 課題作成。
  - 学習進捗、正答率、苦手音、練習履歴の確認。
- 生徒アカウント
  - 読譜トレーニング。
  - スコア、履歴、進捗の確認。
  - 実ピアノまたは画面キーボードでの練習。
- 公開運用前には、デモログインを本番認証に置き換える。
- デモ API でも、先生は自分に紐づく生徒の課題、結果、進捗だけを操作・参照できる。

## 6. トレーニング方針

- 基本練習
  - ランダム音符を表示する。
  - 表示された音符を実ピアノまたは画面キーボードで答える。
  - 正解・不正解を記録し、一定問数で結果を保存する。
- 曲練習
  - 古い有名曲や教材曲のうち、著作権・編曲・譜面データの利用条件を確認できたものを扱う。
  - 目的は音楽ゲーム化ではなく、楽譜を読みながら音を探せるようになること。
- 評価
  - スコアだけでなく、正答率、反応時間、苦手音域、継続回数を重視する。
  - 先生が生徒に説明しやすい履歴表示を優先する。

## 7. 現行構成

- ルート読譜トレーニングアプリ
  - `index.html`
  - `styles.css`
  - `app.js`
  - `pitch-engine.js`
  - `detector.js`
  - `monitoring.js`
- 二段階検出の production 資産（通常画面と lab が共有する）
  - `audio/onset-worklet.js`
  - `audio/pitch-worker.js`
- キャリブレーション（schema と validator のみ。まだ検出経路から呼ばれず、静的配信もしない）
  - `pitch-calibration.js`
- 旧版読譜トレーニングアプリ
  - `legacy/original/index.html`
  - `legacy/original/styles.css`
  - `legacy/original/pitch-engine.js`
  - `legacy/original/eq.js`
  - `legacy/original/piano.js`
  - `legacy/original/score.js`
  - `legacy/original/training.js`
  - `legacy/original/wav/*.wav`
- 音程検出ラボ（開発専用）
  - `pitch-lab/index.html`
  - `pitch-lab/styles.css`
  - `pitch-lab/core.js`
  - `pitch-lab/app.js`
  - `pitch-calibration.js`（lab の環境キャリブレーションだけが読み込む。production では404）
- バックエンド
  - `server/server.js`
  - 静的配信はルート画面、`audio/`、`wav/`、`legacy/original/` の必要なフロント資産だけを明示許可する。`.certs/`、`.git/`、`server/`、`data/runtime/`、設定・テスト・文書は配信しない。
  - `pitch-lab/` の4ファイルは開発環境で `ONKAN_ENABLE_PITCH_LAB` が有効なときだけ追加で許可する。ディレクトリ配信、catch-all、パス結合は追加しない。
- 開発用 HTTPS
  - `scripts/ensure_dev_cert.js`
  - `scripts/dev_https.js`
  - `.certs/` はローカル生成物でコミットしない。
- データ
  - `data/songs.json`
  - `data/charts/*.json`
  - `data/runtime/state.*.json`
- ドキュメント
  - `README.md`
  - `TECH_SPEC.md`
  - `docs/PITCH_DETECTION_COMPLETION_PLAN.md`
  - `docs/PITCH_LAB_SPEC.md`
  - `docs/PITCH_CALIBRATION_SPEC.md`
  - `docs/PITCH_EVAL_PLAN.md`
  - `tasks.json`
  - `tasks`

## 8. 現行 API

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

## 9. 実運用前の残作業

- デモログインを本番認証に置き換える。
- パスワード保存、セッション管理、CSRF 対策を実装する。
- 先生向けの課金導線と Stripe 本接続を行う。
- 生徒・課題・履歴データの本番 DB 移行を行う。
- 利用可能な曲・譜面データの権利確認と登録フローを整える。
- 実機ノイズ計測と FPS 計測を行う。
- `docs/PITCH_EVAL_PLAN.md` の複数モバイル・距離・強弱・家庭ノイズ・連打マトリクスを満たすまで、音検知を「商用レベル達成」とは扱わない。
- 独自ドメイン、DNS、証明書、公開サーバーはユーザー側で準備する。

## 10. 実装時の注意

- 実装変更時は `AGENTS.md` を更新する。
- `tasks.json` をタスク正本として扱う。
- `.local.json` はローカル実行時の状態ファイルなのでコミットしない。
- `.certs/` は開発用 HTTPS 証明書のローカル生成物なのでコミットしない。
- 曲を追加する場合は、著作権・編曲・楽譜データの利用可否を確認してから入れる。
- マイク利用は HTTPS または localhost の安全なコンテキストが必要。
- 音検知変更時は `npm test` と `npm run report:pitch` を実行する。合成回帰と同梱WAVは退行防止であり、実機マイク評価の代替ではない。
- 音検知の閾値・係数は、再現する失敗録音または決定的fixtureを先に追加してから変更する。期待音を検出器へ渡さず、同じPCMでbefore/afterを比較する。
- 回答してよいイベントかどうかの判定は `detector.js` の `isAnswerable` を正本にする。`app.js` やlabに別の固定margin・固定閾値を置かない。
- `tests/detector.test.js` は最小のブラウザ相当環境で `pitch-engine.js` と `detector.js` を実際に読み込み、クリッピング、受理音域外、オクターブ補正の回答経路を検証する。合成トーンの生成は `tests/helpers/tone.js` を共有する。
- `tests/octave.test.js` は `tests/fixtures/pitch/octave-cases.js` の6音色 × 17半音 × 44.1/48kHz を `createProcessor` へ流し、octave error 0件、accepted accuracy 99.9%以上、coverage 99%以上を固定する。対照群3音色の完全一致と、train（偶数MIDI）/holdout（奇数MIDI）の乖離が3ポイント以内であることも検査する。オクターブ判定の係数を変えたらこのテストと `npm run report:pitch` の「Octave corpus by timbre」表の両方を確認する。
- `tests/noise.test.js` は `tests/fixtures/pitch/noise-cases.js` の10シーン（無音・扇風機・空調ハム・衝撃音・会話・扇風機下の単音・減衰途中の打ち直し・8分連打・16分連打・雑音急変）を44.1/48kHzで `createProcessor` へ流し、false attack 0.1回/分以下、false accepted 0.05回/分以下、no-output 2%以下、duplicate 0.1%以下、8分連打 recall 95%以上、16分連打 recall 90%以上、attack誤差 p50 8ms・p95 20ms以下を固定する。採点は `tests/helpers/noise-kpi.js` を `npm run report:pitch` と共有する。会話シーンだけは false attack をゲートにせず記録のみとし、C4〜E5のanswerableなpitchにならないことをゲートにする。音節onsetは物理的に本物の立ち上がりであり、完成計画3.2が抑制を約束しているのは定常雑音と短い衝撃音だけだからである。
- 入力ゲートの係数を変えたらこのテストと `npm run report:pitch` の「Noise, decay and repeated strikes」表の両方を確認する。fixtureを緩めて通さないよう、`repeat_sixteenth` と `decay_and_restrike` は前の音が環境音より12dB以上残っていること、`repeat_eighth` は16打鍵が250ms間隔で前の音が無音になっていないことをテストで固定してある。`repeat_eighth` の残響が小さいのは、ペダルを踏まない連打では離鍵でダンパーが弦を止めるためで仕様どおりである。
- `tests/two-stage.test.js` は `createProcessor` の attack/terminal を直接検証する。1打鍵1attack、attack毎に必ず1件のterminal、締切超過なし、chunk境界不変性、二段階offのときcanonicalが出ないことを固定している。
- `tests/two-stage-browser.test.js` は `audio/onset-worklet.js` と `audio/pitch-worker.js` を実際に読み込み、worklet が PCM 転送しかしないこと、worker の出力が `createProcessor` 直呼びと完全一致すること、full / 非対応 / module load 失敗の三経路、rAFを一度も回さなくても検出が進むことを固定している。
- 二段階の閾値・窓数を変えたら `npm run report:pitch` の「Two-stage detection」表を確認する。orphaned attacks は 0、over deadline は 0 を維持すること。
- `tests/pitch-lab.test.js` は `pitch-lab/core.js` を直接呼ぶ単体検証に加えて、`tests/helpers/lab-dom.js` が `pitch-lab/index.html` から実在する id だけを持つ最小 DOM を作り、`index.html` の script 順どおりに4ファイルを読み込んで起動まで通す。app.js が存在しない id を参照したら失敗する。
- lab の配信条件を変えたら `tests/api.test.js` の3プロセス（lab有効／lab無効／production）をすべて更新する。lab を有効にしても allowlist を広げないこと、production で `/pitch-lab` 系が404かつ `pitch-engine.js` / `detector.js` が200であることを必ず確認する。
- キャリブレーションは周波数倍率、MIDIバイアス、オクターブ変換、期待音への寄せをしてはならない。`tests/calibration.test.js` がこれを schema 側（禁止フィールドの深い走査）と実挙動側（同じPCMで profile 適用の有無を切り替えても `rawMidi` が変わらないこと）の両方で固定する。schema だけで守ると、適用コードが別経路で音名を動かしても気づけない。
- 外部評価音源は出典、license、checksum、再配布可否を記録し、NC限定データを許諾なしで商品開発の評価へ使わない。
- 外部コーパスの台帳は `data/pitch-eval/sources.json` が正本で、`scripts/run_pitch_corpus.js` は台帳に無い音源を1バイトも読まない。sha256 が合わない書庫も読まない。生の書庫と規約キャプチャは `.gitignore` で Git の外に置くので、このrunnerの実行はローカル評価でありCIのゲートではない。CIが守るのは `tests/corpus.test.js`（台帳の必須項目、NC限定データの用途制限、checksumゲート、分割の漏れ、レポート命名、WAV復号、baseline比較）である。
- コーパスのWAVは打鍵の瞬間から始まるが、実機のマイクは打鍵より前から開いている。よってrunnerは各ファイルの前に決定的な助走区間（1200ms、振幅0.0004、seed固定）を必ず入れる。助走なしで流すと起動直後750msの静音校正が音そのものをノイズフロアとして学習し、ゲートが自分で自分を埋めて全件no-outputになる。これは検出器の欠陥ではなくリプレイ手順の欠落なので、エンジン側の係数では直さない。助走が校正時間より短くなっていないことは `tests/corpus.test.js` が固定している。
- 採点語彙は `pitch-lab/core.js` の `classifyDetection` を共有する。runnerに二つ目の判定器や二つ目の採点定義を作らない。engineのterminal pitchはcamelCase、labはsnake_caseなので、runnerの `toLabPitchEvent` がその写像を担う。ここが壊れると検出が当たっていても no_output に化けるため、写像はテストで固定してある。
- train / holdout は録音・楽器の単位でだけ切る。フレーム単位で切ると同じ録音の別フレームが両側に出て holdout が holdout でなくなる。分割はhash任せにせず台帳の `split_policy` に名前で書き、綴り間違いでholdoutが空になる事故は `checkSplitPolicy` が落とす。
- レポート名は timestamp + engine ID（`pitch-engine.js` の sha256 先頭12桁）+ dirty marker にする。同日に2回走らせても上書きされない。dirty のレポートはコミット済みの状態を指さないのでリリース証拠にしない。
- LAN 常駐前は、health だけでなく `/.certs/`、`/.git/`、`/server/`、`/data/runtime/` が非200であることを確認する。
