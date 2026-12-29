# Onkan Web Service 現行実装仕様・開発方針（2026-08-09）

## 1. 目的

- このファイルは、エージェント作業時の現行実装の事実ベース仕様と今後の開発方針を定義する。
- 実装変更時は、このファイルも更新する。

## 2. プロダクト方針

- Onkan の中心価値は「ピアノ学習者が楽譜を読めるようになる」こと。
- 収益化・利用シーンの主対象は、ピアノの先生とその生徒。
- 現行ルート画面は 2026-09-26 に全面的に作り直した「読譜手帳」である（旧ルート画面は捨てた）。思想は「紙の楽譜を読む練習」。音符は流さない。1 ページ（一音、または 4/4 の 1 小節）を左から右へ読み、読み終えたらページをめくる。正解には先生の赤ペンの丸、読み違えにはレ点と「どこを弾いたか」を薄く書き添え、よく読めた回にははなまる、練習ごとにシールを 1 枚渡す。クラシックなピアノ教室の作法（はなまる・スタンプ・シール・宿題）をそのままゲームの手応えにしている。
- 譜面は `ui/notation.js` が SVG で彫る。単位は譜線の間隔（1 間 = 10 ユーザー単位）で、太さ・長さは SMuFL の推奨値（譜線 0.13 / 符幹 0.12 / 加線 0.16 間、符幹 3.5 間、符頭は -20° 傾けた楕円）に寄せ、第 3 線以上は符幹を下向きにする。ト音記号は Google Fonts の Noto Music の U+1D11E で、Noto Music は基準線から上 5.3 間・下 1.7 間なので 0.92 間下げて SMuFL（Bravura）と同じ位置に置いている（実測）。**音符を記号として軽く扱わない。** 譜例を器いっぱいに引き伸ばさず、`space`（1 間の px）で紙の上の大きさを保つ。`space` から SVG の幅を出す式は `applySpace` の 1 か所だけにあり、`engrave` / `engraveBars` の `space` と、彫った後に箱へ合わせる `fitScore` が同じ式を通る。
- 段階は `ui/curriculum.js` の 9 ステップ（ド・レ・ミ → ドからソ → 線の音 → 間の音 → ト音記号全部 → となりへ動く小節 → とぶ小節 → シャープ → 初見）。正解率 85% 以上でスタンプ、3 つで次へ。出題は音ごとの誤答率と読む速さで重みを付け、同じ音を続けない。手帳（音ごとの記録・段階・曲・シール・練習した日）の正本はサーバーの `notebooks`（2026-12-08、WP-4a）で、画面は 2026-12-09 から（WP-4b）練習の終わりに D5 の形の結果（`client_result_id` つき。mode は `single_notes` / `measure_reading` / `song_reading:<曲 id>`）を `POST /api/v1/training-results` へ送り、サーバーが決めたスタンプ・クリア・シールで結果画面を出す。`ui/store.js` が端末に持つのは、すぐ表示するための写し（サーバーの手帳と同じ形 + 端末ごとの設定）と、送れなかった結果の置き場だけである（10 章「手帳の同期（画面）」）。先生の宿題は note_range（譜表で 2 回さわって選ぶ）と mode（`single` / `measure`、♯を混ぜるときは `_sharps` を付ける）で出す。
- 「曲で読む」（`ui/songs.js`）は誰もが知っている曲の旋律 11 曲（きらきら星・メリーさんのひつじ・ちょうちょう・かえるの合唱・よろこびの歌・ロンドン橋・フレール・ジャック・ジングル・ベル・アルプス一万尺・家路・エリーゼのために冒頭）。**作曲者の没後 70 年を過ぎた曲と作者不詳の民謡だけを入れ、歌詞は載せない**（日本語の訳詞には著作権が残るものがある。チューリップ〈井上武士、1974 年没〉のような日本の童謡は入れない）。旋律は原曲どおりで、判定器の受理音域 C4〜E5 に収めるための移調だけをする。曲はランダムに出さず、楽譜の小節を順に読む（広い画面は 1 ページ 2 小節、640px 以下は 1 小節。弱起は次の小節と同じページ）。リズムは採点しない（読譜の練習であって音ゲーではない）が、譜面は音価どおりに彫る。`ui/notation.js` の `engraveBars` が二分・全・付点・八分・十六分、連桁（x/4 は 1 拍ごと、x/8 は小節ごと）、Noto Music の休符、調号（ト長調）、小節内の臨時記号とナチュラルを描く。休符の字形は Noto Music の墨の範囲を実測して置いている。結果画面では曲の全体を同じ縮尺の段で見せ、「聴いてみる」で旋律を鳴らす。曲ごとの最高正解率は手帳の `songs` に持ち（正本はサーバー）、練習結果の mode は `song_reading:<曲 id>`。曲を足すときは `tests/songs.test.js`（音域・小節の長さ・ページ分け）を通すこと。
- マイクで聴いている間は、画面鍵盤のピアノ音を鳴らさない（自分の出した音を拾って二重に答えないため）。ページをめくる 0.26 秒の間は入力を受け付けない（前のページの音符が見えているのに次のページの音符で採点してしまうため）。**正解の後、次の音が「いまの音」になるまで（小節の中は 0.14 秒、ページの最後はめくり終えるまで）も答えを受け付けない**（`pr.advancing`。正解で立て、`setCurrent` で外す。2026-12-09、WP-4b）。受け付けると二度押しが同じ音への 2 回目として間違いに数えられ、`advance` の予約が二重になって音やページを飛ばし、最後のページを越えると練習が止まって結果が送られなかった。`advance` は次の音・ページを予約した時点で決め、発火した時にまだその手前にいるときだけ進む（予約が 2 つあっても 1 つぶんしか進まない）。最後の音に答えた後（`pr.done`、結果画面まで 0.7 秒）の「×」は何もしない。`finishPractice` には予約した時点の練習を渡す。**遅れて走る処理は、予約した時点の練習がまだ `app.practice` かを確かめてから画面を書き換える**（WP-4b の確認の F1 で直した）。めくりの 0.26 秒の後に新しいページを描く `showPage` の `render` は、その間に「やめる」と、もう無い練習へ `setCurrent(0)` をかけて例外になり（エラー報告へ送られる）、すぐ次の練習を始めていると次の練習の `advancing` を外して同じ音の 2 回目を正解に数えた（13 問・108% の結果がサーバーに 400 で断られた）。ほかに確かめたもの: `advance` の 2 つの予約、結果を送り終えた後の `renderResult`（練習の画面がほかへ移っていたら描かない）、送信が 1 秒を超えたときの一言、確かめの欄の Escape の聞き手（欄が「つづける」「やめる」を通らずに消えたら自分を外す）。`fitPracticeScore`（`resize`）・`heardAttack`・`heardPitch` はもともと `app.practice` を読み直す。
- **練習画面の譜面は、画面の高さと幅の両方から 1 間を決める（2026-12-07、WP-1）。** `.practice` を画面の高さに固定し（`height: 100dvh`、中段は `minmax(0, 1fr)`）、`app.js` の `practiceScoreBox` が中段から数・言葉の欄・紙の余白を引いた箱を測り、`ui/notation.js` の `fitScore` がそこへ収まる最大の `space` を SVG の幅として書く（上限 `PRACTICE_SPACE_MAX` = 32px）。`min-height` に戻すと譜面が中段を押し広げ、`width: 100%` で器いっぱいに伸ばすと幅の広い画面ほど背が高くなる。どちらも鍵盤が画面の外へ落ちる（2026-12-06、1024×768 で SVG の高さ 1096px、鍵盤が y=1322）。
- 向きや窓の大きさが変わったら（`resize`）、いまのページを**描き直さずに**幅だけを置き直す。赤丸・レ点・薄く書いた音符・いま読む音符がそのまま残るので、見えている音符と採点する音符が食い違う瞬間が無く、置き直しの間に入力を止める必要も無い。めくりの最中（`pr.score = null`）は何もせず、めくり終えたページを描くときに新しい大きさで合わせる。置き直しは `requestAnimationFrame` へ回さない（画面に出ていない間 rAF は止まり、向きを変えた直後に古い大きさのまま残る）。曲の 1 ページあたりの小節数は練習の開始時に決めたまま変えない（どこまで読んだかがずれる）ので、横向きで 2 小節のページを始めてから縦にすると小さくなる（375 幅で 1 間 8px）。
- 背の低い横長の画面（`max-height: 500px` かつ横向き。スマホの横向き 812×375 など）では、上の帯と余白を詰め、数と言葉を譜面の下の一段にまとめ、鍵盤を最低 84px にする。詰めないと 1 間が 8px を切る。640px 以下の幅では言葉の欄を 2 行ぶん取っておく（長い言葉が出た瞬間にあふれて縦のスクロールが出るため）。めくりで紙が横へ 34px ずれるので `.practice` は横だけ `overflow-x: clip` で切る（スマホで画面が一瞬縮んでいた）。
- 実測（2026-12-07、一音 / 小節 / 曲「きらきら星」の 1 間 px）: 375×812 28.9 / 12.7 / 12.7（曲は 1 小節 1 ページ）、812×375 14.1 / 14.2 / 14.2、768×1024 32.0 / 26.6 / 16.9、1024×768 26.1 / 26.1 / 19.5、1280×800 27.6 / 27.6 / 19.3、800×600 21.1 / 21.1 / 17.6。どれも縦のスクロールが無く、鍵盤の下端と低いド・高いミが画面の中にある。**狭い縦長の画面の小節と曲は幅で決まる**（375 幅で 12.7px、変更前と同じ。最も小さいのはエリーゼのための弱起のページで 8.4px）。ここを大きくするには音符の間隔を詰めるなど彫りを変える必要がある。
- 旧ルートの流れる譜面ゲームは本流ではない。新規開発では原則として伸ばさない。
- 今後の本流は、旧版アプリ `legacy/original/` の読譜トレーニング体験を発展させる。
- メイン画面の雰囲気は、旧版の落ち着いた授業向け UI を踏襲する。
- 生徒が家にピアノを持っていない場合でも、画面上のキーボードで疑似トレーニングできることを重視する。
- ルート練習画面の画面キーボードは、旧版の白鍵/黒鍵を重ねる 17 鍵 UI と WAV 再生を本流側へ流用している。
- ルート練習画面は、旧版のイコライザー風 FFT 表示と検出音表示を本流側へ流用している。
- 現在の最優先ゴールはクローズドβの公開である（2026-12-06 決定）。先生が月額を払う形で収益化し、まず先生 5〜10 人に無料で使ってもらって、続くと確かめてから課金を入れる。実装順、設計の決定、完了条件は `docs/RELEASE_IMPLEMENTATION_PLAN.md` を正本とする。
- 音程検出はクローズドβに足りる水準にあるので、係数と閾値は実利用者の失敗の記録が集まるまで動かさない。**例外が 1 つある（2026-12-23 にユーザーが認めた）**: PR #3 の音割れの判定（フィルター後の振幅 0.985 ではなく、フィルターの前の入力がデジタルの上限に達した割合で数える）は、44.1/48 kHz の普段の端末でも判定を変えるが、そのまま残す。実録音 54 本で答えが 1 つも変わらず、低いレートの端末で答えが出ない問題も直るため。音程検出の完成仕様と実装順は `docs/PITCH_DETECTION_COMPLETION_PLAN.md`、評価画面は `docs/PITCH_LAB_SPEC.md`、キャリブレーションは `docs/PITCH_CALIBRATION_SPEC.md`、KPIと実機ゲートは `docs/PITCH_EVAL_PLAN.md` を正本とする。
- マイク判定は共有エンジン `pitch-engine.js`（`OnkanPitchEngine`）で行う。4096 サンプル（約 34 kHz 以上の入力の場合。それより低いレートでは窓と hop のサンプル数を縮める。10 章）の MPM（NSDF の正の lobe ごとの key maximum）で複数の周期候補を出し、同じFFTサイズ・同じfilter経路にある別のAnalyserNodeから平滑化なしのスペクトルを読み、dBから線形パワーへ戻して再評価する。時間波形とスペクトルは別々に順次取得するため、同一PCM窓である保証はない。基音、素数次を含む倍音列、奇数/偶数倍音の構造、下側のサブハーモニック、1位/2位スコア差、同音名の別オクターブ候補差を別々の証拠として扱う。候補差が不足するフレームは推測せず `ambiguous` として棄却する。候補プールは NSDF の候補に加えて周期の `PERIOD_PROBE_RATIOS`（2, 3, 4）倍・分の1を実測支持つきで足す。2倍だけでは足りない。NSDF は真の周期の整数倍でも高い clarity を返すので3倍・4倍へ落ちることがあり、実測では大きく外した120件の大半が正確に f/3（E4→A2、G4→C3、A4→D3）と f/4 で、そのとき正解音は候補にすら入っていなかった。候補に無いものは後段でどれだけ正しく採点しても選べない。
- オクターブ判定は上下対称に行う。1オクターブ下を否定する `evenOnlyPenalty` と1オクターブ上を否定する `subharmonicSupport` は、どちらも「候補の奇数倍音位置にエネルギーがあるか」という同じ事実を反対側から見たものなので、`OCTAVE_EVIDENCE_WEIGHT`（1.00、score の正の項の合計と同値）を両側へ等しく掛ける。片側だけ弱めると検出器に高いオクターブを選ぶ偏りが残る。`evenOnlyPenalty` は「偶数次より弱い」ではなく「奇数次が雑音床に埋もれている」度合い（`ODD_PARTIAL_PRESENT_MAG` = 0.10、最強倍音より -20dB）でゲートする。偶数次が優勢でも奇数次を残す音色（エレピ、4'主体のオルガン）は実在するので、差だけで減点してはならない。`SUBHARMONIC_LEAK_MAG`（0.02）は同梱実録音での実測漏れ量（最大0.0013）と本物の1オクターブ上候補（最小0.19）の間に置く。合成コーパスの漏れ量だけを見て詰めない。探索音域は105〜1500Hz、受理音域はC4〜E5で、上下の音域外音を受理範囲へ折り返さない。音名は最も近い半音へ `Math.round()` し、各MIDI音の区間は概ね -50 cent以上、+50 cent未満になる。
- 環境音として noise floor へ学習してよいのは、確定音も候補音も無い `silent` フレームで、かつ離鍵から `noiseFloorHoldMs`（400ms）が経過したものだけである。離鍵直後はまだ弦が鳴っているので、そこを環境音として覚えると閾値が上がり、次の弱い打鍵を自分で埋めてしまう。
- 環境の急変判定は noise floor の学習より広い範囲で回す。ユーザーの演奏と呼べるのは受理音域内で保持している音だけで、それ以外のフレームは環境として `noiseSurgeTrackMs`（250ms）の追従で見る。ここを学習条件と同じにすると、受理音域外のハム（124Hzを `B2` として掴んだ状態など）が `held` のまま続くあいだ環境追従が止まり、以後どれだけ環境が変わっても二度と検出できなくなる。受理音域外の音を状態機械で確定させること自体は仕様なので、直すのは状態機械ではなく環境追従側である。
- 環境レベルが noise floor の `noiseSurgeRatio`（5.0倍）を `noiseSurgeConfirmMs`（900ms）超え続けたら、閾値を跳ね上げる代わりに `calibration` イベントの `needs_recalibration` を出す。`noiseSurgeReleaseRatio`（3.0倍）まで戻るまで再通知しない。`calibration` は `started` / `ready` / `failed` / `needs_recalibration` を持ち、`failed` は校正窓が終わる時点でクリッピングしている場合で、そのときは黙って採用せず測り直す。`calibration` は音名を持たないので `onEvent` の音名ストリームへは混ぜず、`detector.js` の `onCalibration` で購読する。
- 起動後750msは静音校正を行い、公称8秒の log-RMS 下位25%点から適応ノイズフロアを求める。ただし履歴は最大480点なので、90/120Hzで毎frame処理される場合の実効窓は約5.3/4秒になる。silent→pending→held、音変更、noteoff、同音再トリガーはフレーム数ではなくミリ秒で管理し、判定解析は18ms以上の間隔に制限する。held中の同音名・別オクターブへの変更は通常の音変更より長く確認し、短い揺れを無視する。候補が曖昧なら「判定保留」を表示し、回答イベントを出さない。
- 現行の音声処理呼び出しは `requestAnimationFrame` 駆動である。`detector.js` は既存の `onDetection` に加えて、現行の `noteon` / `retrigger` / `noteoff` をそのまま配る `onEvent(callback)` と、既定100ms間隔へ間引いた診断フレームを配る `onFrame(callback)` を公開する。診断は `setDiagnostics({ enabled, frameIntervalMs })` で切り替え、候補内訳、runner-up、各gateの通過可否、`reject_reason`（`clipped` / `noise` / `ambiguous` / `out_of_range`）を出すが、判定結果は変えない。新APIは `noise_floor` と `start_gate` を別々に出し、`threshold` という名前を使わない（`onDetection` の payload は互換のため `threshold` を保持する）。
- 検出は二段階である。第1段の `attack` は音が鳴った瞬間だけを出し、音名を持たない。第2段の terminal `pitch` は同じ `attack_id` で後から届き、そこで初めて音名が決まる。`attack` から terminal までは `pitchDecisionDeadlineMs`（既定250ms）が締切で、締切の時点で答えが出かけている打鍵に限り `pitchDeadlineExtensionMs`（50ms）だけ一度延ばす。上限（300ms）までに確定できなくても必ず1件 `status="timeout"` を出す。attackがterminal無しで残ることはない。
- 第1段は `createAttackDetector` が唯一の実装である。短窓 log-RMS の立ち上がりだけを見て、4096点のNSDF/FFTを使わない。判定は絶対sample index上の固定hop境界でだけ行うので、chunk境界にも描画FPSにも依存しない。立ち上がりを検出したら基準値を現在値へ引き上げ、不応期中は判定せず基準だけを上へ追従させる。これをしないと同じ1打鍵から attack が繰り返し出る。
- 立ち上がりの判定は二段になっている。候補は「基準より `attackRiseDb`（7.5dB）高い」だけでなく「`attackFluxLookbackMs`（23ms）前より `attackFluxDb`（6.0dB）跳ねた」ことも要求し、確定は「`attackConfirmMs`（30ms）後にまだ `attackSustainDb`（5.0dB）残っている」ことを要求する。前者だけだと空調が入るような数百msかけた環境変化を拾い、後者だけだと環境音の中で常時揺れている帯を拾う。持続確認は机の打音や鍵盤の機械音のように数ミリ秒で崩れる衝撃音を落とす。報告する `sampleIndex` は候補を立てた時点のままなので、確認時間は emit を遅らせるだけで attack 時刻を動かさない。確認の30msは terminal の最初の窓（attack + 4096サンプル ≈ 93ms）より内側なので pitch 遅延も変えない。`attackFluxDb` はこのコーパスで最も弱い実打鍵の8.2dBと空調立ち上がりの6.4dBの間に置く余地があるが、余裕が1.0dBしか残らないので上げない。実機のピアニッシモの打ち直しを落とす損失の方が大きい。
- 立ち上がりは「低域の取り分」でも落とす。`attackLowFreqHz`（120Hz）以下の RMS が、判定に使う 90-3000Hz の RMS より `attackLowFreqRejectDb`（0dB）以上大きい窓は候補にしない。低域は上流の highpass より**前**の生信号から測る。highpass の後では落としたい成分自体が薄まり、比として使えない。実打鍵はこの比が -12〜-17dB（中央値、3端末・mf/弱音/連打で一致）、端末由来の低域うなりは -1dB 付近に出るので、10dB 以上の余裕がある。閾値ではなく比なので、基準の高さに依らず連打にも減衰にも中立である。
- 第2段は attack sample index を起点に `pitchWindowHopSamples` ずつ窓をずらし、`pitchAgreementWindows` 窓で同じ raw MIDI が揃うか、`pitchFastAcceptMargin` / `pitchFastAcceptOctaveMargin` を満たす窓が出たときだけ受理する。即時受理は**2窓目以降にだけ許す**（雑音床の `pitchStabilityBypassRatio` 倍を超える大きな打鍵でも同じ。以前は大きな打鍵だけ1窓目で確定でき、実録音の R5G では f/3 や部屋の低域を掴んだ音域外の確定が 1 窓目で出ていた。禁止して音域外の確定は 101→76 件）。1窓目は attack から85ms（約 34 kHz 以上の入力の場合）で立ち上がりの過渡しか入っておらず、実測ではビブラフォンやオルガンで正解音が候補にすら現れないまま部屋の低域が大差で勝って確定していた。2窓目以降では同じ打鍵が正しく解決する。受理条件は通常の identity gate より厳しいので、受理範囲は広がらず確定時刻だけ早くなる。
- **第2段の受理は半音の格子の上でだけ行う。** 推定周波数が最寄りの半音から `pitchTuningToleranceCents`（25cent）より外れている窓は、identity を通っていても受理の材料にしない。実録音 2522 打鍵で、正しく聞き取った答えは格子から ±20cent に 98.6% が収まり、±25cent を超えるのは 0.7% だけだった。生活雑音への答えは 69% が ±25cent の外にあった。打鍵された弦（電子ピアノの音源も）は格子の上で鳴り、声や物音は格子と無関係に鳴る。これだけで生活雑音の誤受理は R5G 0.97→0.32、chromebook 1.62→0.16回/分になり、正答は +1.1pt 増えた（当てずっぽうの早い確定が減るため）。0 で無効。
- **格子の位置は演奏から推定する（`pitchTuningAuto`）。** 調律していないピアノは全体で 20〜30cent ずれていることがあり、A4=440Hz 固定の格子で ±25cent を課すと一つも答えられない（実録音を -30cent ずらした模擬で exact 78.7%→25.2%）。推定には格子で落とす**前**の窓を使う。落とした後の答えだけを材料にすると、ずれた楽器は一度も答えないので永久に学べない。材料にするのは clarity 0.9 以上・雑音床の 4 倍以上・同じ音で 2 窓以上 10cent 以内に揃った打鍵だけで、ずれは ±50cent で一周するので角度で平均する。A4=440Hz を事前分布として 8 件ぶん持たせる。3 件ぶんでは生活雑音だけの録音で基準が 19cent まで流された。-30cent の楽器は 4 打鍵ほどで追いつき、同じ模擬で exact 85.2%（固定格子なら 25.2%）。推定値は terminal pitch の `tuningReferenceCents` に出る。**格子を寄せても音名の丸めは動かさない**（raw MIDI はいつも A4=440Hz 基準）。外から基準を与えるときは `pitchTuningReferenceCents`。
- **揃いの良い打鍵は span を待たずに受理する（`pitchSteadyWindows` 3）。** 連続 3 窓が同じ raw MIDI・互いに 5cent 以内・格子から 12cent 以内・clarity 0.8 以上なら、`pitchStabilitySpanMs`（80ms）を満たす前でも受理する。減衰の速い音色（ハープシコード）や録音レベルの低い端末では、音名がはっきり取れているのに 80ms が揃う前にゲートを割っていた。これを外すと実録音の exact は -4.6pt（timeout 139→261）。4 窓にすると -2.2pt で、生活雑音の誤受理は 4→2 件/12 分。**格子判定と組で入れること。** 格子判定を外してこれだけ残すと生活雑音の誤受理が 5→18 件/12 分に増える。
- `rmsAbsoluteMin` は 0.0008（以前 0.0015）。絶対の下限は端末の録音レベルに比例して効くので、録音レベルの低い R5G では音名が取れている打鍵が減衰の途中でゲートを割って timeout していた（0.0015 に戻すと R5G の exact 82.7%→77.9%、全体 -1.9pt）。雑音への備えは雑音床に対する倍率 `noiseFactorStart` が受け持つ。`detector.js` の感度つまみは既定 50 でこの値になるように `0.0014 - 0.0012 * s` へ変えた。attack 段もこの値を使うので、静かな部屋の attack は R5G で 7.97→9.63回/分に増える（実機では合否に使わない指標。合成 negative コーパスは 0 件のまま）。
- `pitchDeadlineExtensionMs`（既定 50、2026-09-26 に利用者の判断で有効化）は、締切の時点で直前の窓が受理条件を満たしかけている打鍵に限り、締切を一度だけ延ばす。50 にすると実録音の exact は 88.9%→91.6% に上がる（残る timeout の大半は 08-16 の弦・ハープシコードで、250ms を過ぎてから音名が立つ）が、attack→pitch の p95 が 213→256ms に伸び、生活雑音の誤受理が 5→6 件/12 分に増える。T-605 の締切は「250ms、答えが出かけていれば 300ms」に変わった。`tests/two-stage.test.js` と `npm run report:pitch` の締切の検査は「締切 + 延長」を上限にしている。attack event の `pitchDeadlineMs` は延長込みの上限（300）を出す。
- **1 位の候補が同じ高さに居続けた打鍵は、窓ごとの候補差が閾値を割っていても受理する（`pitchConsensusWindows` 5、2026-11）。** 弱い打鍵や減衰の速い音色では、推定周波数は ±2cent で格子の真上に居続けるのに、整数分の 1 の幻候補（f/3・f/4・f/5。スペクトル上の支持は雑音だけ）との差が 0.03〜0.15 を行き来し、identity が窓ごとに点いたり消えたりする。連続を要求する既存の規則はそのたびに数え直すので、8 窓ずっと同じ音名でも締切へ落ちていた（確かめられた初打 1910 件の timeout 22 件のうち 12 件）。連続 5 窓（窓の終端で 85ms、信号では 171ms）にわたって 1 位の候補が同じ raw MIDI・互いに `pitchConsensusCents`（6）以内・格子から `pitchConsensusTuningCents`（10）以内・clarity が持続条件以上・rms が持続ゲート以上なら受理する。締切の延長は「あと延長ぶんの窓で合意が成立しうる」打鍵にだけ与える。**票が 1 つ立っただけで延ばしてはならない。** 延長は既存の受理規則にも窓を足すので、雑音の attack が 2 窓ぶん余計に試されて通る（実測: 生活雑音の録音で延長された 10 窓目に D#4 が通った）。0 で無効。
- 合意には守りが 2 つ付いている。どちらも外すと実録音で破れることを `tests/consensus-strikes.test.js` で固定してある。(1) **2 位の候補が 1 位の整数倍にいる窓は票にしない**（`pitchConsensusHarmonicCents` 40）。NSDF は真の周期の整数倍にも山を作るので、真の音 f に対して f/3 が並ぶのはいつものことだが、逆に 1 位の整数倍が 2 位に迫っているなら 1 位の方が幻である疑いが残る。実測では生活雑音の中の E4 の打鍵で A2（f/3）が 5 窓続けて 1 位になり、2 位はずっと E4 だった。(2) **答えにする音は、その発音で立ち上がっていること**（`pitchNewEnergyMinRiseDb` 6）。打鍵の直前の窓と比べて、基音と 3 次倍音のパワーが 6dB 以上立ち上がっていなければ受理しない。離鍵の音や物音で attack が立つと、まだ鳴っている前の音が 5 窓続けて 1 位になり、前の音名がもう一度答えとして出る。練習画面は既に次の音符へ進んでいるので、それは次の音符への誤答になる。**見るのは基音と奇数次だけである。** 偶数次は 1 オクターブ上の音と共有なので、偶数次まで数えると、鳴り続けている D4 の上で D5 を弾いたときに古い D4 を新しい音として通す。実測では新しい打鍵は 8〜42dB、鳴り続けている音は -4〜+6dB。
- **第1段には入口が 2 つある（2026-11）。** `attack` の `source` が `energy` なら音量の立ち上がり、`pitch_change` なら「連続観測の状態機械が新しい音名を確定したのに、対応する attack が無かった」ことから立てたものである。音量の立ち上がりしか見ないと、前の音が鳴り終わらないうちに次を弾いたとき（レガート、ペダル、伸びる音色）、新しい音は鳴っているのに音量がほとんど上がらず、attack が立たない。attack が無ければ第2段も走らないので、その音は無かったことになる。実録音の打鍵を並べ直した旋律（10 章の `lab_melody.js`）では、単独なら 99% 読める打鍵が、レガート・間隔 500ms で 42%、300ms で 66% 取り逃されていた。full 二段階モードは状態機械の音名の変化を捨てていたので、状態機械が捉えている変わり目がどこにも届いていなかった。
- `pitch_change` の attack でも**音名を決めるのは第2段**である。状態機械の確定をそのまま答えにすると、生活雑音の誤受理が元へ戻る（状態機械は格子・安定の条件を持たない）。入口は演奏の最中にしか開かない: 直近 `pitchChangeAttackWindowMs`（2500ms）の間に第2段が**受理音域の内側の音**を受理したときだけで、物音しか無い部屋では何も増えない（雑音だけの実録音 12.3 分で誤受理の増分 0）。音域外の確定（部屋の低いうなりを掴んだ場合など）では開かない。開いていた時期には、生活雑音の録音で変わり目からの attack が 5 件立ち、基準ピッチの推定が 1cent 未満ずれて、格子の縁にいた物音が 1 件答えになった（誤受理 4→5 件）。音量の attack から `pitchChangeAttackGuardMs`（250ms）以内の確定は同じ発音とみなして何もしない。状態機械が同じ音を掴み直しただけ（直前に確定していた音と同じ）の場合と、第2段が受理したばかりの音に後から追いついただけの場合も入口にしない。前者はトレモロのかかった音色で押さえたままの音にもう一度答えが出るのを防ぎ、後者は起動直後の校正で状態機械が遅れたときに同じ発音へ attack が 2 つ立つのを防ぐ。
- `pitch_change` の attack の第2段は、音量の attack より条件が厳しい。(1) 受理は「揃いの良い打鍵」（連続 3 窓・5cent・格子 12cent・clarity 0.8）と合意だけで、大きさに頼る近道と 2 窓の一致は使わない。前の音が鳴り続けている混ざった音では、2 窓だけなら鳴っている別の音やオクターブ違いでも揃ってしまう（ペダルの旋律・間隔 300ms で誤答 14→6 件、レガートの正答は変わらない）。(2) 上の「その発音で立ち上がっていること」を全ての受理に課し、揃った 3 窓の全部で確かめる（うなりで 1 窓だけ持ち上がった音を通さない）。直前の窓は、実測した鳴り始めの位置で切る（次項）。(3) 判定してよいのは attack を立ててから `pitchChangeAttackDecisionMs`（110ms）だけで、延長しない。状態機械が確定した時点で判定に要る窓は既に手元にあり、長く待つと次に弾かれた音がこの attack の答えとして出る。160ms に延ばしても正答は増えず誤答が増えた。(4) 音量の attack が来たら、判定中の `pitch_change` は `rejectReason="superseded"` の timeout で打ち切る。(5) 受理音域の外の音では確定させない。前の音と重なっているあいだ、混ざった音は 2 音に共通の低い周期（C4 と G4 なら C3）を持ち、それが揃って見える。そこで確定すると attack が終わり、重なりが解けた後の本当の音を答えられない。
- **変わり目からの attack は、新しい音が実際に鳴り始めた位置へ置く（`locateToneOnset`、2026-11）。** 状態機械の確定は発音から 100〜300ms 遅れ、遅れ方は音の組み合わせで大きく変わる（同じ音名のオクターブ違いへの変更は長く確認するので特に遅い）。確定時刻から固定の 90ms だけ遡る作りでは、遅れた確定で「発音の直前」のつもりの窓に新しい音が入り込み、新しい音が「前から鳴っていた」ことになって受理されなかった（旋律ベンチのレガート・間隔 300ms で timeout 115 件のうち 71 件。音名は 5〜6 窓ずっと正しく取れていた）。いまは確定した音の基音と 3 次倍音のレベルを `pitchChangeAttackLookbackMs`（320ms）ぶん過去の窓で測り、重ならない隣どうしの 2 窓でパワーが最も増えた場所を鳴り始めとする。見つからなければ前から鳴っていた音なので attack を立てない。実測の誤差は中央値 +5ms、10〜90% 点で -28〜+36ms。作り方の注意はどれも実測で外したものである。(a) 「いまより 6dB 低い最も新しい窓」を探してはならない。基音がゆっくり膨らむ電子ピアノで 100ms 以上遅く見積もる。(b) 増え方は dB の差ではなくパワーの差で比べる。dB で比べると、オルガンのような立ち上がりの遅い音色で、雑音の底からの最初のわずかな持ち上がりを拾い、127ms 早く見積もった。(c) その音の成分がいま実際に鳴っていること（スペクトルの最大から 30dB 以内）を先に確かめる。状態機械は立ち上がりの途中で一時的に 1 オクターブ下を報告することがあり、そのとき基音と 3 次倍音の位置には雑音しか無く、雑音の揺れを鳴り始めと取り違えた。(d) 直前のレベルは 3 窓の最大で取る。1 窓だけだと雑音の谷や、半音隣の 2 音のうなりの谷を「鳴る前」と取り違える。(e) 直前の attack に答えが出ているなら、それより前へは遡らない。答えが出ていない（timeout した）なら同じ発音まで遡ってよく、音量の attack で確かめ切れなかった打鍵をもう一度だけ第2段へ回せる。
- **「その発音で立ち上がったか」は、部分音ごとに最寄りのビン 1 つで測る。** 隣のビンまで含めて最大を取ると、半音隣の音の山を拾って新しい音が「直前から鳴っていた」ことになる（レガートの旋律で、新しい音の窓が通る割合は ±1 ビンで 76%、最寄りのビンで 93%。鳴り続けている前の音が通る割合はどちらも 0%）。閾値の 6dB は動かせない。鳴り続けている音でも 99% 点で +4.4dB、最大 +9.5dB まで揺れ、新しい音は 99% が +7.6dB 以上にいる。判定は基音と 3 次倍音のパワーの**合計**で行う。「どれか 1 つの部分音が増えた」で通すと、鳴り続けている音の上で 5 度上を弾いたとき、古い音の 3 次倍音（新しい音の 2 次倍音と同じ位置）が増えたことで古い音を通す（ペダルの旋律で、前の音の窓が通る割合 0%→17%）。
- **変わり目からの attack が拾えない組み合わせが 2 つ残っている。** 旋律ベンチで attack が立たなかった音符のほとんどがこの 2 つで、それ以外の音程は約 1% しか落ちない。(1) 低い音域の半音隣（C4〜F#4 あたり）。基音が 1.3〜1.7 ビンしか離れておらず、85ms の窓では前の音の裾と分離できない。3 次倍音が弱い音色では証拠が残らない（レガート・300ms で 41 音中 8〜11 音）。(2) 1 オクターブ上への跳躍。新しい音の成分が全部、前の音の偶数次倍音と同じ位置に載り、前の音の 2 次倍音が強いと増え方が 6dB に届かない（41 音中 14 音）。どちらも答えが出ないだけで、誤答にはならない。裾に埋もれた基音の代わりに 2 次倍音で確かめる案は、ペダルの旋律でオクターブ誤りを 7→19 件に増やしたので採らなかった。
- **terminal `pitch` の時刻は、実際に答えを出せた時刻である。** 遡って置いた attack では、判定に使う最初の何窓かは attack を立てた時点で既に過去にある。その窓の終わりを答えの時刻にすると、発音から答えまでの遅れを短く見せる。`latencyMs` も同じ基準で、変わり目からの attack では「鳴り始めから答えまで」になる。
- `pitch_change` の attack は、時刻こそ鳴り始めの位置を指すが、知らせが届くのは状態機械の確定の後（発音から 100〜300ms 後）で、外れることもある入口である（発音→答えは p50 150〜180ms、p95 220〜255ms）。`detector.js` は attack に `source`、pitch に `attack_source` を載せる。`app.js` は `attack_source === "pitch_change"` の未確定では「聴き取れませんでした」を出さず、聴き取りの記録からも消す。鳴ったことが確かな打鍵ではないので、外れたときに弾き直しを求めると、押さえているだけで注意が出る。
- クリッピングした発音は attack を出すが、terminal は必ず `status="rejected"` / `rejectReason="clipped"` になり、legacy noteon を派生させない。回答へは渡らない。
- 検出専用の評価画面は `/pitch-lab/` にある。ログイン、生徒選択、課題選択を通らず、一度のマイク許可のままC4〜E5の17半音を昇順で繰り返し測る開発専用画面である。出題はランダムにしない。`pitch-lab/core.js` はDOM・MediaStream・AudioContextへ依存しないので、Nodeテストから直接呼べる。
- labの期待音は `pitch-lab/core.js` の出題定義・採点・表示・exportだけが持つ。検出器へ渡してよい設定は `buildDetectorOptions()` の戻り値だけで、期待音・期待MIDI・出題列を含めない。`pitch-lab/app.js` から検出器・エンジンへ期待値を渡さないことをテストで固定している。
- labの `trial` は固定出題単位（quick 51／full 170／octave alternation 100）、`take` は一回の演奏結果。`invalid` はtrialを消費せず正式KPIの分母から外れ、primary確定後の再試行は `is_primary=false` の診断takeとして残る。undoは未確定の現在takeだけを戻し、確定済みprimaryを書き換えない。
- labのKPI判定はraw MIDIを正本にする。オクターブ補正が0以外のセッションは `comparable=false` になり、`non_comparable_reasons` に記録される。`raw_chroma_accuracy` はオクターブを無視する診断値であり、合格判定に使わない。
- labの `capability_mode` は検出器が実際に開始できた経路をそのまま写す。`two_stage_v1` なら attack 時刻・`attack_to_pitch_ms`・`timing_kpi_available=true` を持ち、`legacy_pitch_only` なら attack 時刻を一切持たず `timing_kpi_available=false` になる。`validateSession` は両方向を検査し、実際の経路より良い capability を主張する記録を失敗にする。
- labの昇順スイープには目標拍が無いので、`timing_grade` はどちらのモードでも作らない。目標のない grade を捏造しないことを `validateSession` で固定している。timing側で測るのは attack 時刻と `attack_to_pitch_ms`（terminal遅延）である。`prompt_to_pitch_ms` は出題表示からnoteonまでの人間の反応時間を含む参考値であって、attack誤差KPIではない。
- labの `comparable` は音程KPIの話であり、オクターブ補正だけで決まる。timingが測れないことは音程KPIを無効にしない。
- labの録音は明示操作のときだけ行う。常時録音しない。記録されるのはfilterを通す前の生PCMで、同じPCMを `createProcessor` へ流し直せばそのときのライブ判定を再現できる。`encodeWav` は32bit IEEE-float mono WAVへ包むだけで、リサンプルも正規化もしない。16bitへ落とすと量子化と±1.0クリップが収録時に一度だけ効いて戻せないので、保存庫の正本は入力と同じ値にする。`scripts/run_pitch_corpus.js` の `decodeWav` は16bitの外部コーパスとfloat32のlab録音を両方読む。
- labの配信条件は `labEnabled = ONKAN_ENV !== "production" && parseBoolean(ONKAN_ENABLE_PITCH_LAB)` に固定する。`/pitch-lab`、`/pitch-lab/`、`/pitch-lab/*` は4ファイルのallowlistだけを配信し、production ではフラグ値にかかわらず全て404にする。通常検出に必要な `pitch-engine.js` と `detector.js` はlabフラグと無関係に200のままにする。
- `npm run dev:https` は `ONKAN_ENABLE_PITCH_LAB` を既定で有効にし、lab URLを表示する。`npm run dev` と `npm start` では明示的にフラグを立てない限りlabは404になる。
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
- ルート画面は、生成りの紙と墨と朱の手帳（ようこそ・手帳・結果・先生のノート）と、深い藍の部屋に楽譜を一枚置いた練習画面で構成する。
- 練習画面は音名を問題として見せず、ト音記号、五線、符頭、符幹、必要な加線で読譜問題を表示する。
- 生徒は先生からの課題を選んで練習でき、課題の `note_range` がランダム出題音域へ反映される。
- 練習終了後は、正答率、正解数、平均反応時間、見直す音を結果画面で確認できる。
- マイク判定は練習終了またはダッシュボード復帰時に MediaStream と AudioContext を停止する。
- 実ピアノがある場合は、マイク音声から音程を検知して正誤判定する。
- **マイク利用には HTTPS が必須。** `getUserMedia` は安全なコンテキスト（HTTPS または localhost）でしか動作しない。HTTP ではブラウザがマイク API を無効化するため、音声判定が使えない。
- LAN 内の別端末から実ピアノ判定を使う場合は `npm run dev:https` で HTTPS 起動し、`https://<このPCのLAN IP>:8443/` を開く。

## 3. 開発時サーバー起動

- **サーバーと `scripts/admin.js` は、`ONKAN_ENV`（`development` / `staging` / `production`）が無い・空・どれでもないときは、理由を出して起動しない（2026-12-08、WP-3a の確認の F1）。** 以前は未設定と空を development として動かしたので、本番で付け忘れると、デモログインで本物の先生に入れる・Origin の基準の検査が外れる・500 が例外のメッセージを返す、のまま本番の DB で動いた。開発の既定（`ONKAN_ENV=development`）は `config/development.env` にあり、`npm run dev` と `npm run dev:https` だけが `node --env-file` で読む。`npm start` は読まない（本番で `npm start` から起動し直して付け忘れたときに、また development で動かないように）。`--env-file` はシェルにある値を上書きしないので、シェルに `ONKAN_ENV` があればそちらが勝つ（空でも勝ち、その場合は起動しない）。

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
npm run dev
```

- デフォルトポート: **8080**
- プレビューの `onkan`（`.claude/launch.json`）もこれで起動する。
- `npm start` は `node server/server.js` そのままで、`ONKAN_ENV` を自分で渡したときだけ起動する（本番や、`ONKAN_ENV=production` で手元を確かめるとき）。
- 同じPCの `http://localhost:8080/` は対応ブラウザでsecure contextのlocalhost例外となり、マイクを使える。
- LAN他端末からの `http://<PCのLAN IP>:8080/` はsecure contextではないためマイクを使えない。LAN実機はHTTPS側を使う。
- HTTPは主に画面キーボード / 物理キー入力と同一PCでの簡易確認用。

### 永続起動（Claude セッション終了後も生存させる）

PowerShell から独立プロセスとして起動:

```powershell
# HTTPS 永続起動
$env:ONKAN_ENV = "development"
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
  - ようこそ画面（ログイン）。「生徒の方」はあいことば（参加コード）、「先生の方」はメールアドレスとパスワードで入る（2026-12-08、WP-3b）。デモ先生・デモ生徒の入口は `GET /api/v1/health` の `features.demo_login` が `true`（development だけ）のときだけ出す。音あてビートの入口（ようこそ画面と生徒の手帳の `a.arcade-door`、`app.js` の `arcadeDoor`）は `features.rhythm_arcade` が `true`（development だけ）のときだけ出す。
  - 参加リンク（`/#j=<コード>`）を開くと、そのまま生徒として入る。設定用リンク（`/#setup=<トークン>`）を開くと、パスワードを決める画面になる。どちらも読んだらすぐアドレスから消す（10 章「画面のログイン」）。
  - 先生: 生徒管理、課題作成、進捗確認。課題の両端は譜面で 2 音、または選択欄で指定。1 音だけの小節読みも可。
  - 生徒: 課題確認、ランダム音符の読譜トレーニング、履歴確認。
  - 練習は「画面の鍵盤で」（タッチ・クリック、A/W/S/E...、フォーカスした鍵で Enter / Space）と「ピアノで」。マイクの確認中の試し弾きは採点・反応時間・マイク集計に含めない。画面の鍵盤へ切り替えるとマイクを止める。
  - 練習後は結果画面で正答率、反応時間、見直す音を確認する。「聴きくらべ」は各問題の最初の誤答と譜面の音を既存の鍵盤音で鳴らす。比較用の組はその画面だけに使い、結果 API・未送信の置き場・手帳に入れない。録音しない。
- `/rhythm.html`（音あてビート。`features.rhythm_arcade` が `true` の development だけで配る。staging と production では `/rhythm.html`・`/rhythm.css`・`/ui/rhythm*.js` が 404。βの間は生徒に見せない、と 2026-12-23 にユーザーが決めた）
  - ログイン不要の音ゲー。1 拍前の呼びかけ音を聴いて、マーカーが HIT の線に来たら同じ音を返す。96 曲（オリジナル 2 曲と昔の曲 94 曲）。曲の決まりは「曲で読む」と同じで、作曲者が 1955 年以前に亡くなった曲と伝承曲だけを使い、歌詞は載せない（台帳は `docs/RHYTHM_LICENSE_LEDGER.json`）。ジャンル・曲名の絞り込み、試聴、スマホのタッチ・PCキー・Enter / Space に対応。追加曲の原譜と日米の保護期間は \`docs/RHYTHM_PUBLIC_DOMAIN.md\`。
  - 音は Web Audio で合成。出力のタイムスタンプを描画と判定で共有する。マイク・音源の取得・API・保存なし。スコアは音とタイミングのゲーム結果で、教室の成績や絶対音感の測定値ではない。
  - `npm run build:rhythm` で同じ実装のオフライン HTML を生成。確認は `docs/RHYTHM_ARCADE.md`。
- `/contact.html`（お問い合わせ。ログイン不要）
  - 先生と保護者のための窓口。用件・返信先のメールアドレス・内容を送ると、受付番号が出る。規約・プライバシーポリシー・ようこそ画面から開く。
- `/legacy/original/`（`features.legacy_app` が `true` の development だけで配る。staging と production では 404。2026-12-10、WP-5）
  - 初回コミット `8a8d570` から復元した旧版読譜トレーニング。
  - 今後の本流 UI と体験の基準。
- `/pitch-lab/`
  - 音程検出の開発専用評価画面。開発環境で `ONKAN_ENABLE_PITCH_LAB` を有効にしたときだけ配信する。
  - ログインなし、1回のマイク開始で17半音を昇順に評価し、JSONL/CSV を端末へ保存する。
  - 二段階カード（attack / pitch）、任意のPCM録音、WAV保存を持つ。録音とWAV保存は full 二段階のときだけ有効になる。
  - 生徒向け画面ではないので、本番導線から参照しない。

## 5. アカウント構成

- **サーバーの認証は 2026-12-08 に入れた（WP-3a、`T-704`。画面は同じ日の WP-3b）。** ログイン状態はサーバー側のセッションで、クッキーで持ち回る。名前は HTTPS では `__Host-onkan_sid`、development の HTTP では `onkan_sid`（2026-12-10、WP-5）。`X-Account-Id` は受け取っても読まない。画面のタブは `X-Onkan-Account` で「自分は誰のつもりか」を書き、クッキーの本人と違えばサーバーは何もせずに 409 で断る（認証ではない。2026-12-10、WP-4b の F5）。詳しい決まりと、変えると何が壊れるかは 10 章「認証」。
- 先生アカウント
  - メールアドレスとパスワードで入る。βは招待制で、運営者が `scripts/admin.js create-teacher` で作ると 1 回だけ使える設定用リンク（7 日間）が出る。先生はそのリンクでパスワードを決める。忘れたら `setup-link` で出し直す。
  - 生徒管理（追加、名前・レベルの変更、アーカイブとその取り消し、参加コードの作り直し）。
  - 課題作成。
  - 学習進捗、正答率、苦手音、練習履歴の確認。
  - プラン（`free` / `beta` / `studio`）で生徒の上限が決まる。`free` は 3 人、`beta` と `studio` は 30 人（`server/plans.js`。計画書 D4）。`beta` は運営者が `scripts/admin.js set-plan` で付ける。
- 生徒アカウント
  - 先生が生徒を追加したときにできる参加コード（10 文字）で入る。メールアドレスもパスワードも持たない。
  - 読譜トレーニング。
  - スコア、履歴、進捗の確認。
  - 実ピアノまたは画面キーボードでの練習。
- デモログイン（`POST /api/v1/auth/demo-login`）は `config/env.<env>.json` の `features.demo_login` が `true`（development だけ）のときだけあり、ほかのログインと同じクッキーを渡す。staging と production では経路ごと無く 404。入る先はデモの先生と生徒（`teacher_demo` / `student_demo`）の本人だけで、その行が無ければ 404（2026-12-08、WP-3a の確認の F1。以前は「最初に作った先生（生徒）」として入った）。
- 先生は自分に紐づく生徒の課題、結果、進捗だけを操作・参照でき、生徒は自分の分だけを読める。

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

- ルート読譜トレーニングアプリ（読譜手帳）
  - `index.html`
  - `styles.css`
  - `app.js`（ES module。画面の切り替え・練習・結果・先生のノート）
  - `ui/notation.js`（譜面の彫版）/ `ui/songs.js`（曲集）/ `ui/marks.js`（はなまる・ゴム印・シール）/ `ui/curriculum.js`（段階と出題）/ `ui/piano.js`（画面鍵盤と Web Audio のピアノ音）/ `ui/store.js`（手帳の端末の写しと、送れなかった練習結果の置き場）/ `ui/session.js`（ログインまわりの判定と言葉。DOM を触らないので Node のテストから呼ぶ）/ `ui/sync.js`（手帳の同期と計測の判定。送る本文、端末での数え方、送り直しの順番、写しの置き換え、`input_counts`・`mic_stats` の数え方。DOM も localStorage も触らないので Node のテストから呼ぶ。WP-4b）。`server/server.js` の allowlist に 1 ファイルずつ載せてある。`ui/package.json`（`{"type": "module"}`）は、サーバーとテストが `ui/` を ES モジュールとして読むための印で、配信しない（WP-4a。無いと Node が読み込みのたびに警告を出して読み直す）。
  - `pitch-engine.js`
  - `detector.js`
  - `monitoring.js`
- 音あてビート（development だけで配る。`features.rhythm_arcade`）
  - `rhythm.html` / `rhythm.css` / `ui/rhythm.js`（画面と判定）/ `ui/rhythm-audio.js`（Web Audio の合成）/ `ui/rhythm-score.js`（採点）/ `ui/rhythm-library.js`（旋律）/ `ui/rhythm-catalog.js`（曲の一覧と検索語）
  - `scripts/build_rhythm_preview.js`（`npm run build:rhythm`。オフライン HTML を `dist/` に作る。配信しない）
  - `docs/RHYTHM_ARCADE.md`・`docs/RHYTHM_LICENSE_LEDGER.json`・`docs/RHYTHM_PUBLIC_DOMAIN.md`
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
  - `server/server.js`（設定、経路、静的配信、起動）
  - `server/db.js`（保存先。SQLite を開く、番号付きマイグレーション、トランザクション、読み書きの関数）
  - `server/legacy-game.js`（旧ゲーム用 API。`features.legacy_game_api` が有効なときだけ作る）
  - `server/http-helpers.js`（`sendJson` / `sendError` / `parseBody` / `HttpError` など、上の 2 つが共有する小道具）
  - `server/settings.js`（環境変数の読み取り。`ONKAN_ENV`、`ONKAN_DB_PATH`、`ONKAN_PUBLIC_ORIGIN`、`ONKAN_TRUST_PROXY`、`PORT`。サーバーと `scripts/admin.js` が同じ値を読む）
  - `server/auth.js`（パスワードのハッシュ、秘密の値の生成とハッシュ、参加コード。`node:crypto` だけを使い、DB も HTTP も知らない）
  - `server/rate-limit.js`（回数制限。プロセス内のメモリ）
  - `server/plans.js`（プランと生徒の上限）
  - `server/notebook.js`（手帳。結果の検査、スタンプの判定、手帳の更新、進み具合の集計。基準は `ui/curriculum.js`・`ui/songs.js`・`ui/marks.js` を起動時に動的 import して使う。DB も HTTP も知らない）
  - **先生・生徒・宿題・練習結果・エラー報告は SQLite（`node:sqlite`）に保存する（2026-12-07、WP-2、`T-703`）。** 場所は `ONKAN_DB_PATH`、既定は `data/runtime/onkan.<env>.local.sqlite`。開くときは `busy_timeout = 5000` → `journal_mode = WAL`（BUSY ならやり直す）→ `foreign_keys = ON` → マイグレーションの順で、この順番に意味がある（10 章）。以前は全状態を書き込みのたびに JSON 1 ファイルへ書き直し、一時ファイル名が固定だった。その版へ練習結果を 50 件同時に送ると、3 回とも 40〜46 件が 500 になり、1 回はファイルが JSON として読めなくなった（読めないファイルは次の起動で空として作り直されるので、全部消える）。
  - **`node:sqlite` を require するのも SQL を書くのも `server/db.js` だけにする。** `server.js` と `scripts/admin.js` は `store` の関数（`accountFor`、`insertTrainingResult` など）を呼ぶだけで、db を直接触らない。ドライバを替えることになっても 1 ファイルで済ませるため（計画書 D2）。
  - 生徒のログイン先（`/me` の account）は students の行そのものから作る。以前は accounts と students の 2 つの配列に同じ生徒を書いていた。先生の account は teachers の行から作る。セッションが指す本人は `store.accountFor(種類, ID)` で引き、無効にした先生とアーカイブした生徒はここで `null` になる（セッションは無効化・アーカイブの時点で消すが、ここでも確かめる）。本人に返す形にパスワードのハッシュは入れない。生徒の形（`/me`）には参加コードも入れない（先生が `GET /api/v1/students` で読む）。
  - 一覧は作った順（各表の `seq` = INTEGER PRIMARY KEY）で返す。暗黙の rowid は VACUUM で振り直されることがあるので順序に使わない。練習結果の一覧は新しい順で、同じ時刻のものは作った順（JSON のころの安定ソートと同じ）。進み具合の集計は作った順に読む（苦手な音の同数の並びが変わらないように）。
  - 数を `Number()` した結果が NaN のとき（`target_sessions: "abc"` など）は NULL として保存し、API でも `null` を返す。JSON のころは保存した瞬間に `null` へ化けていたので、それに合わせた。
  - デモの先生と生徒（`teacher_demo` / `student_demo`）は、`development` で teachers が空のときだけ作る。staging と production では作らず、デモログインの経路も無い（`features.demo_login`）。デモログインはこの 2 行の本人にしか入らない（`store.demoAccount`、ID は `DEMO_ACCOUNT_IDS`）。development の DB で、サーバーを一度も起動しないうちに `scripts/admin.js create-teacher` で先生を作ると、デモの先生と生徒は作られず、デモログインは 404 になる。以前は「最初に作った先生（生徒）」として入ったので、この DB ではその先生にパスワード無しで入れ、`ONKAN_ENV` を付け忘れた本番でも同じことが起きた（WP-3a の確認の F1）。
  - マイグレーション 3 番（`notebooks`、WP-4a）は 10 章「手帳」。
  - マイグレーション 4 番（`feedback`、WP-6）で、画面からの意見の表を作った（`id`・`account_type`・`account_id`・`body`・`created_at`）。外部キーは張らない（先生と生徒の 2 つの表を指すため）ので、先生・生徒を消すときは `scripts/admin.js` の消す道具が一緒に消す。
  - マイグレーション 5 番（`contact`、2026-12-29）で、お問い合わせの表 `contact_messages` を作った（`id`（AUTOINCREMENT。受付番号なので使い回さない）・`topic`・`reply_to`・`body`・`created_at`・`handled_at`）。先生や生徒の行とは結び付けない。
  - マイグレーション 2 番（`auth`、WP-3a）で、teachers に `password_hash`・`plan`・`last_login_at`・`disabled_at`、students に `join_code`・`archived_at` を足し、`sessions` と `setup_tokens` の表を作り、`students.email` を落とした（生徒のメールアドレスは持たない。計画書 3 章 5。`POST /api/v1/students` は `email` を送られても捨てる）。`join_code` は `ALTER TABLE ADD COLUMN` では NOT NULL にできず、表を作り直すと宿題と練習結果の外部キーが指す表を消すことになるので、列は NULL を許し、既存の生徒には同じマイグレーションの `up` でコードを付け、一意の索引を張る。以後は `insertStudent` が必ず付ける。
  - 暫定で持っている表が 1 つある。`billing_webhook_events` は署名を検証しない旧い webhook の受け口の置き場で（受け口は 2026-12-12 から閉じている）、WP-7 で Stripe の署名検証と `stripe_events` に置き換える。
  - 旧ゲーム用 API（`songs`、`sessions`、`leaderboards`、`me/entitlements`、`me/subscription`）は SQLite へ移さず、従来の JSON ファイル（`RUNTIME_FILE_PATH`、既定 `data/runtime/state.<env>.local.json`）のまま `server/legacy-game.js` へ切り出した（計画書 D6）。`config/env.<env>.json` の `features.legacy_game_api` が `true`（development だけ）のときだけ作り、無効な環境では経路を 1 つも登録しないので未知の経路と同じ `NOT_FOUND` の 404 になる。JSON ファイルも読まず、作らない。
  - SIGINT / SIGTERM では DB を閉じてから終わる（WAL の中身が本体へ戻る）。この処理は手元の Windows では確かめていない（`child.kill()` もプレビューの停止も強制終了で、ハンドラが走らない）。強制終了されても、確定した書き込みは次に開いたときに WAL から戻る（`tests/api.test.js` の再起動と、プレビューの強制停止→再起動で確認）。
  - 静的配信はルート画面、`audio/`、`wav/`、`fonts/` の 2 ファイル、`legal.css`、お問い合わせフォーム（`contact.html`）、`legacy/original/`（development だけ）の必要なフロント資産だけを明示許可する。`.certs/`、`.git/`、`server/`、`data/runtime/`、`deploy/`、`scripts/`、設定・テスト・文書は配信しない。配るもの・配らないものの一覧は `scripts/server-checklist.js` にあり、`scripts/verify_server.js` と `scripts/smoke.js` が同じものを読む（WP-5）。
  - `pitch-lab/` の4ファイルは開発環境で `ONKAN_ENABLE_PITCH_LAB` が有効なときだけ追加で許可する。ディレクトリ配信、catch-all、パス結合は追加しない。
- 開発用 HTTPS
  - `scripts/ensure_dev_cert.js`
  - `scripts/dev_https.js`
  - `.certs/` はローカル生成物でコミットしない。
- サーバーを外から確かめる検査
  - `scripts/verify_server.js`（`npm run verify:server`）
  - `scripts/smoke.js`（公開先に対する、書き込みをしない検査。WP-5）と、一覧の `scripts/server-checklist.js`
- 本番の配置（WP-5。手順は `docs/DEPLOY.md`、決定は `docs/DEPLOYMENT_DECISION.md`）
  - `deploy/`（systemd のユニット 3 つ、nginx の設定、設定ファイルの例、版を入れる・戻す道具 `onkan-release.sh`）。配信しない。
  - `scripts/backup.js`（DB の写しを取る・確かめる・戻す）
- βの数字（WP-6）
  - `scripts/beta_report.js [--as-of YYYY-MM-DD]`（計画書 6 章の数字を、全体と先生ごとに Markdown で出す。サーバーと同じ `ONKAN_ENV`・`ONKAN_DB_PATH` を読む。材料は `store.betaReportRows()` で、生徒の呼び名は読まない。練習した日は `practiceDay` と同じ規則で、`local_day` だけで数えてはならない（null の行がある）。端末の種類は記録していないので、窓の大きさから推す（`screenClass`）。数字の定義を変えたら、`tests/beta-report.test.js` の手計算のコメントと値を同じコミットで直す）
- 配るフォント（`fonts/NotoMusic-Regular.ttf` と `fonts/OFL.txt`。入手元と sha256 は `fonts/README.md`）
- 規約とプライバシーポリシー（`terms.html`、`privacy.html`、`legal.css`。たたき台で、残っている【要記入】は制定日と最終更新日だけ。公開する日に日付を入れ、「これはたたき台です」の段落を消す〈`docs/DEPLOY.md` 2.10〉。運営者名「Onkan運営」・責任の上限・裁判所・サーバーの置き場所は 2026-12-29 にユーザーが決定）
- お問い合わせフォーム（`contact.html`、`ui/contact.js`、`ui/contact-rules.js`。見た目は `legal.css`。10 章「お問い合わせフォーム」）
- 運営者の道具
  - `scripts/admin.js`（`create-teacher`、`setup-link`、`list-teachers`、`set-plan`、`disable-teacher`、`list-students`、`delete-student`、`delete-teacher`、`feedback`、`contact`、`contact-done`、`contact-reopen`、`contact-delete`、`usage`。サーバーと同じ `ONKAN_ENV`・`ONKAN_DB_PATH`・`ONKAN_PUBLIC_ORIGIN` を読み、動いているサーバーと同じ DB を開いてよい。使い方は `docs/ENVIRONMENT.md`）
  - **記録を消す道具（`delete-student`・`delete-teacher`、2026-12-15、WP-6）は 2 段で使う。** `--confirm` を付けずに流すと何も変えずに対象（呼び名・件数）と確認コードを出し、そのコードを付けて流し直すと消す。コードは対象の種類・ID・作成時刻の SHA-256 から決まるので、取り違えた人のコードでは消えない。生徒は先生のメールアドレスと組で指定する。消す範囲（練習の結果・手帳・宿題・セッション・設定用リンク・ご意見）は `server/db.js` の `footprintOfStudents`・`eraseStudents`・`footprintOfTeacher` の 1 か所にあり、消した後に同じ関数で数え直して 0 でなければ失敗にする。**生徒や先生を指す表を足したら、この 3 つにも足す。** 足さないと外部キーで消せなくなるか、消したはずの記録が残る。`tests/admin-delete.test.js` が、消す前後で関係のない行が 1 文字も変わらないことを表ごとに比べている。
- データ
  - `data/songs.json`
  - `data/charts/*.json`
  - `data/runtime/onkan.<env>.local.sqlite`（と `-wal`、`-shm`。ローカル生成物でコミットしない）
  - `data/runtime/state.*.json`（旧ゲーム用 API だけが使う）
- ドキュメント
  - `README.md`
  - `TECH_SPEC.md`
  - `docs/PITCH_DETECTION_COMPLETION_PLAN.md`
  - `docs/PITCH_LAB_SPEC.md`
  - `docs/PITCH_CALIBRATION_SPEC.md`
  - `docs/PITCH_EVAL_PLAN.md`
  - `docs/RELEASE_IMPLEMENTATION_PLAN.md`
  - `docs/BETA_TEACHER_GUIDE.md`（βの先生に渡す 1 枚。画面の言葉を変えたら合わせる。WP-6）
  - `tasks.json`
  - `tasks`

## 8. 現行 API

- ログインが要る経路は、`GET /api/v1/me` を除き、`X-Onkan-Account` ヘッダーがあってクッキーの本人の `account_id` と違えば、何もせずに 409 `ACCOUNT_MISMATCH`（WP-4b の F5。10 章「認証」）。ヘッダーが無い・空なら今までどおり。
- `POST /api/v1/auth/login`（先生。`{ email, password }`。失敗は理由によらず 401 `INVALID_CREDENTIALS`）
- `POST /api/v1/auth/setup`（設定用リンクのトークンでパスワードを決め、そのまま入る。`{ token, password }`）
- `POST /api/v1/auth/setup/check`（設定用リンクを使い切らずに確かめ、`{ email, name, purpose }` を返す。使えないリンクは `/auth/setup` と同じ 400 `INVALID_SETUP_TOKEN`。WP-6）
- `POST /api/v1/auth/join`（生徒。`{ code }`。失敗は 401 `INVALID_JOIN_CODE`）
- `POST /api/v1/auth/logout`
- `POST /api/v1/auth/demo-login`（`features.demo_login` が有効なときだけ）
- `GET /api/v1/me`
- `GET /api/v1/students`（参加コードとアーカイブの有無を含む）
- `POST /api/v1/students`（参加コードを返す。上限なら 403 `STUDENT_LIMIT_REACHED`）
- `PATCH /api/v1/students/{student_id}`（`name`、`level`、`archived`）
- `POST /api/v1/students/{student_id}/join-code`（参加コードの作り直し）
- `GET /api/v1/assignments`
- `POST /api/v1/assignments`
- `GET /api/v1/training-results`（先生は `student_id` で生徒を指定する。生徒のセッションが別の生徒を指定すると 409 `ACCOUNT_MISMATCH` で何も返さない。指定の無いときと本人の指定は本人の分）
- `POST /api/v1/training-results`（`client_result_id` があれば D5 の結果として検査して手帳を更新し、`{ result, notebook, summary, outcome, duplicate }` を返す。同じ ID の再送は 200。無ければ従来どおり `{ result }`。D5 の結果は練習した生徒本人のセッションからだけ受け、先生が `client_result_id` か D5 の項目を送ると 409 `ACCOUNT_MISMATCH`（2026-12-10 までは 403）。先生も従来の形は送れる。生徒が本文に自分と違う `student_id` を書くと、D5 でも従来の形でも 409 `ACCOUNT_MISMATCH` で、保存せず何も返さない）
- `GET /api/v1/progress`（連続日数は `local_day` で数える。手帳の `summary` と `notebook_updated_at` も返す。先生のノートの段階とスタンプ。生徒のセッションが別の生徒を `student_id` で指定すると 409 `ACCOUNT_MISMATCH`）
- `GET /api/v1/notebook`（生徒本人の手帳。先生は 403）
- `GET /api/v1/students/{student_id}/notebook`（その生徒の先生だけ）
- `GET /api/v1/health`（`HEAD` も。DB を読めて書ければ 200 と `db: "ok"`、どちらかが駄目なら 503。WP-5）
- `GET /api/v1/songs`
- `GET /api/v1/songs/{song_id}`
- `GET /api/v1/songs/{song_id}/chart`
- `POST /api/v1/sessions`
- `POST /api/v1/sessions/{session_id}/events`
- `POST /api/v1/sessions/{session_id}/result`
- `GET /api/v1/leaderboards/{song_id}`
- `GET /api/v1/me/entitlements`
- `GET /api/v1/me/subscription`
- `POST /api/v1/billing/checkout-session`・`POST /api/v1/billing/webhook`（`features.billing` が `true` の環境だけ。いまはどの環境も `false` で 404。WP-7 で署名の検証と一緒に開ける）
- `POST /api/v1/feedback`（先生だけ。`{ body }`、2,000 文字まで、先生ごとに 1 時間 10 件。201 `{ feedback: { id, created_at } }`。WP-6）
- `POST /api/v1/contact`（ログイン不要。`{ topic, email, body, leave_empty }`。201 `{ contact: { id, created_at } }`。誤りは 400 `INVALID_REQUEST` で `details.field` と `details.reason`、見えない欄が埋まっていれば 400 `CONTACT_REJECTED`、送り主ごとに 1 時間 5 件・全体で 1 時間 30 件を超えたら 429）
- `POST /api/v1/client-errors`

## 9. 実運用前の残作業

- 実装順と完了条件は `docs/RELEASE_IMPLEMENTATION_PLAN.md` に従う。以下はその要約である。
- 練習画面が横向きで崩れていた問題は 2026-12-07 に直した（WP-1、`T-702`。2 章「練習画面の譜面は、画面の高さと幅の両方から 1 間を決める」）。変更前はスマホ縦（375×812）でも一音のページは 1 間 35px で、鍵盤の下端が 863px と画面から 51px はみ出していた。残っているのは、狭い縦長の画面で小節と曲の 1 間が 16px を下回ること（375 幅で 12.7px。変更前と同じ）と、iPhone を横にしたときのノッチ（`safe-area-inset-left/right`）を練習画面が避けていないこと。
- サーバーの認証（パスワード、セッション、他サイトからの操作の防止、回数制限、参加コード、運営者の道具）は 2026-12-08 に入れた（WP-3a、`T-704`）。画面（WP-3b）も同じ日に入れた。
- 段階・スタンプ・シール・音ごとの記録は、サーバーの手帳（`notebooks`）が正本になった（サーバーは 2026-12-08 の WP-4a、画面は 2026-12-09 の WP-4b。WP-4b は 2026-12-10 に確認済み）。送り直し・写しの置き換え・計測（`input_counts`・`mic_stats`・`screen`・`duration_ms`）・先生のノートの段階の表示も WP-4b で入れた。本物のマイクで練習したときの `mic_stats` は、まだブラウザで確かめていない。
- 先生向けの課金導線と Stripe 本接続を行う。
- 生徒・課題・履歴データの保存先は 2026-12-07 に SQLite へ替えた（WP-2、`T-703`。7 章）。バックアップと復元の手順と、CI の Node を 24 にすることは WP-5（2026-12-10）で入れた。CI は 2026-12-12 に初めて通った（GitHub の Ubuntu 26.04・Node 24 で `npm test` 517 件と `verify:server` 211 件）。
- 利用可能な曲・譜面データの権利確認と登録フローを整える。
- 実機ノイズ計測と FPS 計測を行う。
- `docs/PITCH_EVAL_PLAN.md` の複数モバイル・距離・強弱・家庭ノイズ・連打マトリクスを満たすまで、音検知を「商用レベル達成」とは扱わない。
- 独自ドメイン、DNS、証明書、公開サーバーはユーザー側で準備する。手順は `docs/DEPLOY.md`（WP-5）。規約とプライバシーポリシーの残りの【要記入】は日付だけで、公開する日に入れる。責任の上限（軽い過失のときだけ 1 万円まで。故意・重い過失には当てはめない）、裁判所（名前を書かず、法令で決まるところ）、サーバーの置き場所（GMOインターネット株式会社の ConoHa VPS〈日本国内〉）は 2026-12-29 にユーザーが決定した。**「日本国内」は推測なので、VPS に置く前に管理画面で確かめる**（`docs/DEPLOY.md` 2.10）。文面は法律の専門家に確かめていない。運営者名は「Onkan運営」で、氏名は求められたら答えると添える（2026-12-29 にユーザーが決定。**運営者の本名や個人のアドレスをファイルにもコミットにも書かない**）。連絡先はお問い合わせフォーム。

## 10. 実装時の注意

- 実装変更時は `AGENTS.md` を更新する。
- `tasks.json` をタスク正本として扱う。
- **クローズドβまでの作業パッケージは、実装のセッションと確認のセッションを分けて進める（2026-12-07 決定）。** 流れと依頼文は `docs/RELEASE_IMPLEMENTATION_PLAN.md` の 0.2〜0.4、いまどこまで終わったかは同じ文書の冒頭の表にある。確認のセッションはコードを直さない。分けるのは、実装した本人のテストが、本人の思いつかなかった壊れ方を捕まえないからである。WP-2 は完了条件と 305 件のテストが通った後に、別の手順の確認で「複数のプロセスが同じ DB を同時に開くと 120 回中 10〜12 回落ちる」不具合が見つかった。
- サーバーを変えたら `npm test` に加えて `npm run verify:server` を流す。`scripts/verify_server.js` がサーバーを実際に起動し、production で配るべきファイルが 200、配ってはならないもの（`/server/`、`/.git/`、`/.certs/`、`/data/runtime/`、`/scripts/`、lab、許可リストの外へ出る書き方）と閉じた API（旧ゲーム用、デモログイン）が 200 でないこと、`ONKAN_ENV` が無い・空ならサーバーも `admin.js` も起動しないこと、production の認証（公開 URL が無い・パス付き・URL でないときは起動しない、運営者の道具で作った先生が設定用リンクでパスワードを決めて入れる、クッキーが HttpOnly・SameSite=Lax・Secure、`X-Account-Id` だけでは 401、別の Origin・`Origin: null`・前方だけ一致する Origin の書き込みは 403、誤ったパスワードと無いメールアドレスの応答の本文が同じ、DB に平文のパスワード・クッキーの値・設定用リンクのトークンが無い、本物の先生がいてデモの先生と生徒の行もある DB でデモログインが 404、不正な `Host` ヘッダーのリクエストに応答して落ちない）、生徒・宿題・練習結果を混ぜた同時 380 件（練習結果 240・生徒 40・宿題 40・手帳を更新する結果 60）のうち、生徒の上限（30 人）を超える 16 件だけが 403 `STUDENT_LIMIT_REACHED` で練習結果・生徒・宿題の残り 304 件が保存され、手帳を更新する結果 60 件（20 種類の `client_result_id` を 3 回ずつ。1 人目の生徒があいことばで参加して本人として送る。先生が送ると 409 `ACCOUNT_MISMATCH` になることも確かめる）は 20 件だけが保存されて残りは再送の 200 になり、手帳のスタンプと音の記録がちょうど 20 回ぶんになり、強制終了（SIGKILL）の後もその全部とセッションと手帳が残ることを確かめる（2026-12-09 時点で 147 件。WP-3b で `/ui/session.js` を、WP-4a で配らないものに `/server/notebook.js` と `/ui/package.json` を、同時の書き込みに手帳を、WP-4b で `/ui/sync.js` と、生徒としての参加と先生の D5 の断り（いまは 409）を足し、WP-4b の確認の直しで、生徒が別の生徒の `student_id` を書いた結果が 409 で保存されないことを足して 148 件。F4 の直しで、生徒が別の生徒を指定した読み出しが 409 で何も返らないことを、F5 の直しで、タブの名乗りがクッキーの本人と違う書き込み（生徒の追加・宿題）が 409 で保存されないことを足して 150 件。手帳を更新する結果 60 件は、画面と同じく本人の `student_id` を載せて送る。WP-5 で、クッキーの名前が `__Host-onkan_sid` で Domain が無いこと、`__Host-` の無い名前は読まないこと、同じ名前が複数あっても生きている 1 つで入れること、本文の上限（64KB・8KB・本文を待たずに 413 で切る）、静的ファイルへの POST の 405、health の db、`scripts/smoke.js` の全部（ヘッダー・持たせ方・旧版の 404・鍵盤の音とフォントの 200）を足して 209 件。WP-5 の確認の直しで、閉じた課金の 2 経路を足して 211 件。WP-6 の確認で、production の設定用リンクの確かめ（使う前は 200 でメールアドレス、使った後は 400）と意見の欄（先生は 201、別の Origin と生徒は 403）を足して 216 件。WP-6 を main へ入れたときは 225 件。2026-12-26 に、音あてビートのフラグ（production の health で false、development の health で true と 7 ファイルの 200）を足して 234 件。2026-12-29 に、お問い合わせフォーム（配る 3 ファイル、201・400・403・429、応答に返信先と本文が無いこと）を足して 242 件）。WP-2 のころは上限が無く 380 件すべてが 201 だった。いまは上限を超える数を同時に送り、超えないことも確かめている。配るファイルや閉じる経路を変えたら同じコミットで一覧を直し、認証を変えたら `signIn()` を直す。**検査を通すために一覧から項目を消してはならない。** この検査の production の部分を development のサーバーへ向けると 18 件が落ちることを確かめてある（2026-12-08。落ちるべきときに落ちる）。デモログインの 404 は、デモの行が無い DB では経路が開いていても同じ 404 になって見分けが付かないので、production の DB にデモの行を置き、本物の先生を作った後に確かめる。以前は空の DB で確かめていて、`features.demo_login` の判定を外しても通った（WP-3a の確認の M30）。いまはこの検査と `tests/auth.test.js` の両方が落ちる（2026-12-08 に確かめた）。
  - **Windows の手元では、まれに同時書き込みの途中で `fetch failed`（`ECONNREFUSED`）で止まる**（2026-12-08、47 回中 2 回。どちらも重いテストを流した直後）。同時に 380 本の接続を開くので、サーバーが SQLite へ書いている間に OS の受け付け待ちの列があふれ、溢れた接続を OS が断る。サーバーは落ちていない。WP-2 の版（HEAD）でも同じ形で起きる（同時 1000 件で、HEAD も WP-3a も 4 回中 3 回、100〜500 件が断られた）。この失敗は件数の照合より前で止まるので、保存の誤りとは区別できる。出たら流し直し、続けて出るなら別の原因を疑う。**同時の件数の合計は 380 に保つ。** WP-4a で手帳を更新する結果 60 件を足して 440 にしたら、9 回中 9 回この形で止まった（同じ時に流した HEAD の 380 件は 3 回中 3 回合格）。練習結果を 300 → 240 にして 380 に戻すと 3 回中 3 回合格した。件数を足すときは、ほかを減らして合計を変えない。
- `.local.json` はローカル実行時の状態ファイルなのでコミットしない。`data/runtime/*.sqlite`（と `-wal`、`-shm`）も同じ。
- **スキーマを変えるときは `server/db.js` の `MIGRATIONS` に次の番号を足す。適用済みのマイグレーションを書き換えてはならない。** 適用済みの番号は `schema_migrations` に残り、起動のたびに未適用のものだけが流れるので、書き換えても既存の DB には届かず、DB ごとに形が食い違う。マイグレーションは `BEGIN IMMEDIATE` の中で「適用済みか」を確かめてから流すので、2 回流しても二重に流れない（`tests/db.test.js`、`tests/api.test.js` の再起動）。この版のサーバーが知らない新しい番号を持つ DB を開くと、書き込む前に起動を止める（切り戻しで古いサーバーを新しい DB に向けたとき、知らない列を壊さないため）。
- **複数のプロセスが同じ DB を同時に開いても落ちないよう、`openDatabase` は `busy_timeout` を最初に設定し、WAL への切り替えは BUSY ならやり直す。** 本番は 1 プロセスなので普段は当たらないが、デプロイで新旧のプロセスが重なるとき、バックアップ（WP-5）や運用の道具（WP-6）が動作中のサーバーと同じ DB を `server/db.js` で開くときに当たる。`tests/db.test.js` の「several processes」が、8 プロセスに同じ時刻を合わせて同じファイルを開かせて固定している（空の DB 10 回、既にある DB を 1〜6ms ずつずらして 12 回）。
  - `busy_timeout` を `journal_mode = WAL` より後に置くと、`journal_mode` の時点では待ち時間が 0 なので、相手が書いている・閉じている（WAL を本体へ戻している）最中に開いたプロセスが待たずに「database is locked」で落ちる。実測（2026-12-07）: このテストで、既にある DB は 96 回中 9〜18 回、空の DB は 80 回中 19〜58 回落ちた（5 回流して 5 回とも）。
  - `busy_timeout` を前に置いても、**新しいファイルを WAL へ切り替える 1 回目だけは待たずに BUSY が返る。** 切り替えは共有ロックでヘッダーを読んでから排他ロックへ上げるので、複数のプロセスが同時にすると互いに待つ形になり、SQLite はデッドロックを避けるために busy handler を呼ばずに BUSY を返す（`sqlite3_busy_handler` の説明にある振る舞い）。実測: 前に置くだけでは既にある DB は 0 回になったが、空の DB は 10 回流して 80 回中 2〜49 回落ち、失敗は全部この切り替え（rollback から WAL）だった。手を引いた側はロックを外しているので、少し待ってやり直せばよい（`switchToWal`。待ちは最大 `busy_timeout` まで）。両方を入れて、このテストを 20 回流して 3,520 回中 0 回。
  - マイグレーションの「適用済みか」の確認は `BEGIN IMMEDIATE` の中に置く。外へ出すと 2 つのプロセスが同じ表を二重に作ろうとして落ちるが、同じ条件で 240 回中 1 回しか起きないので、このテストでは守り切れない。ここを触るときは理屈で確かめる。
- `store.transaction(fn)` の `fn` は同期関数にする。`await` を挟むと COMMIT の後で残りが走るので、Promise を返したら ROLLBACK して例外にしてある。`DatabaseSync` は同期 API なので、1 プロセスの中の書き込みは自然に 1 本へ並ぶ。
- サーバーを起動するテストは、プロセスごとに別の DB ファイルを `ONKAN_DB_PATH` で渡す（`tests/api.test.js` は OS の一時フォルダの下に作る）。**Windows では開いたままの SQLite ファイルを消せないので、片付けはプロセスの `exit` を待ってから行う**（`stopServer`）。`child.kill()` だけで消しに行くと、`-wal` と `-shm` が残るか消すのに失敗する。**子プロセスの出力（stdout・stderr）を使うときは、`exit` ではなく `close` を待つ。** `exit` の時点では出力を読み終えていないことがあり、`tests/db.test.js` の「several processes」が Linux で 48 回中 2 回落ちた（2026-12-12。`close` にして 0 回）。
- **認証（2026-12-08、WP-3a、`T-704`。計画書 D3・D4）。** 完了条件は `tests/auth.test.js` が固定している。
  - セッション: クッキー（HTTPS では `__Host-onkan_sid`、development の HTTP では `onkan_sid`。下の「本番で動かす準備」）に 32 バイトの乱数（base64url 43 文字）を入れ、DB の `sessions` にはその SHA-256 だけを持つ（DB が漏れてもセッションを奪えない）。属性は `Path=/; HttpOnly; SameSite=Lax; Max-Age=…` で、`Secure` は development の HTTP 以外で必ず付ける（staging と production はリバースプロキシの後ろで HTTP に見えても付ける）。期限は最後の利用から先生 30 日・生徒 180 日。使われたセッションは 60 分ごとに期限を延ばし、そのとき Set-Cookie も出し直す（出し直さないと、サーバーでは有効なのにブラウザが Max-Age で捨てる）。ログイン・設定・参加・デモログインのたびに新しい値を作り、リクエストに付いていた前のクッキーのセッションは消す（他人が仕込んだ値のまま本人が入ると、その他人も入れる）。形の合わないクッキーは DB を引かずに捨てる。`X-Account-Id` は読まない。
  - **タブの名乗り（`X-Onkan-Account`、2026-12-10、WP-4b の F5）は認証ではない。** 本人はクッキーだけで決める。画面のタブは、ログイン中の API の要求に自分の `account_id` をこのヘッダーで書く（`/auth/*`・`/me`・`/health`・エラー報告には書かない。`ui/session.js` の `tabAccountHeaders`）。サーバーは `requireAccount` の 1 か所で、書いてあってクッキーの本人と違えば、何もせずに 409 `ACCOUNT_MISMATCH` を返す（`requireTeacher` もここを通るので、役割の 403 より先に 409 になる）。`/me` だけは `tabCheck: false` で外す（いま誰が入っているかを聞く経路なので、くい違っても答える）。ヘッダーが無い・空なら今までどおり（古いタブ、ほかの道具）。クッキーが無ければ、名乗りがあっても 401。同じブラウザに先生 2 人が入ると、先生 A のタブのクッキーが先生 B のものになり、以前は A のタブから B のクラスの一覧が読めて、生徒の追加・宿題・名簿から外す・あいことばの作り直し（元に戻せない）が B のクラスに効いた。403 も `student_id` のくい違いも起きないので、F4 の守りでは気づけなかった。名乗りは、F2・F3・F4 の入れ替わりもまとめて断る（本文の `student_id` の確かめ、問い合わせの `student_id` の 409、先生のタブの 403 → `/me` は二重の守りとして残す。同じタブの中で入れ替わると、タブの名乗りとクッキーは一致しても、置き場の持ち主とは違うので、本文の確かめは要る）。
  - **1 人あたりのセッションは 10 件まで（`MAX_SESSIONS_PER_ACCOUNT`、2026-12-15、WP-6）。** `issueSession` が新しいセッションを作った後、その人のセッションを最近使った（`last_seen_at`、同じなら後に作った）10 件だけ残し、ほかを消す（その端末はログインが切れる）。いま作ったセッションは時刻に依らず必ず残す（サーバーの時計が戻ると、ほかのセッションの `last_seen_at` がいまより後になり、時刻の順だけで選ぶとログインした直後に消していた。WP-6 の確認）。成功した参加には回数制限が無く、生徒の期限は 180 日なので、同じあいことばで入り続けると行が増え続けた（WP-3a の確認）。ほかの人のセッションには触らない（`tests/session-cap.test.js`）。行の数は `scripts/admin.js usage` で先生ごと（先生/生徒）と全体を見られる。
  - セッションを消すとき: パスワードを決めた・決め直したとき（その先生の全部）、先生を無効にしたとき（その先生だけ。生徒の練習は止めない）、生徒をアーカイブしたとき・参加コードを作り直したとき（その生徒）。`accountFor` も無効・アーカイブを弾くが、そちらだけに頼ると、アーカイブを戻した瞬間に古いセッションが生き返る（テストで固定）。
  - パスワード: `crypto.scrypt`（N=2^15, r=8, p=1、塩 16 バイト、鍵 32 バイト）。`scrypt$N$r$p$塩$鍵` の形でパラメータごと持ち、パラメータを強くしたら次のログインで掛け直す。比較は `timingSafeEqual`。下限は 10 文字（コードポイントで数える）、上限は 1024（JavaScript の文字列の長さ = UTF-16 の単位で数える。絵文字は 1 つで 2）で、文字種の規則は課さない。上限は、長い入力で scrypt を重くさせないため。上限を超えると、設定用リンクでは 400 `INVALID_PASSWORD`（リンクは消費しない）、ログインでは 400 `INVALID_REQUEST`（テストで固定）。
  - ログインの失敗は、メールアドレスが無い・パスワードが違う・まだ決めていない・無効にされた、のどれでも同じ 401 `INVALID_CREDENTIALS`。無いメールアドレスでも同じ scrypt を 1 回計算する（応答時間で有無が分からないように。テストで中央値の比が 0.5〜2 倍）。照合の後、トランザクションの中でハッシュが変わっていないことを確かめ直す（照合の最中に再設定されたら、古いパスワードでは入れない）。
  - 設定用リンク（`/#setup=<トークン>`）: 7 日間、1 回だけ。`setup_tokens` には SHA-256 だけを持つ。新しいリンクを出すと、その先生のまだ使っていないリンクは使えなくなる。使うときは、scrypt の前に安い確認で断り、計算した後に `used_at IS NULL` を条件にした UPDATE で消費する。同時に 2 回使っても通るのは先に書けた 1 回だけ（条件なしで書くと 2 回とも通る。テストで固定）。無い・使用済み・期限切れ・無効にされた先生のリンクは、どれも同じ 400 `INVALID_SETUP_TOKEN`。パスワードの長さが足りないとき（400 `INVALID_PASSWORD`）はリンクを消費しない。
  - 設定の画面（`renderSetup`）は、開いたらすぐ `POST /api/v1/auth/setup/check` でリンクを使い切らずに確かめ、先生のメールアドレスを読み取り専用の `autocomplete="username"` の欄（パスワードの欄より前）に入れる（2026-12-15、WP-6。パスワード管理ソフトが新しいパスワードをメールアドレスと結び付けられるように）。使えないリンクなら、パスワードを打つ前に欄を閉じて理由を出す。確かめの失敗は設定用リンクの回数制限（IP ごとに 15 分で 10 回）で数え、成功は戻す。つながらないときは欄を空のままにして、パスワードは決められる。実際のパスワード管理ソフト（iPhone の Safari、Android の Chrome）ではまだ確かめていない。
  - 参加コード: `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`（0・O・1・I・L を除く 32 文字）から 10 文字。`crypto.randomBytes` の各バイトの下位 5 ビットを使う（256 が 32 で割り切れるので偏らない）。入力は NFKC で全角を半角へ寄せ、空白とハイフンを除き、大文字へ揃える。先生の画面に出し直すために平文で持つ。無いコードとアーカイブした生徒のコードは同じ 401 `INVALID_JOIN_CODE`。
  - 他サイトからの操作: GET / HEAD / OPTIONS 以外は、経路を見る前に `Origin` を見る（403 `FORBIDDEN_ORIGIN`）。`ONKAN_PUBLIC_ORIGIN` があれば文字列の完全一致（前方一致にすると `https://onkan.example.com.evil.test` を通す）。`Origin` が無ければ `Sec-Fetch-Site: same-origin` のときだけ通す。`Origin: null` は通さない。`ONKAN_PUBLIC_ORIGIN` の無い development では、`Origin` のホストとポートが `Host` と同じことを条件にする（LAN の `https://<LAN IP>:8443/` を壊さないため。development でも `ONKAN_PUBLIC_ORIGIN` を設定すると完全一致になり、別のホスト名では書けなくなる）。staging と production は、`ONKAN_PUBLIC_ORIGIN` が無い・URL でない・パスや問い合わせが付いていると起動しない（黙って検査を外さない）。本文のある書き込みは `Content-Type: application/json` だけを受け、ほかは 415（フォームは別サイトから送れるため）。**webhook（`POST /api/v1/billing/webhook`）もこの判定の内側に置いている。** 計画書 D3 は Stripe の webhook を「署名で認証するので対象外」とするが、いまの受け口は署名を検証しないので、外すと誰でも別のサイトから書き込める。署名の検証を入れる WP-7 で外す（2026-12-08 にユーザーが決定）。`monitoring.js` の `sendBeacon`（`application/json` の Blob）はブラウザが同じ Origin を付けるので届く（2026-12-08 にブラウザで 202 を確認）。
  - 回数制限（`server/rate-limit.js`。プロセス内のメモリで、鍵の数に上限がある）: ログインは IP ごとに 15 分で 20 回の失敗、メールアドレスごとに 5 回続けて失敗したら 30 秒から倍々で最大 15 分待たせる。参加コードは IP ごとに 15 分で 30 回の失敗、設定用リンクは 15 分で 10 回の失敗、エラー報告は IP ごとに 10 分で 30 件（成功も数える）。**数えるのは照合の前で、成功したら戻す。** 照合（scrypt）の後で数えると、同時に投げた推測が数え終わる前に全部照合へ進む（同じメールアドレスへ 12 件同時に送ると 5 件が 401、7 件が 429 になることをテストで固定）。429 には `Retry-After` を付ける。プロセスを再起動すると数え直しになる。メールアドレスごとの鍵は小文字に揃え、前後の空白を除いて数える（大文字小文字を変えて外せないことをテストで固定）。
  - 相手の IP は `req.socket.remoteAddress`。`ONKAN_TRUST_PROXY` が有効なときだけ `X-Forwarded-For` の**一番右**（手前のリバースプロキシが付け足した値）を使う。左側は相手が自由に書けるので、左を使うと偽の値で制限が外れる。`X-Forwarded-Proto` も同じときだけ信じる。
  - 生徒の上限はアーカイブしていない生徒を数え、数えて足すまでを 1 つのトランザクションにする（同時に 8 件足しても free の 3 人を超えない。テストで固定）。アーカイブを戻すと上限を超えるなら断る（アーカイブを繰り返して上限を外せないように）。プランを下げても、いる生徒の練習は止めず、追加だけを断る。
  - エラー報告（`client_errors`）に入った `#j=` と `#setup=` の後ろは、保存する前に `[redacted]` へ置き換える。`monitoring.js` も送る前に `href` の `#` 以降を落とす（WP-3b）ので、二重の守りになっている。
  - **画面からの意見（2026-12-15、WP-6）。** 先生のノートの一番下の「ご意見・不具合を送る」（`feedbackSection`、`<details>` にたたんである）から `POST /api/v1/feedback` へ送る。受けるのは先生だけで、生徒は 403（子どもの自由記述を集めない。表の `account_type` は生徒の行も持てるが、いまは入らない）。本文は改行を `\n` に揃えて前後の空白を除き、空なら 400、2,000 文字（コードポイント）を超えたら 400（`details.max_length`）。回数制限は先生ごとに 1 時間 10 件（成功も数える）。`#j=`・`#setup=` の後ろはエラー報告と同じく `[redacted]` にしてから保存する。運営者は `scripts/admin.js feedback` で新しい順に読む。プライバシーポリシーの 1 章に「ご意見」の行を足した。
  - **お問い合わせフォーム（2026-12-29。窓口をフォームにするのは 2026-12-23 のユーザーの決定）。** `contact.html` から `POST /api/v1/contact` へ送る。先生も保護者も、ログインせずに送れる（規約・プライバシーポリシー・ようこそ画面から開く）。守りは `tests/contact.test.js` と `tests/contact-ui.test.js` が固定している。
    - 入力の決まりと画面の言葉は `ui/contact-rules.js` だけに置き、サーバーは `start()` で動的 import して同じ `checkContact` で検査する。**値をサーバーへ書き写さない。** このモジュールで DOM を触らない（サーバーが起動しなくなる）。用件の id（`usage`・`privacy`・`other`）は DB の CHECK にもあるので、変えるならマイグレーションを書く。
    - 誰でも送れる文を運営者が端末で読むので、制御文字（ESC など）と文字の並びを逆にする文字は受け取ったときに除き、`admin.js contact` は本文の行の頭に `|` を付ける。`#j=`・`#setup=` の後ろは意見と同じく `[redacted]`。
    - 返信先と本文は、応答にもログにも出さない。画面はクッキーを送らず（`credentials: "omit"`）、サーバーも見ない（だれとして入っている端末から来たかを結び付けない。プライバシーポリシー 1 章）。
    - 回数制限は送り主（IP。IPv6 は /64 でまとめる。`senderKey`）ごとに 1 時間 5 件と、全体で 1 時間 30 件。どちらも受け付けた分だけを数え、書き誤りは数えない。全体の枠を 1 日にしないのは、使い切られた日に窓口が一日閉まらないようにするため。
    - 人に見えない欄（`leave_empty`）が埋まっていたら断る。**「送れた」と答えて捨ててはならない**（ブラウザの自動入力で本物の人の欄が埋まると、記録の削除の依頼が黙って消える）。
    - 残す期間は、対応済みにしてから 365 日（`server/db.js` の `CONTACT_KEEP_DAYS`）。サーバーが起動したときと 1 日ごとに消す。未対応のものは消さない。変えるときは `privacy.html` 8 章も直す。
    - 届いても知らせは来ない。運営者が `admin.js contact`（未対応だけを出す）か `usage` の最後の行を見る。`delete-teacher` はお問い合わせを消さず、同じ返信先のものがあれば件数を知らせる。
  - **`ONKAN_ENV` は必ず明示させる**（3 章。`server/settings.js` の `requireEnvironment`）。無い・空・`development` / `staging` / `production` のどれでもない（大文字小文字の違いを含む）ときは、サーバーも `admin.js` も理由を出して起動せず、DB も開かない。大文字小文字まで揃えるのは、Windows と macOS ではファイル名の大文字小文字を区別しないので、`Production` でも `config/env.production.json` が読めてしまい、`=== "production"` の判定（lab の閉鎖など）だけが外れるため。
  - リクエストの URL は固定の基準（`http://localhost`）で組み立て、`try` の内側に置く（`requestUrl`）。使うのはパスと問い合わせだけである。以前は `Host` ヘッダーを基準にしていて、`Host: a b` 1 本で `new URL` の例外が `try` の外で起き、プロセスごと落ちた（WP-3a の確認の F2。HEAD からあった）。回数制限はプロセスのメモリにあるので、落として起動し直させれば制限を外せる。`Host` を読むところ（development の Origin の判定）は `req.headers.host` を直接見て、比べられない値なら 403 で断る。
  - `scripts/admin.js` はコマンドごとに受け付けるオプションを決めてあり（`OPTIONS`）、ほかのオプションと、同じオプションの 2 回目は終了コード 2 で断る。エラーにはオプションの名前だけを出し、値は出さない（`--password <値>` を黙って受け付けると、先生は作られ、値がシェルの履歴にだけ残る）。
  - 500 の応答は、development 以外では例外のメッセージを返さない（ログには出す）。壊れた JSON の本文は 400 `INVALID_JSON`、オブジェクトでない本文は 400 `INVALID_REQUEST`、大きすぎる本文は 413 で、どれも 500 にしない。API の応答には `Cache-Control: no-store` を付ける。
  - マイグレーションは `sql` と同期関数 `up(db)` のどちらか、または両方を持てる（参加コードのように SQL だけでは書けない変更のため）。両方あれば同じ `BEGIN IMMEDIATE` の中で `sql` → `up` の順に流し、`up` が Promise を返したら巻き戻して例外にする。
  - テストの道具: `tests/helpers/http-session.js`（Node の `fetch` はクッキーを持ち回らず `Origin` も付けないので、Set-Cookie を受けて次へ付け、既定で `Origin` を付ける）と `tests/helpers/onkan-server.js`（サーバーと `admin.js` を子プロセスで動かす。手元のシェルの `ONKAN_PUBLIC_ORIGIN` と `ONKAN_TRUST_PROXY` は空にし、`ONKAN_ENV` は持ち込まずに呼ぶ側が決める。サーバーは渡されなければ development。値に `undefined` を渡すとその変数を消す。不正な `Host` を送る `sendRawRequest` もここにある）。`tests/api.test.js` の所有関係のテストはクッキーで通し、1 つも落としていない。デモの先生は free（3 人）なので、`tests/api.test.js` は `before` で `admin.js set-plan` を使って beta にしてから生徒を足す。
- **画面のログイン（2026-12-08、WP-3b、`T-704`）。** 判定と言葉は `ui/session.js`、画面は `app.js` の「アカウント」「ようこそ」「先生のノート」。
  - ログインしているかどうかは `GET /api/v1/me` だけで決める。以前の版が `localStorage` に置いていた `onkan_account` は読まず、起動時に見つけたら消す。端末に置いた写しを信じると、書き換えるだけで別の人の名前と端末内の記録（`ui/store.js` はアカウント ID ごと）が出る。端末内の記録のキーも `/me` の `account_id` から取る。
  - `api()` はクッキーで通信し（本人を決めるのはクッキーだけ）、`X-Account-Id` を付けない。ログイン中は `X-Onkan-Account` でタブの本人を名乗る（10 章「認証」）。失敗は `ApiError`（`status`・`code`・`details`・`retryAfter`）で投げる。**画面にサーバーの英語の `error.message` を出してはならない。** `errorText()` が `error.code` を 3 章 6 の言葉づかい（生徒はひらがな多め、先生は手帳の語彙）へ置き換える。生徒の上限は `/me` の `plan` と `student_limit`、429 は `Retry-After` で待つ時間を言う。`tests/session-ui.test.js` が、どの code の文にも英字 4 文字以上・「セッション」「トークン」「サーバー」・3 桁の数が入らないことを固定している。
  - ログイン中に 401 が返ったら（期限切れ、先生があいことばを作り直した・名簿から外した、別の端末でログアウトした）、ようこそ画面へ戻して理由を伝える（`sessionLost`）。読み込みの途中で戻ったときに古い画面を描き直さないよう、`renderHome` などは await の後に `stillSignedIn(me)` を確かめる。**練習の結果の送信が 401 なら、結果を端末の置き場へ入れてから戻す**（計画書 D5 の受け口。つながらない・5xx・429 も置く。400 などは送り直しても通らないので置かない）。
  - `#j=` と `#setup=` は、`app.js` を読み込んだ最初（`/me` などの通信より前）に `history.replaceState` でアドレスから消す。`replaceState` なので「戻る」でも出てこない。開いている画面にリンクを貼り直したとき（`#` だけが変わり、読み込み直さない）のために `hashchange` でも読む。`monitoring.js` は別に `href` の `#` 以降を落とす（app.js より前に起きたエラーのため）。
  - 先生として入ったまま参加リンクを開いたら、黙って生徒に入れ替えずに確かめる（サーバーは参加のたびに前のクッキーのセッションを消すので、先生はログアウトする）。
  - 「あいことばを作り直す」と「名簿から外す」は、画面の中の確認の欄（`inlineConfirm`）で確かめる。`window.confirm()` は使わない（ブラウザのプレビューでは自動で取り消され、手帳の見た目からも浮く）。練習の「やめる」も、WP-4b から画面の中の欄（`askQuit`）で確かめる。`app.js` に `confirm(` は残っていない（`tests/app-guards.test.js`）。
  - 画面の言葉: 参加コードは「あいことば」、アーカイブは「名簿から外す」「名簿にもどす」。生徒を追加する欄は呼び名とレベルだけで、連絡先の欄は無い（3 章 5）。
- **手帳（2026-12-08、WP-4a、`T-705`。計画書 D5）。** 判定は `server/notebook.js`、保存は `server/db.js` の `recordTrainingResult`。完了条件は `tests/notebook.test.js`（判定と保存、複数のプロセス）と `tests/notebook-api.test.js`（経路）が固定している。画面がこれを使う決まりは、下の「手帳の同期（画面）」。
  - 基準（`STAMP_ACCURACY`・`STAMPS_TO_CLEAR`・`STEPS`・`ALL_NOTES`・`SONGS`・`STICKERS`、いまのステップを決める `currentStep` と `stepStatus`）は、画面と同じ `ui/` のモジュールを `start()` で動的 import する（`loadRules`。`tests/songs.test.js` と同じ `pathToFileURL` の読み方）。**値をサーバーへ書き写してはならない**（`server/notebook.js` に 0.85 や段階の ID が無いことをテストで確かめている）。読めない・形が合わないときは例外にして起動しない（黙ってスタンプの判定を飛ばさない）。読み込みの時点で `document`・`localStorage` などに触れないことは、罠を置いた子プロセスで確かめている。`ui/` のモジュールの一番外側に DOM を触る文を足すと、このテストが落ちる。
  - `POST /api/v1/training-results` は `client_result_id`（8〜64 文字の `A-Za-z0-9_-`。画面は UUID を作る）があれば D5 の結果として扱う。無いのに D5 の項目（`kind`・`step_id`・`song_id`・`note_stats`・`sticker_id`・`local_day`・`input_counts`・`mic_stats`・`screen`・`duration_ms`）があれば 400（`details.field` が `client_result_id`）。**D5 の結果は生徒本人からだけ受ける**（WP-4b、WP-4a の確認の判断 3）。先生が `client_result_id` か D5 の項目のどれかを送ると、本文を読んだ直後（再送の照会より前）に 409 `ACCOUNT_MISMATCH`（`hasNotebookFields`）で、保存せず何も返さない。先生の練習を生徒の練習としてβの数字へ入れないため。**403 ではなく 409 にしてある**（WP-4b の F3、2026-12-10）。先生のセッションに D5 が届くのは、同じブラウザで先生が入って生徒のタブのクッキーが替わったときだけで、403 だと生徒の画面が「送り直しても通らない」と読んで置き場から捨てていた（サーバーには 0 件）。D5 の結果は「練習した生徒本人のセッションでだけ受け、それ以外は入れ替わりとして断る」にそろえた。403 へ戻してはならない（`tests/notebook-api.test.js` と `verify:server` が落ちる）。いまの画面の形の結果は、先生も今までどおり送れる。どちらも無い結果（いまの画面が送る形）は今までどおり保存して手帳に触らず、応答も `{ result }` のまま（音名の検査も掛けない）。
  - D5 の結果の検査（400 `INVALID_REQUEST`、`details.field` に項目名）: `kind` は `step` / `assignment` / `song` / `weak`。`step_id` は kind が step のときだけで `STEPS` に、`song_id` は song のときだけで `SONGS` に、`assignment_id` は assignment のときだけで、空か空でない文字列（`0` や `false` は持ち主の確認より前に 400。以前は `if (body.assignment_id)` の確認をすり抜けて `"0"` として保存された。持ち主の確認は従来どおり 403）。`local_day` は形（`YYYY-MM-DD` で実在する日付）が違えば 400。形が正しければ断らない: 「生徒を作った日（`students.created_at` の UTC の日付）の前日」から「サーバーの UTC の日付の翌日」まではそのまま受け、幅の外（未来、生徒を作る前）は `local_day` を null で保存して、手帳の `days` と連続日数には受け取った日（`created_at`）の UTC の日付を使う（`practiceDay`）。スタンプ・音の記録・シールは幅の外でも普通に数える。下限が何日前でもよいのは、置き場の結果が数日〜数週間遅れて届くため（前後 1 日で断ると 400 になり、400 は置き場に残さないので練習が消える。時計のずれた端末では毎回そうなる）。下限を生徒を作った日にするのは、時計を戻した端末が「最初の練習から何日目」（計画書 6 章）を壊さないため。上限を翌日にするのは、未来の日付が連続日数の「最後の日」に居座らないため（日本の 0〜9 時は端末の日付が UTC より 1 日進んでいる。世界の時差 UTC-12〜+14 は翌日までに収まる）。`validateResult` は生徒を作った時刻を 4 つ目の引数で受け、無ければ例外にする（黙って下限を外さない）。`total_questions` は 0〜1000 の整数、`correct_count` はそれ以下、`accuracy` は `correct_count / total_questions` と 0.0005 以内（画面は小数 3 桁に丸めて送る）。音名（`missed_notes`・`weak_notes`・`note_stats` のキー）は `ALL_NOTES`。`note_stats` は `{ n, ok, ms }` だけで、`ok ≤ n ≤ 10000`、`ms ≤ ok × 60000`。`sticker_id` は `STICKERS`。`input_counts` は `mic`・`screen`（画面の鍵盤）・`computer`（パソコンのキー）、`mic_stats` は `attacks`・`resolved`・`unresolved`・`clipped` と `mode`（`full` / `legacy_pitch_only` / `unknown`）、`screen` は `{ width, height }`、`duration_ms` は 6 時間まで。入れ子の中の知らないキーは断り、一番外側の知らない項目は従来どおり読み捨てる。検査は壊れたデータを入れないためのもので、段階を飛ばす不正は防がない（D5）。
  - スタンプはサーバーが決める。送られた `accuracy` ではなく `correct_count / total_questions` が `STAMP_ACCURACY` 以上なら、その段階にスタンプを 1 つ押す（3 つを超えても数える。端末と同じ）。押したことで `STAMPS_TO_CLEAR` に届いたときだけ `step_cleared` と次の段階（`next_step_id`。最後の段階なら null）を返す。曲は最高の正解率を持つ（初めての曲は「最高」と言わない）。宿題と苦手な音の練習は、段階にも曲にも数えない。その結果で何が起きたか（`outcome`: `stamp_earned`・`step_cleared`・`next_step_id`・`song_best`・`sticker_new`）を結果と一緒に保存し、再送にはそれを返す。
  - 同じ `client_result_id` は**同じ生徒の中で**一意（索引 `training_results_by_client_id`）。再送は何も書かずに、保存済みの結果・そのときの `outcome`・いまの手帳を 200（`duplicate: true`）で返す。**再送の判定は、本文の検査と宿題の持ち主の確認より前に行う**（順番は、ログイン → 生徒の決定 → 本文の `student_id` の照合（生徒のとき。違えば 409）→ `canAccessStudent` → 再送（`store.findSavedResult`）→ 宿題の持ち主 → 検査 → 保存）。置き場の結果は遅れて届くので、その間に段階・曲・音名の一覧が変わっていても、保存済みの結果の再送が 400 にならないようにするため。いまの画面の形の結果の `accuracy` の検査もこの後にあるので、扱えない生徒への壊れた結果は 400 ではなく 403 になる。保存の前にトランザクションの中でもう一度確かめる。確かめるのは `BEGIN IMMEDIATE` の中なので、同時に届いても（別のプロセスからでも）保存は 1 件。別の生徒が同じ ID を送ると、その生徒の新しい結果になり、他人の結果も手帳も返さない。**練習した生徒（本文の `student_id`）とセッションの生徒が違えば、再送の照会より前に 409 `ACCOUNT_MISMATCH` で断る**（WP-4b の F2。結果を送っている間に、同じタブの参加リンクや別のタブでの参加でクッキーが別の生徒に替わると、A の練習が B の分として保存されていた）。画面はいつも練習した生徒の `student_id` を載せる。`student_id` の無い本文（API を直接使う場合）は今までどおりセッションの生徒の分になる。再送の照会はこれまでどおりセッションの生徒で引く（二重の守り）。この 409 があるので、「照会に本文の `student_id` を使う」変異（WP-4a の確認の判断 1。以前は 1 件のテストが落ちた）は、本文の `student_id` がセッションの生徒と同じときしか照会まで届かず、動きが変わらない。照会の絞り方を守るテストは、`student_id` を書かずに他人の `client_result_id` を送ると自分の新しい結果（201）になることを確かめる形に替えた。結果の保存と手帳の更新は 1 つのトランザクションで、片方が失敗すれば両方とも残らない。手帳の読み・足し・書きもこの中にあるので、2 台から同時に届いても更新を取りこぼさない（6 プロセス × 8 件で確かめた）。
  - 手帳（`notebooks.data`）の形は `{ version: 1, steps: { 段階: { stamps, best, sessions } }, songs: { 曲: { best, plays } }, note_stats: { 音名: { n, ok, ms } }, stickers: { シール: 枚数 }, days: { "YYYY-MM-DD": 回数 } }`。端末の記録（`ui/store.js`）に合わせたが、端末ごとの好み（`settings`: 鍵盤の文字・音・マイク）は持たず、シールは「いつ」を持たずに種類ごとの枚数にし、練習した日は新しい方から 400 日だけ残す。キーは一覧の中か日付に限られるので、練習を重ねても大きくならない（3000 回で 16KB 未満をテストで固定）。端末の写しも WP-4b からこの形に揃えた（下の「手帳の同期（画面）」）。
  - 読み出しは `GET /api/v1/notebook`（生徒本人。先生は 403）と `GET /api/v1/students/{id}/notebook`（その生徒の先生だけ。ほかの先生・生徒は 403）。どちらも `{ student_id, notebook, summary, updated_at }` で、`summary` は `current_step_id`・`current_step_stamps`・`stamps_to_clear`・`cleared_steps`（先生のノート用。`GET /api/v1/progress` も返す）。まだ D5 の結果が無ければ空の手帳と `updated_at: null`。
  - **段階・曲・シールの ID と音名は、手帳と練習結果のキーとしてサーバーに残る。変えない。** 変えると、置き場に残っている結果が 400 で失われ（再送は検査より前に答えるが、まだ一度も届いていない結果は検査を通らない）、手帳のキーが孤立する。変えるなら、移し替えのマイグレーションを書く。
  - 先生の「れんぞく」（`GET /api/v1/progress` の `streak_days`、`computeProgress` は `server/notebook.js` へ移した）は練習した日で数える。`local_day` があればそれ、無い結果（いまの画面の形と、幅の外で null にした結果）は `created_at` の UTC の日付。最後に練習した日がサーバーの UTC の前日より前なら 0、そうでなければ最後の日から遡って続いた日数。以前は「UTC の今日に練習していること」を求めたので、日本の朝 9 時前の練習が前日扱いになり、練習した日でも朝のうちは 0 が出ていた。前日までを許すのは、端末の `streakDays`（今日まだでも昨日まで続いていれば途切れない）に合わせたため。生徒の時差はサーバーに分からないので、日本の生徒が 1 日休んだとき、先生の画面で 0 になるのは日本時間の翌朝 9 時（UTC の日付が変わる時）まで遅れる。
  - マイグレーション 3 番（`notebooks`）で `training_results` に D5 の列（`client_result_id`、`kind`（CHECK つき）、`step_id`、`song_id`、`local_day`、`note_stats`、`sticker_id`、`input_counts`、`mic_stats`、`screen`、`duration_ms`、`outcome`）を足し、`(student_id, client_result_id)` に一意の索引（`client_result_id` のある行だけ）を張り、`notebooks` の表を作った。WP-3 の DB（2 番まで、結果のある生徒がいる）を開くと足され、記録は残る（テストで固定）。`GET /api/v1/training-results` の結果には新しい列も載る（いまの画面の形の結果ではどれも null）。`outcome` は POST の応答にだけ載せる。
- **本番で動かす準備（2026-12-10、WP-5、`T-706`）。** 完了条件と守りは `tests/release.test.js`・`tests/auth.test.js`・`npm run verify:server` が固定している（守りを 1 つずつ外した 30 通りで、30 通りとも落ちる）。
  - **クッキーの名前は、`Secure` を付けるところでは `__Host-onkan_sid`、development の HTTP では `onkan_sid`**（2026-12-10 にユーザーが決定）。リクエストごとに決め（`sessionCookieName`。development でも `X-Forwarded-Proto: https` なら `__Host-`）、その名前だけを読む。ブラウザは `__Host-` の付いた名前を Secure・`Path=/`・Domain 無しでしか受け取らないので、同じ登録ドメインの別のサブドメインや HTTP のページから同じ名前を仕込めない。**同じ名前が複数届いたら、形の合うものを届いた順に全部試し、生きている最初の 1 つを使う**（`readSessionCookies`・`liveSessionFrom`）。先頭だけを見ると、古い値や偽の値が前にあるだけで本人が 401 になる（WP-3a の確認で見つかった）。ログイン・ログアウトは届いた全部のセッションを消す。名前を変えたので、WP-5 より前の本番のログインは無い（本番はまだ無い）。`Domain` を付けてはならない（付けるとブラウザが `__Host-` のクッキーを捨てる）。
  - 応答ヘッダー（`applySecurityHeaders`。API・静的・404 のすべて）: CSP・`nosniff`・`Referrer-Policy: same-origin`・`Permissions-Policy: microphone=(self), camera=(), geolocation=()`・COOP、`features.noindex` なら `X-Robots-Tag`、development 以外は HSTS。**CSP に `'unsafe-inline'` を足してはならない。** JS から書く `style`（CSSOM。`ui/notation.js` の幅など）は CSP の対象外なので要らない。外の読み込みは Google Fonts の CSS（`style-src`）と文字（`font-src`）だけ。AudioWorklet は `script-src 'self'`、Worker は `worker-src 'self'`、鍵盤の WAV は fetch なので `connect-src 'self'` で通る（プレビューで full 二段階が動くことを確かめた）。画面に外のものを足すときは CSP を直し、全画面をブラウザで開いて違反が無いことを確かめる。旧版の画面だけは VexFlow の CDN と inline の style を許す。`ONKAN_CSP_REPORT_ONLY` は本番で画面が壊れたときの一時的な逃げ道。
  - 静的ファイル: 強い `ETag`（本文の sha256）と 304、HTML・JS・CSS は `no-cache`（毎回確かめる。古い `app.js` が端末に残ると、画面とサーバーの約束が食い違う）、`.wav` と `.ttf` は 30 日。GET・HEAD 以外は 405。
  - 本文の上限: API 64KB、エラー報告 8KB、webhook 2MB。超えたら 1MB までは読み捨ててから 413 を答えて切る（送っている最中に切ると、fetch は 413 を受け取れず「つながらない」になる）。`monitoring.js` は文字数で切り（message 1200、ほか 300）、最後に JSON にした後のバイト数を測って 8KB に収まるまで縮める（制御文字は JSON で 1 文字 6 バイトになる）。上限を下げるときは両方を直す。
  - `GET` と `HEAD /api/v1/health` は `schema_migrations` を読み、60 秒に 1 回（失敗の後は 5 秒に 1 回）、`user_version` を同じ値に書き直して**書けるか**も確かめる。どちらかが駄目なら 503。読めるだけを見ていると、ディスクが一杯で練習の結果が全部 500 でも 200 を返す。エラー報告は新しい 5000 件だけを残し、端末を見分ける ID は送らず保存しない（プライバシーポリシー 1 章）。
  - **署名を検証しない webhook を開けてはならない。** `features.billing` はどの環境も `false` で、経路ごと 404。以前は production だけ `true` で、ログインしていない誰でも DB を太らせられた（1.5 秒で 114MB）。
  - `PORT` は 1〜65535 の整数、staging と production の `ONKAN_PUBLIC_ORIGIN` は `https://`（`localhost`・`127.0.0.1`・`[::1]` の http だけは手元の確認用に許す）、`ONKAN_TRUST_PROXY` は staging と production では `true` か `false`（書き忘れを黙って `false` と読むと、全員が nginx の 1 つの IP として回数制限に掛かる）でなければ起動しない。
  - **本番の設定ファイル（`/etc/onkan/onkan.env`）の読み手は `node --env-file` だけにする。** systemd のユニットに `EnvironmentFile=` を書いてはならない。行の後ろの `# 注釈` を node は捨て、systemd は値の一部にするので、サーバーだけ別の名前の DB を作って動いた（2026-12-12 に本物の systemd で再現）。
  - staging と production では、DB が無いのに隣に `.before-restore-*` か `.restoring` があれば、サーバーも `admin.js` も起動しない（`assertNotMidRestore`。復元の途中で落ちた形で、空の DB を作って動き出さない）。
  - `ONKAN_BIND`: staging と production の既定は `127.0.0.1`（nginx だけがつなぐ）。nginx は `X-Forwarded-For` を `$remote_addr` で上書きし、サーバーは `ONKAN_TRUST_PROXY` のときだけその一番右を読む（10 章「認証」）。
  - 旧版の画面（`/legacy/original/`）は `features.legacy_app`（development だけ）。ルート画面の鍵盤の音は `/wav/` で別にあるので、旧版を閉じても鳴る。
  - Noto Music は `fonts/` から配る（`@font-face`、`font-display: block`）。Google Fonts から読むのは本文の 2 つの書体だけ。Google Fonts を遮っても、譜面の記号の字形と位置は変わらない（HEAD と画素で比べて 0 個の違い）。`fonts/` は `.gitattributes` で binary。版を替えるときは 2 章の位置の補正を測り直す。
  - バックアップは `scripts/backup.js`（`server/db.js` の `backupDatabase` = `VACUUM INTO`、`inspectDatabase`、`databaseUse`）。**DB を `cp` で写してはならない**（本体と `-wal` の食い違った組を写すと壊れる）。`restore` は、Onkan の DB でない写し（空のファイルを含む）・壊れた写し・新しいスキーマの写し・いまの DB 自身を断り、サーバーが動いていても断る（動いたまま入れ替えると、サーバーは脇へ移した方へ書き続ける）。新しいファイルを書き終えて確かめてから、いまの DB と `-wal`・`-shm` を `.before-restore-<日時>` へ移して入れ替え、途中で失敗したら元へ戻す。`databaseUse` は SQLite の頭書きの無いファイルを開かない（開くと SQLite が隣の `-wal` を消す）。`restore` は最後に、写しの後にした先生の無効化などが元に戻っていることを写しの日時と一緒に言う（セッションは消さない）。`create` は、先生が 0 人なのに前の写しには先生がいるとき、失敗にして古い写しを 1 つも消さず、30 日より古い `.before-restore-*` を消す。root で流すと、作ったファイルの持ち主を置き場のフォルダに揃える。本番は毎日 04:30 ごろに取り、14 日ぶん残す（`deploy/onkan-backup.timer`）。
  - 版の入れ替えは `deploy/onkan-release.sh`（VPS では `onkan-release install` と `onkan-release rollback [--with-db]`）。**止める前に全部確かめ**（設定・DB・スキーマ・ユニット・同じ版でないこと）、止めた後はどこで失敗しても、コード・ユニットと、スキーマが進んでいれば DB も、元へ戻して起動してから終わる（EXIT の後始末 1 か所で受ける）。**手順を足すときは、後始末が戻せる順に置く。** 以前は、更新の途中で失敗すると止めたまま終わる・マイグレーションの後の失敗でコードだけ戻して起動できない、の形があった。最後まで入った版には `.deploy-done` の印を置く。印の無い `/opt/onkan`（途中で殺された回の残り）は、次の `install` が片付けてから進む（`settle`）ので、どこで殺されても同じ手順をもう一度流せば揃う。**入れ替えの順や印を変えたら、`tests/deploy.test.js` の「killed at any step」を必ず流す。** health が 200 になった 5 秒後に、同じプロセスがまだ答えることも見る。展開する前に空きを見て（`check_space`）、成功しないで終わるときは `/opt/onkan.new` を残さない（残すと同じディスクのほかのサイトまで書けなくなる）。止めた後の `node`（写しと復元）は `setsid -w` で端末から切り離す（SSH が切れると、sudo が HUP を node へ届けて途中で終わらせる）。古い写しを消すのは毎日のタイマーだけ（道具が消すと、戻すはずの写しを戻す直前に消す）。**画面に出す「次の 1 行」は、その状態で本当に直る命令にする**（`can_go_back`。起動しない版を入れている最中に VPS が再起動すると、`systemctl restart onkan` では直らない）。設定は手で切り出さず、サーバーと同じ読み方（`node --env-file` と `loadSettings`）をする。確かめは `tests/deploy.test.js`（偽の systemctl で本当に流す。Linux だけで走るので、Windows の `npm test` では飛ばされる。触ったら WSL か CI で流す）。途中で殺す検査を書くときは、道具が本当に SIGKILL で終わったこと（終了コードが `null`）を確かめる。殺したつもりで殺していない検査は、何を壊しても通る。
  - `deploy/` の改行は LF（`.gitattributes`）。Windows で編集して CRLF にすると、VPS で `bash` と systemd が読めない。`docs/DEPLOY.md` と `deploy/` に、VPS の IP アドレス・SSH のユーザー・鍵の場所・ほかのサービスの設定の中身を書かない（`<VPS>`・`<ドメイン>`・`<ポート>` で書く）。
  - CI（`.github/workflows/ci-cd.yml`）は Node 24 で `npm test` と `npm run verify:server`。job の `if:` で `secrets` を読むと、ワークフローのファイルが不正になって 0 秒で落ちる（WP-5 の前はそうだった）。
- **`app.js` の守りのテスト（2026-12-08、WP-4a）。** `tests/app-guards.test.js`。`app.js` は DOM を前提にしたモジュールで Node では読み込めないので、判定を `ui/session.js` へ寄せて直接呼び（`takeLinkFromLocation`、`shouldEndSession`、`unsentOwnerId`、`sendFailurePlan`、`unsentNotice`、`micErrorText`、`micModeNotice`）、`app.js` がそれを正しい場所と順で使うことは、`tests/helpers/js-source.js` で関数を名前で切り出して vm の中で偽物の `fetch`・`history` と動かすか、ソースを読んで確かめる。守っているのは (1) `#j=`・`#setup=` を、モジュールの読み込みの最中（`boot()` より前、最初の通信より前）と `hashchange` で `history.replaceState` で消すこと、(2) 送れなかった結果は**送る前に取った**本人の ID の置き場へ入れ、401 ならようこそ画面へ戻すこと（送っている間に別の生徒へ入れ替わっても、置き場は練習した本人のもの）、(3) 401 でようこそ画面へ戻すのはログイン中・`/auth/` 以外・`keepOn401` でないときだけ、(4) 画面の文に `.message`（サーバーやブラウザの英語）を入れないこと、のほかに `X-Account-Id` を送らないこと、`onkan_account` を読まずに消すこと、デモの入口は `features.demo_login` のときだけ出すこと。守りを 1 つずつ外した 28 通りの変異で、28 通りともこのテストが落ちることを確かめた（2026-12-08）。WP-4b で、手帳の同期と計測の守りを足した（10 章「手帳の同期（画面）」）。**`app.js` を書き換えるときは、守りの関数の名前（`takeLinkFromAddress`・`api`・`finishPractice`・`startMic`・`boot`、WP-4b から `unsentQueue`・`syncNotebook`・`renderHome`・`pressedKey`・`pressComputerKey`・`answer`・`heardAttack`・`heardPitch`・`quitPractice`・`askQuit`・`startPractice`・`bindChrome`・`advance`・`setCurrent`、WP-4b の確認の直しから `showPage`・`leavePractice`・`saveLocal`・`stillSignedIn`・`renderResult`、直しの確認の直しから `sendResult`・`accountChanged`、F4 から `switchedAway`・`followSwitch`・`toastError`・`renderTeacher`・`renderStudentDetail`）と、読み込みの最初で `const linkAtLoad = takeLinkFromAddress();` を呼ぶ形を残すか、同じコミットでテストを直す。** 切り出しは名前で探すので、名前を変えるとテストは「見つからない」で落ちる（黙って通ることはない）。
  - マイクを使えないときの文（`startMic`）は、ブラウザや検出器の例外の文を出さず、`micErrorText` の決まった文（許可されていない・見つからない・ほかのアプリが使っている・このブラウザでは使えない・それ以外）から選ぶ。二段階の聴き取りを始められなかった端末では `micModeNotice` の文を出す（以前は検出器の `capability.message` をそのまま出していた）。どちらも理由はコンソールに残す。
- **手帳の同期（画面）と計測（2026-12-09、WP-4b、`T-705`。計画書 D5 と WP-4b の決め事）。** 判定は `ui/sync.js`（DOM も localStorage も触らない）、置き場と写しは `ui/store.js`、それを使うのは `app.js` の `unsentQueue`・`syncNotebook`・`finishPractice`。完了条件は `tests/sync.test.js`（判定を直接）と `tests/app-guards.test.js`（`app.js` の関数を切り出して、本物の `ui/sync.js`・`ui/store.js`・偽物の localStorage・`server/notebook.js` で数える偽物のサーバーと動かす）が固定している。
  - 写し（`onkan.v2.<アカウント ID>`）は**サーバーの手帳と同じ形**（`version`・`steps`・`songs`・`note_stats`・`stickers`（種類ごとの枚数）・`days`）に端末ごとの `settings` を足したもの。以前の形（`noteStats`、`stickers: [{ id, at }]`）は読むときに `migrateProgress` が写す。シールの配列が練習のたびに伸び続けていたのは、これで止まった。
  - 練習の途中は写しに触らない。答えは練習 1 回ぶんの `pr.noteStats` に数え（`recordAnswer(stats, …)`）、練習の終わりに結果として足す。以前は答えるたびに写しを書き換え、さらに**送る前に**スタンプ・シールを押していたので、サーバーが断った結果でも端末ではスタンプが押された。
  - 練習の終わり（`finishPractice`）: 置き場の持ち主は、練習を始めたときに取った本人（`pr.account`、`startPractice`）。最後の音から結果画面までの間にログインが切れた・別の人に入れ替わった（参加リンクを貼った、など）ら、いまのクッキーは本人のものではないので送らず、本人の置き場へ入れて本人の写しに数え、画面は描かない。送っている間に入れ替わったときも、別の人の画面・写し・ようこそ画面への戻しには触らない（WP-4b の確認の直し）。以下は送る前に取った持ち主で行う。生徒本人のとき（`shouldSendResult`）だけ、`syncExclusive` の中で `submitResult` を走らせる: 置き場の結果を古い順に 1 本ずつ送り（`flushUnsent`）、空になってからこの練習の結果を送る。送れたらサーバーの `outcome` で結果画面を出し、置き場が空なら写しをサーバーの手帳で置き換える（`replaceCopy`。`settings` は残す）。送れた後に別のタブが置き場へ足していたら、置き換えずに端末で数える（`applyToCopy`）。置き場を空にできなかった・この結果を送れなかったときは、置き場の最後へ入れ、写しに**サーバーと同じ規則**（`applyResult`。`ui/curriculum.js` の基準）で数えて、そのとおりに結果画面を出し「きろくは あとで 先生に とどきます。」を添える。400 など送り直しても通らない結果は置き場に入れず、写しにも数えない（スタンプもシールも出さない）。401 なら置いてからようこそ画面へ戻す。
  - **写しを数える・置き換える・保存するのは `syncExclusive` の中で、端末にいま保存されている写しを読み直したもの（`loadProgress`）に対して行う**（WP-4b の確認の O1）。メモリの `app.progress` を保存すると、開きっぱなしの古いタブが、別のタブの保存した新しいスタンプやシールを古いもので上書きした（実測: スタンプ 2→1、シール 1 枚が消えた）。どう数えるかは `ui/sync.js` の `settleCopy`（送れた・置いた・lost・rejected）で、lost と rejected では写しを保存しない。終わったら `app.progress` を読み直した写しに入れ替える（同じ本人のときだけ）。手帳を開くとき（`syncNotebook`）も同じで、置き換えたときだけ保存する。設定（鍵盤の文字・音・マイク）を保存する `saveLocal` は、保存されている写しを読み直して `settings` だけを書き換える。
  - **送信には時間の上限（`SEND_TIMEOUT_MS`、10 秒）がある**（O3）。練習の結果の送信、置き場の送り直し、手帳を開くときの読み込み（`/notebook`・`/assignments`・`/training-results`）は、`api()` の `timeoutMs` で打ち切る（本文の読み込みも含む。手帳を開くときは、送り直しの後の 3 つの読み込みを `renderHome` が決めた 1 つの締め切りで区切り、残りの時間（`timeLeft`。`timeoutMs: 0` は「区切らない」なので最小 1）だけを渡す。1 つずつ 10 秒にすると、止まった接続で手帳が出るまで 20 秒かかった（ブラウザで実測 19.5 秒、直して 10.0 秒）。本文の途中で打ち切ったときは空の答え `{}` にしない。手帳が空として読まれて写しが消えるため）。打ち切ると fetch は `AbortError` を投げ、`ApiError` ではないので `shouldKeepUnsent` が「残す」に分ける。**時間切れを 400 と取り違えて置き場から捨ててはならない**（テストで固定）。時間切れの結果が実はサーバーに届いていた場合、D5 の結果は同じ `client_result_id` の再送が 200 で一度だけ数えられるので害は無い。従来の形の結果（WP-3b の画面が置き場へ入れたもの）だけは二重に保存されうるが、置き場に残っているのは開発用の端末だけである。送信が 1 秒（`SENDING_NOTICE_MS`）を超えたら、練習画面の言葉の欄に「きろくを 先生に とどけています…」を出す。手帳の読み込みが止まっても、10 秒で端末の写しで手帳を描く。
  - 記録できなかった結果画面（`lost`・`rejected`）では、段階の欄に「正解率 85% でスタンプがもらえます。」を出さない（`stepResultText`。O2）。85% を超えているのにスタンプが無い理由が子どもに伝わらないため。下の「この れんしゅうは きろく できませんでした。」だけを出す。
  - 送り直しの決まり（`flushUnsent`）: 古い順に 1 本ずつ。送れたら外して次へ。送り直しても通らない（`shouldKeepUnsent` が false）なら外して次へ。401・つながらない・429・5xx ならそこで止め、残りは置いたまま。外せなかった（端末に書けない）ら止める（同じ結果を送り続けない）。置き場の D5 の結果は、練習の終わりに決めた本文（`client_result_id`・`local_day`）のまま送る（作り直さない）。WP-3b の画面が入れた従来の形の結果は従来の形のまま送る（手帳は更新されない）。`keepUnsentResult` は同じ `client_result_id` を 2 つ置かない。`removeUnsentResult` は読み直してから同じ 1 件だけを外す（その間に別のタブが足した結果は残る）。
  - 手帳を開くとき（`renderHome` の最初。起動時・ログイン時を含む）は `syncNotebook`: 本人の置き場を送り直し、空になったら `GET /api/v1/notebook` で写しを置き換える。送り直しが止まった・読んでいる間に置き場へ結果が入った・手帳が読めないときは、写しをそのまま使う（子どもが見たスタンプが一度消えて戻る、を起こさない）。送り直しが 401 ならようこそ画面へ戻す。
  - 送り直しと置き換えは `createExclusive` で 1 本ずつ走らせる。`navigator.locks` があれば同じ端末の別のタブとも順番にする（安全なコンテキストにだけある。LAN の HTTP では同じタブの中だけ）。手帳を開くとき（`syncNotebook`）は、順番待ちも送り直しも手帳の読み込みも、`renderHome` が決めた 1 つの締め切り（10 秒）で区切る（`exclusive(fn, { deadline })`。順番が来ないまま過ぎたら `fn` を走らせずに `TimeoutError`、`navigator.locks` の待ちは `signal` でやめる。走り始めた `fn` は断らない）。別のタブが止まった送信で順番を持っていると、手帳が出るまで 19 秒かかった（WP-4b の直しの確認の O6）。順番が来たときに締め切りまで `SYNC_MIN_MS`（1 秒）も無い、または順番が来ないまま過ぎた（`TimeoutError`）ときは、送り直しも読み込みもせずに `busy` を返し、`renderHome` は宿題と記録を読みに行かずに `NOTEBOOK_BUSY_TEXT`（「すこし おいてから、もういちど ひらいてね」）を出す（F5 の直しの回）。以前は残り 1ms で打ち切って「つながりませんでした。インターネットを たしかめてね。」と出ていた。つながらないときの言葉は今までどおり。練習の終わりの送信の順番待ちは区切っていない。
  - **送る結果には、いつも練習した生徒（置き場の持ち主）の `student_id` を載せる**（`sendResult` の `withOwner`。WP-4b の F2）。この練習の結果、置き場の D5 の結果（`student_id` の無いもの）、置き場の従来の形の結果のどれも。置き場の本文には付けず、送るときに付ける。サーバーは、いまのクッキーの生徒と違えば 409 `ACCOUNT_MISMATCH` で断る。画面は 409 を 401 と同じに置き場へ残して送り直しを止め（`shouldKeepUnsent` が「残す」、`sendFailurePlan` の `switched`）、この練習の結果は持ち主の写しに「置いた」として数える。別の人の手帳の `outcome` で結果画面は出さない。そのタブは入れ替わったものとして扱う（`accountChanged`: `/me` を聞き直して、入っている人の手帳を開き、「ほかの 人が はいったので…」と伝える。誰も入っていなければようこそ画面）。同じタブで参加リンクを開いて入れ替わったときは、`app.account` が既に新しい人なので、何もしない。手帳を開くときの `GET /notebook` の答えの `student_id` が持ち主と違えば（別のタブでの参加）、写しを置き換えずに同じく `accountChanged`。**`GET /notebook` が 403 のときも入れ替わりとして扱う**（WP-4b の F3。生徒のセッションにはこの答えは返らないので、403 は同じブラウザで先生が入った印）。宿題と記録の読み込み（`/assignments`・`/training-results`）は入れ替わりに従った後には走らず、読んだものに持ち主でない `student_id` が混じっていたら（読んでいる間に入れ替わった）、描かずに `accountChanged`（先生のデータを生徒の名前で出さない）。`withOwner` は本文に別の `student_id` が入っていても持ち主の ID を勝たせる（置き場は持ち主のもの。C2）。`stillSignedIn` は同じタブの `app.account` しか見られず、別のタブでクッキーが替わったことは分からないので、サーバーに確かめさせる。
  - **先生のタブも入れ替わりに従う**（WP-4b の F4、2026-12-10）。β の先生は、まず自分のブラウザの新しいタブで生徒の参加リンクを開き、生徒にどう見えるかを試す。新しいタブは先生に確かめてから生徒として入るが、元の先生のタブのクッキーも生徒のものになる。以前はそこへ戻ると、生徒のカードに入った生徒の記録が別の生徒の名前の下に出て（サーバーが生徒のセッションの `student_id` の指定を読まずに本人の分を返した）、クラスの一覧は「まだ生徒がいません」になり、見出しは先生のままだった。いまは次のとおり。
    - サーバーは、生徒のセッションの読み出し（`GET /progress`・`GET /training-results`）に別の生徒の `student_id` の指定があれば 409 `ACCOUNT_MISMATCH` で何も返さない（`rejectOtherStudent`）。
    - 画面の `api()` は、失敗が入れ替わりかを `switchedAway` で確かめる。409 `ACCOUNT_MISMATCH` はどのタブでも入れ替わり。先生のタブの 403 `FORBIDDEN` は、本物の 403（扱えない生徒）と見分けるため `/me` を 1 回聞き直し、入っている人が替わっていれば（誰もいなければ）入れ替わり。判定は `ui/session.js` の `switchCheck`。生徒のタブの 403、先生の上限（`STUDENT_LIMIT_REACHED`）、`FORBIDDEN_ORIGIN` は聞き直さない。`keepOn401` を付けた呼び出し（練習の結果の送信と手帳の読み込み）は、置き場に残すかどうかを自分で決めるので、ここでは従わない。
    - 入れ替わりなら、エラーに `switched` を付けて投げ、`followSwitch` で `accountChanged` に従う（待たない。いくつ同時に失敗しても 1 回。答えが来るまでに既に従っていたら従い直さない）。`accountChanged` は最初に `clearAccount` するので、読み出しを待っていた画面（`renderTeacher`・`renderStudentDetail` など）は `stillSignedIn(me)` で止まり、何も描かない。`toastError` は `switched` の失敗と、従っている最中の失敗には言葉を出さない。
    - 入れ替わりの言葉（`accountSwitchedNotice(signedIn, { viewer, now })`）は、このタブで見ていた人に通じるものにする。先生のタブなら「別のタブで生徒として入ったため、この画面もその生徒の手帳に切り替えました。先生のノートに戻るには、ログインし直してください。」など、生徒のタブならひらがな。ようこそ画面へ戻すときも、見ていた人の入口（先生なら先生の方）を開く。
    - **先生 2 人**（WP-4b の F5、2026-12-10）。先生 A のタブを開いたまま別のタブで先生 B が入ると、A のタブの要求はタブの名乗り（A）とクッキー（B）が違うので、読み出しも書き込みも 409 になり、上と同じく入れ替わりに従う（B のノートに移り、「別のタブでほかの先生として入ったため、…」）。B のクラスは何も変わらない。
    - `toastError` は、ようこそ画面へ戻した失敗（`sessionLost`）にも言葉を出さない（ようこそ画面が理由を言う）。
  - 送るのも外すのも、渡された持ち主の置き場だけ（`unsentQueue(ownerId)`）。ほかのアカウントの置き場（きょうだいで同じ端末を使う場合）は送らず、消さない。先生の練習（試し）は送らず、置き場にも入れず、写しも書き換えない。結果画面は同じ規則で数えて見せ、「先生の試しの練習なので、記録は残しません。」と添える（いまの画面に先生が練習する入口は無いが、守りは入れてある）。
  - 送る本文は `buildResultBody` が作る。`client_result_id` は `crypto.randomUUID`（安全なコンテキストだけ）、無ければ `getRandomValues` の 32 桁の 16 進。`local_day` は端末の日付。数はサーバーの上限（`LIMITS`）の内側へ丸める。**端末を特定する情報（User-Agent、端末 ID など）は送らない**（`screen` は窓の幅と高さだけ）。
  - `input_counts`: 受け付けた答え（ロックの後。間違いも数える）を入力手段で分けて数える。画面の鍵盤は `screen`、パソコンのキーは `computer`、マイクは `mic`。どちらの鍵盤も `ui/piano.js` の `press` を通るので、`pressComputerKey` が押している間だけ `app.pressSource = "computer"` にし（`finally` で戻す）、`pressedKey` がそれで分ける（`ui/piano.js` は変えていない）。
  - `mic_stats`: 練習中（`!pr.done`）に `onAttack`・`onPitch` を `heardAttack`・`heardPitch` で数える。`pr.paused` の間（マイクの確かめの欄と、やめるかの確認）の打鍵は数えず、答えにもしない。`attacks` は音量から立った attack（`source === "pitch_change"` を数えない。音が大きすぎた attack は数える）、`resolved` は音名が決まった数、`clipped` は `reject_reason === "clipped"`（**音の変わり目から立てた attack の答えでも数える**。2026-12-09 の決め事: 音が大きすぎるのは入力の大きさの問題で、打鍵かどうかに依らない）、`unresolved` はそれ以外で、`attack_source === "pitch_change"` の決まらなかったものは数えない（AGENTS 2 章）。マイクを一度も使わなかった練習は `mic_stats` を送らない（null）。`mode` は `getCapability()` の mode を `full` / `legacy_pitch_only` / `unknown` に写したもの。
  - `duration_ms` は練習の開始（`startPractice` の `performance.now()`）から終わりまで（6 時間で頭打ち）。
  - 先生のノートは、`GET /api/v1/progress` の `summary`（`current_step_id`・`current_step_stamps`・`stamps_to_clear`・`cleared_steps`）で、生徒のカードと生徒の記録に「いまは ステップ N」「クリアしたステップ x / 9」とスタンプの枠を出す（`stepSummary`）。
  - 練習の「やめる」は、画面の中の欄（`askQuit`、`role="alertdialog"`）で確かめる。確かめている間は `pr.paused` で答えを受け付けない。Escape と「つづける」で閉じ、「×」へフォーカスを戻し、答えを受け付け直す。「やめる」はマイクと AudioContext を止める（`leavePractice` の `stopMic`）。最後の音に答えた後の「×」は何もしない（2 章）。
  - 送れたときの応答に `notebook` と `outcome` が無ければ（D5 を知らない古いサーバーは `{ result }` だけを返す。切り戻しの直後に開いたままのタブが送った場合）、写しを置き換えずに端末で数える（`isNotebookAnswer`）。置き換えると写しが空の手帳になる。
  - 二度押し・終わりかけの「×」・古いサーバーの応答・めくりの最中の「やめる」は `tests/app-guards.test.js` が、`answer`・`advance`・`setCurrent`・`showPage`・`quitPractice`・`askQuit`・`leavePractice` を偽物の時計・譜面・DOM で動かして固定している（小節の中とページの最後、0.13 秒・0.5 秒おき・マイクの 0.27 秒、「やめる」の 22ms 後に次の練習を始めて同じ音を 2 回）。
- `.certs/` は開発用 HTTPS 証明書のローカル生成物なのでコミットしない。
- 曲を追加する場合は、著作権・編曲・楽譜データの利用可否を確認してから入れる。
- マイク利用は HTTPS または localhost の安全なコンテキストが必要。
- 低サンプルレート入力では検出窓と hop の**サンプル数だけ**を縮める。16 kHz で旧 4096 サンプルは 256 ms となり、250 ms の締切前に第 1 窓すら来なかった。二段階の音割れは周波数フィルター後の振幅ではなく、入力のデジタル上限への到達率で判断する。フルスケール未満の強音をフィルターのオーバーシュートで落とさない。検証コマンド・条件別結果・実機との区別は [入力レートの検証](docs/CAPTURE_RATE_VALIDATION.md)。T-609 は未完了のまま。
- 音検知変更時は `npm test` と `npm run report:pitch` を実行する。合成回帰と同梱WAVは退行防止であり、実機マイク評価の代替ではない。
- 音検知の閾値・係数は、再現する失敗録音または決定的fixtureを先に追加してから変更する。期待音を検出器へ渡さず、同じPCMでbefore/afterを比較する。
- 第2段の受理には音高の安定を要求する。`pitchStabilitySpanMs`（80ms）前の窓の推定と `pitchAgreementCents`（35cent）以内で一致していなければ、即時受理も窓一致も成立させない。比べるのは「いまと span 前」であって隣どうしではない。隣の窓は21msしか離れておらず、そこだけ見ると人の声も安定に見える。基準を一つ決めて外れるたびに測り直す作りも駄目で、候補がオクターブ間で揺れるたびに区間が積み上がらず、安定した打鍵まで締切へ落ちる。
- **静かな部屋の false attack の大半は検出器の誤りではない。** 無音3分を2台同時に録ると、R5G の attack 24件のうち **22件が chromebook にも同じずれ（-1570ms）で出た**。偶然の一致は3.3件なので、これらは部屋で実際に鳴った音である。分に直すと約7回/分が「部屋の音」であり、KPI の 0.1回/分は実際の部屋ではこの下限を割れない。片方にしか出ない分だけが端末固有で、R5G は 2件/3分（0.7回/分）、chromebook は 39件/3分（13.0回/分）だった。**問題は端末差であって検出器の感度ではない。** 数字を出すときは必ずこの内訳を添える。
- 端末固有の分は生の帯域で 20-120Hz にエネルギーの53%を置いていた（裏付けのある分は17%、実打鍵は3-4%）。低域の取り分による棄却を入れて chromebook の端末固有分は **39件 → 28件**、生活雑音は 47.35 → 43.86回/分になった。裏付けのある22件のうち失うのは1件、連打の take 被覆は 210/210 → 209/210、mf 293/293 と弱音 338/340 は無傷である。陽性7本 2104件の attack のうち消えるのは15件（0.7%）で、採点対象の打鍵が入れ替わった take は 843 中 5 件だった。
- **閾値を上げる道は全部ふさがっている。** take 区間の被覆で測った実測（静音2本・生活雑音2本・mf 3本・弱音2本・連打2本）: `attackRiseDb` 7.5→9 で連打 100%→81%、→10 で 67%、→12 で 53%。`attackSustainDb` 5→9 で 77%。`attackConfirmMs` 30→60 は連打 95% で済むが、`captured PCM onset→attack effect schedule p95 <= 50ms`（PITCH_EVAL_PLAN 7）の予算を確認だけで使い切るので採れない。立ち上がりの包絡を帯域で狭める案も、chromebook に効く 250Hz 以上へ上げると F4 の16分連打 recall が 44.1kHz で 11/16 に落ちる。基音のすぐ上で切ると連打の2打目以降が消える。PITCH_EVAL_PLAN 12 の「雑音へ反応 → 音量閾値だけを一律に上げる」を禁じているのはこのためである。
- **attack の recall を「attack の件数」で測ってはいけない。** 偽 attack が recall を水増しする。実測では、生の件数で測ると弱音の recall が `attackRiseDb` 14 で 56% に落ちたように見えたが、take 区間の被覆で測ると 91% だった（代わりに連打が 53% に落ちていた）。分母は take 区間にする。`data/lab-recordings` の take は `attack_time_ms` と `start_sample_index` から区間に直せる（`replay_lab_recordings.js` の `takeWindows`）。
- 低域うなりの回帰フィクスチャは `tests/fixtures/pitch/low-freq-attacks-chromebook.wav` と `low-freq-attacks.js`、生成は `node scripts/build_low_freq_fixture.js`。2台同時録音の一致だけで corroborated / device_only を決めており、**検出器の設定を一切参照しない**。設定で分けると「いま落とせているもの」しか残らず、緩めた瞬間に気付けない材料になる。現行で device_only は 10/10 → 6/10、corroborated は 10/10 のまま。
- **実機の部屋の false attack は合否に使わない（2026-09-23 決定）。** 合否に使うのは合成negativeコーパス（無音・定常雑音・短い衝撃音）の 0.1回/分だけで、実際の部屋では件数と `corroborated` / `device_only` の内訳を記録するに留める。`attack` は「いま音が鳴った」しか言わない段なので、部屋の物音に反応するのは仕様どおりであり、ここを無音室基準で締めても弱音と連打を落とすだけになる。実機で保証するのは「意図しない音が**答えにならない**こと」＝ false accepted 側である。内訳は `node scripts/measure_false_attacks.js <wav> <wav>` で出す。出典は `docs/PITCH_EVAL_PLAN.md` 5章・7章と `docs/PITCH_DETECTION_COMPLETION_PLAN.md` 3.2節。
- 誤受理の KPI は**環境で成否が分かれる**。静かな部屋の無音録音3分×2台では受理音域の答えが **0.00回/分**で合格、生活雑音6.2分×2台では **0.97〜1.62回/分**で19〜32倍の超過。false attack は静音でも8〜20回/分あるが、その大半は部屋で実際に鳴った音なので実機では合否に使わない（上の項）。**生活雑音の false accepted も実機では合否に使わない（2026-09-26 決定）。** 評価に使った生活雑音はかなりうるさくした録音で、そこでの 0.3〜0.6回/分（変更前 1.0〜1.9）を許容とした。合否に使うのは合成negativeコーパスと静かな部屋の無音（どちらも 0 件）で、生活雑音は記録だけ続ける。数字を出すときは必ず環境を添える。
- **検出器が返す音名は端末に依らない。端末で割れるのは「答えるかどうか」である。** 3台同時収録の同じ演奏で、出題を一切使わず「同じ瞬間に何と答えたか」だけを突き合わせると、R5G対p20lite・chromebook対p20liteとも一致率は5セッション中4つで100%、残り1つで96%、**オクターブ違いは全セッションで0件**だった（2026-09-23）。一方で、p20liteが答えた打鍵に他端末が答えた割合は音色で大きく落ちる（R5G/ハープシコードで68/105）。直すべきは感度であって音名の判定ではない。
- **端末別の正答率をそのまま比べてはいけない。出題列が演奏とずれる。** lab は端末ごとに自分の試行カウンタを進めるので、打鍵を取りこぼした端末はそこから先、take n に演奏の n+1 打目が入る。人間が1打鍵ぶん飛ばしても同じことが起きる。octave alternation は隣の問が必ずオクターブ違いなので、**1問ずれるだけで以降が全部オクターブ誤りに見える**。実測では chromebook の1セッションが 100 take 中 92 件のオクターブ誤りを、わずか5つの連として出していた。**散発的な単発誤りは本物、長い連は帳簿のずれ**である。`replay_lab_recordings.js` の `detectSequencePhase` が前後3問までのずれを近傍多数決で見つけ、4件以上続く区間を `measured:sequence_out_of_phase` として分母から外す。直して数え直さないのは、どの打鍵がどの問だったかを録音だけからは決められないからである。
- **端末差の中身は「聞こえない」ではなく「締切までに決められない」だった。** 3台同時収録で p20lite が答えた打鍵を他端末で追うと、取りこぼし（立ち上がりごと拾えない）はほぼ 0 で、差の実体は **attack は出たが第2段が `pitchDecisionDeadlineMs`（250ms）までに確定できず timeout** である。実測（2026-09-23）: R5G/ハープシコード 105打鍵中 答え 68・timeout 35・取りこぼし 2、R5G/電子ピアノ1 111中 89・14・8、chromebook/ハープシコード 105中 94・11・0、grand_piano_2 は両端末とも 93〜99%。**直す場所は第2段の受理条件であって、マイク感度でも attack の閾値でもない。** 基音の弱い音色（ハープシコード）と SNR の低い端末で、`pitchStabilitySpanMs`（80ms）の一致が締切内に揃わない。これは生活雑音の誤受理を減らすために入れた条件の代償であり、両者は同じつまみの裏表である。 **その後の解析で、R5G の timeout の主因は受理条件ではなく絶対の音量下限 `rmsAbsoluteMin` だったと分かった**（音名は clarity 0.9 以上で取れているのに、減衰で rms がゲートを割る）。0.0015→0.0008 と格子上の揃い判定で、同じ 09-23 の R5G は exact 84.6%→96.1%。
- **この timeout が位相ずれの原因でもある。** lab は答えが出たときだけ次の問へ進むので、timeout した打鍵では出題が進まない。弾き手は master 端末を見て先へ進むため、timeout した端末はそこから 1 問ぶん後ろへずれる。交互列では 1 問のずれがオクターブ誤りに見えるので、**第2段の timeout が端末別オクターブ誤りとして観測されていた**。
- **複数端末で1つの演奏を録るときは、出題列を持つのは1台だけである。** 弾き手が見ているのは master 端末の画面であり、他の端末は同じ演奏を録っているだけの「もう1本のマイク」にすぎない。それぞれの端末が自分の試行カウンタを進める現状の作りでは、取りこぼした端末の出題列がそこから先ずっと演奏とずれる。溜まったずれが `PHASE_SEARCH`（3問）を超えた録音は区間補正でも救えないので、`replay_lab_recordings.js` は `measured:sequence_unscorable` として録音まるごと分母から外す（消化した take が出題数より4問以上少ない録音）。**次に手を入れるならここである。** master の take 時刻を基準に他端末の検出を時刻で結べば、捨てている録音を正しく採点できる。端末どうしの時刻合わせは `scripts/measure_false_attacks.js` の `bestOffset` と同じやり方でよい。
- **「期待音が鳴ったか」の判定は、期待音自身が立ち上がっていないことを必ず併せて要求する。** 検出音との差だけで外すと、検出器が選んだ周波数を基準に検出器を無罪にする循環になり、端末の特性が傾いているほど誤りが自動的に無罪になる。実測（2026-09-23、3台同時収録）では除外が p20lite 19 / R5G 172 / chromebook 196 と割れ、除外された take の30%は期待音が15dB以上立ち上がっていた。同じ演奏なので人の押しミスは3台で同数のはずであり、この割れ方自体が判定の欠陥の証拠だった。
- この条件は自宅の生活雑音6.2分×2台の実測から入れた。受理音域の答えが **5.92回/分 → 0.97回/分**（KPIは0.05回/分なのでまだ19倍超過）。同じ変更でオクターブ往復295打鍵の正答は34.58%→34.24%とほぼ無傷、オクターブ誤りは94→89、無検出は0→32になった。**減るのは誤答であって正答ではない**。当てずっぽうより「判らない」を返す方が読譜の練習では正しい。
- 安定の確認は `pitchStabilityBypassRatio`（20）で省ける。打鍵の rms が雑音床のこの倍率を超えていたら、落とすべき雑音がいないので確認を待たずに受理する。実測（1m ピアニッシモ 6.3分×2台）では、確認を課すと検出が487件→288件へ落ち、この省略を入れて326件まで戻った。雑音の誤受理は0.97→1.30回/分に増えるが、6.3分あたりで良い検出が+38件に対し誤受理が+2件なので取る。
- `pitchStabilitySpanMs` は16分連打の間隔（125ms）より短くすること。140msにすると連打が原理的に解決できず `tests/noise.test.js` の連打KPIが落ちる。
- 雑音の誤受理フィクスチャは `tests/fixtures/pitch/noise-false-accepts-*.wav` と `noise-false-accepts.js`。受理条件を外すと必ず答えが出る24箇所を集めてあり、生成は `node scripts/build_noise_fixture.js`。**現行で4/24、条件を外すと17/24が通る**ので境界を突いている。ここが鈍ったら材料を取り直す。
- 実音の回帰フィクスチャは `tests/fixtures/pitch/device-strikes-*.wav` と `device-strikes.js`。3台同時収録で全会一致した打鍵だけを切り出したもので、生成は `node scripts/build_device_strike_fixture.js`。生録音そのものは repo へ入れない。
- ただしこのフィクスチャは配管・音域・時間枠の目視確認であって、**係数の退行は守らない**（実測: 締切と解析下限の破壊は捕まえるが、オクターブ証拠の無効化・周期プローブの縮小・ハイパスの変更は素通りする）。係数を触るときは、境界に近い実音を別途足してから変更する。
- **検出が外れたとき、まず「期待音が実際に鳴ったか」を測る。** 弾かれた音はその基音が打鍵で立ち上がり、弾かれていない音は立ち上がらない。`replay_lab_recordings.js` は打鍵前後の基音レベルを期待音と検出音の両方で測り、検出音の方が `EXPECTED_SOUNDED_MARGIN_DB`（15dB）以上よく立ち上がっていたら `expected_not_sounded` として分母から外す。検出が無い take では、その区間で期待音が立ち上がったかどうかだけを見る。オクターブ往復295打鍵の実測では、正解101件でこの判定が出たのは0件、オクターブ誤りとされた89件のうち72件で出た。**検出器のオクターブ誤りは89件ではなく17件だった。**
- この判定だけは裁定を待たずに自動で除外する。音が鳴ったかどうかは意見ではなく測定だからである。ただし人間が `detector_error` と裁定したらそちらを優先する。基音の弱い音色では立ち上がりが小さく出うる。
- 数字が悪いとき、係数を触る前にこの判定を通すこと。2026-08 にはオクターブ下の系統ずれを検出器の欠陥と読み違えて係数を動かしかけ、合成コーパスのオルガンを壊した。実際には楽器が1オクターブ下で鳴っていた。
- 複数端末で同時収録すると、多数決が正解ラベルになる。出題列のずれにも打鍵ミスにも依存しないので、実音の材料を作るときはこの方法を使う。突き合わせは `node scripts/cross_device_consensus.js`、端末ごとの波形比較は `node scripts/compare_device_recordings.js`。
- **実録音の評価の正本は `node scripts/lab_corpus.js`（`npm run report:lab`）である（2026-09-26 決定）。** 2026-08-16 の R5G は端末の不調（47Hz 系のうなり・タッチ切れ）が分かっているので `EXCLUDED_RECORDINGS` で評価から外してある。これを除いた 1985 打鍵で、リリース時点の exact は 95.6%（p20lite 95.2 / chromebook 95.5 / R5G 96.4）、timeout 18、オクターブ誤り 23（大半は弾き手の取り違え）。
- **実録音の全量評価は `node scripts/lab_corpus.js` で行う。** `build` で正解の窓を一度だけ作って `reports/lab-corpus/manifest.json` に固定し、`eval [--options f.json] [--compare results.json] [--dump]` で候補の設定を 54 本 176 分へ 12 並列で流す（1 回 80 秒前後）。正解の作り方は次のとおりで、どれも候補の設定に引きずられない。
  - 同時収録の組では弾き手が見ていた master（p20lite）の take だけを「この時間に弾かれたのはこの問」の正本にし、他端末は attack 時刻の差の度数分布の山と一次式（時計の伸び縮み）で master の時刻へ写す。
  - master の窓も `start_sample_index` を信じず、take 時刻と replay の attack を同じ方法で合わせ直す。実録音には原点が 1000 秒ずれた・途中で打ち切られた録音があり、窓が WAV の外に置かれて 1100 件が missed になっていた。
  - 移調（楽器側の設定で全体が一定の半音数ずれる。-12 だけでなくベース音色で -3 もあった）、弾き手の位相ずれ（`detectSequencePhase`）、弾き間違いを manifest に記録して採点から外す。出題どおりに弾かれていない収録（ラベル一致 60% 未満。09-21 の生活雑音 4 本）は精度の集計から外す。
  - **弾き間違いは検出器を使わずに音声だけから決める。** 16384 点 FFT（2.9Hz 刻み）で、期待音と ±1・±2 半音・±1 オクターブの 2〜4 次倍音が打鍵でどれだけ立ち上がったかを比べる。基音を 4096 点で比べる `replay_lab_recordings.js` の `expectedSoundedEvidence` は半音違いが同じビンに落ちて「両方立ち上がった」としか言えない（誤答 105 件中 68 件が判定不能）。高分解能で測り直すと、p20lite の誤答 49 件のうち 38 件は弾き手が隣の鍵を弾いていた。**lab の数字が悪いとき、まず弾き間違いを疑うこと。** 09-23 の半音下の誤答は全てペアの切り替わりの 1 打目（21, 41, 61, 81 問目）だった。
  - 2026-09-24 時点で、同じ 2522 打鍵に対し 変更前 exact 80.0% → 現行 88.9%。09-23 の静かな部屋・3 台同時では p20lite 97.0→98.1%、chromebook 93.6→95.7%、R5G 85.2→96.6%（残る誤りの大半は弾き手のオクターブ・半音の取り違え）。08-16 の全 9 音色（0.5m・居間）では p20lite 77.7→86.0%、R5G 48.6→70.1%（R5G の 08-16 分は後に解消した端末の雑音を含む）。生活雑音の誤受理は 12.3 分で 16 件→5 件（1.30→0.41回/分）。attack→pitch の p95 は 213ms のまま。調律 -30cent の模擬で 85.2%。
- **初打の採点は「打鍵基準」で行う（2026-11）。`node scripts/lab_corpus.js eval` の「初打 exact」列は初打の成績として読んではならない。** その列は「窓の最初の attack」の結末だが、窓は live の最初の attack から始まるので、最初の attack は打鍵とは限らない。実測では、最初の attack が timeout して後の attack で当たった 145 件のうち、最初の attack が期待音の打鍵だったのは 9 件だけで、残りは離鍵の音・鍵盤の打撃音・物音だった（期待音の倍音に乗るエネルギーの割合が中央値 5%、正しく当たった打鍵は 99%）。物音に答えないのは検出器の正しい動作なので、それを初打の失敗に数えると物音の多い収録ほど検出器が悪く見える。従来の数え方で 88.0% だった「初打」は、打鍵基準では 98.4% である。列は過去の数字と比べるために残してある。
- 打鍵基準は、**期待音が実際に鳴り始めた時刻を音声だけから測り**（`findToneOnset`。検出器の設定を一切参照しない）、その近く（-200ms〜+120ms）に立った attack の結末で数える。期待音の倍音の櫛が全体の半分を超えて 12dB 以上立ち上がった最初の時刻を取り、直後を 8192 点で測り直して、鳴ったのが期待音そのものであることを確かめる。半音隣（櫛を ±1 ビンに細くし、隣の櫛より 3dB 以上多く集めること。±2 ビンだと半音下の基音が櫛の端に丸ごと入り、基音だけ強い電子ピアノで弾き間違いを通す）、1 オクターブ上（期待音の奇数次倍音が無い）、1 オクターブ下（期待音の半分の奇数倍が立つ）、前から鳴っていた音の揺れ戻し（トレモロ）は「期待音が鳴ったと確かめられない」として外す。**立ち上がりの大きさだけで外してはならない。** 鍵盤の打撃音が先に立つ収録では、直前の区間が打撃音で埋まっていて櫛のパワーがほとんど変わらない。測定は manifest の `strikes` に固定してあり、`node scripts/lab_corpus.js strikes`（`npm run report:lab:strikes`）で付け直す。`build` も最後に同じ測定を付ける。
- **確かめられた打鍵への誤答は 0 件である。** 従来の採点で「オクターブ誤り 23 件・他の誤り 26 件」と出ていた 49 窓を打鍵の測定と突き合わせると、32 件は別の音（半音隣・1 オクターブ違い）が鳴ったと測れ、15 件は期待音の鳴り始めが窓の中に見つからず、2 件は先に別のオクターブを弾いてから弾き直した窓だった。確かめられた打鍵に誤答した例は 1 件も無い。つまり弾き手の取り違えで、検出器は鳴った音を正しく答えていた。**実録音で残っている検出器の失敗は誤答ではなく、答えが出ないこと（timeout と attack の取り逃し）である。** 数字が悪いとき、係数を触る前にこの表を見ること。
- 打鍵基準の成績（2026-11、同じ PCM・同じ engine で経路だけ切り替えた paired 比較。確かめられた初打 1910 件）: exact 98.38% → **99.27%**、timeout 22 → 8、missed 8 → 5、答えたうちの正答 100% のまま（合意と変わり目の入口を入れた時点で 98.95%・timeout 11・missed 8、発音位置の実測を入れて 99.27%）。雑音だけの録音の誤受理は 4 本とも変わらない（0.324 / 0.649 / 0 / 0 回/分）。合成の回帰レポート（`npm run report:pitch`）は engine の hash 以外 1 文字も変わらない。新しい 2 つの経路を切った設定は `{"pitchConsensusWindows":0,"pitchChangeAttackWindowMs":0}`（手元では `reports/lab-corpus/opts/before_2026-11.json`。このフォルダは Git の外）で、これを `--options` に渡すと変更前の数字（98.38%・timeout 22）がそのまま再現する。
- 出題列を正解に使えない収録（09-21 の生活雑音 4 本）も、打鍵基準なら確かめられた打鍵だけは採点できる。母集団が違うので別の表に出る（確かめられた 93 打鍵で 86.0% → 87.1%。入口を受理音域の内側の答えに限る前は 88.2〜89.2% だった。音域外の幻で入口が開いて拾えていた 1〜2 打鍵を失い、代わりに生活雑音の誤受理を 5→4 件へ戻した）。雑音の中では確かめ自体が通りにくいので、数は少ない。
- **端末を楽器の上に置いた収録では、鍵盤の打撃音が音より 10〜25dB 大きく、音の周期性が見え始めるのは 80〜170ms 後になる**（主に 2026-08-16 の p20lite。音の鳴り始めが attack より 40ms 以上遅い打鍵は 174 件）。attack は打撃音の頭で立つので、答えは 192〜256ms かかるか締切へ落ちる。これは窓の長さでは救えない。机上で試した結果: 短い窓（1024〜2048 点）へ切り替える・長短 2 つの窓のどちらかで同定できれば良いとする・打撃音を検知したときだけ短い窓を使う、のどれも timeout をほとんど減らさず、オクターブ誤りと雑音の誤受理を増やした。短い窓は打撃音が抜けるのは早いが、その時点の読みは 5〜7% が誤りである。**打撃音の最中は音が物理的に埋もれているので、端末を楽器に直接載せない（譜面台に置くなら布を敷く）ことを利用者へ案内する方が効く。** 同じく机上で、雑音床に対する大きさで確認時間を短くする案（早い受理）も試したが、遅延を 20ms 縮めるのと引き換えに生活雑音の誤受理が 6→10 件へ増えるだけだった。遅延と誤受理は同じつまみの裏表で、オクターブ誤りはこの取引に入っていない。
- **続けて弾いたときの成績は `node scripts/lab_melody.js`（`npm run report:melody`）で測る。** lab の実録音は 1 音ずつ 1.5 秒以上あけた打鍵しか無いので、曲を弾くときに起きること（前の音が鳴り終わらないうちに次が来る）は実録音をいくら流しても測れない。このベンチは manifest の確かめられた初打を素材に、同じ録音の中の打鍵どうしを間隔と重なり方を変えて足し合わせる（isolated / detached＝次の 30ms 前に切る / legato＝次が出てから 100ms 残す / pedal＝自然に減衰させたまま重ねる）。素材の選び方は検出器を参照しない（直前が静かで、切り出しの途中に弾き直しが無い打鍵）。`--baseline` に設定ファイルを渡すと同じ旋律で 2 つの設定を比べる。**半合成であり、実際に続けて弾いた録音の代わりにはならない**（弦や響板の相互作用、離鍵の機械音、端末の自動音量調整は入らない）。同じ音の連続は既定では入れない。`--repeat 0.4` で直前と同じ音を続ける割合を、`--gap 60` で音を切ってから次の音までの隙間を指定でき、同じ音だった音符だけの成績が別の表に出る。
- 旋律ベンチの成績（2026-11、16 録音 × 40 音 = 640 音符。当初 → 合意と変わり目の入口 → 発音位置の実測、の exact）: isolated 99.4 → 99.8 → 99.8、detached/500 83.9 → 97.8 → 99.2、detached/300 71.9 → 94.5 → 97.0、detached/200 64.1 → 83.3 → 91.7、legato/500 57.2 → 86.1 → 95.0、legato/300 34.4 → 80.5 → 94.7、legato/200 21.3 → 39.8 → 65.2、pedal/500 47.5 → 59.1 → 66.3、pedal/300 20.2 → 34.4 → 37.7、pedal/200 9.1 → 15.8 → 17.3。答えたうちの正答は detached・legato の 500/300 で 99.8〜100%（誤答 0〜1 件）。どの音符にも属さない答えは pedal/500 の 1 件だけ（オルガンで 2 音を鳴らし続けた和音で、鳴っている音の 1 オクターブ下を答えた。ペダルの無い楽器では起きない重なり方）。発音→答えは detached で p50 135ms・p95 190ms、legato/300 で p50 177ms・p95 255ms。当初の失敗のほとんどは attack が立たないこと（legato/300 で 640 中 420）で、いま残るのは半音隣とオクターブ上で attack が立たない 30 件と timeout 4 件である。**間隔 200ms とペダルはまだ弱い。** 間隔 200ms では、状態機械が音を確定する前に次の音が来る。ペダルで 3〜4 音が同時に鳴っている音は単音の検出器の守備範囲の外で、そこで答えを増やすと誤答が増える。
- **同じ音の弾き直しは、離鍵から次の打鍵までの隙間で決まる**（`--repeat 0.4`、直前と同じ音だった 260〜295 音符）。隙間 100ms で間隔 500/300ms とも 100%、60ms で 99.2% / 98.6%、30ms で 93.1% / 85.4%。失敗は全部 attack が立たないことで、誤答は無い。同じ音には変わり目からの attack が効かず、音量の立ち上がりだけが頼りなので、隙間が短いと第1段の基準が下がり切らない。同じ鍵は離さないと打ち直せないので、実際の隙間は 30ms より長いのが普通である。ペダルを踏んだままの弾き直し（弦が鳴ったまま打つ）は間隔 500ms で 57%、300ms で 24% しか拾えない。
- 旋律ベンチを最初に作ったときの失敗を繰り返さないこと。(1) 雑音の床を「最初の素材の直前」から取ったら、前に弾いて伸ばしていた音が入り、全条件で成績が半分になった。床は録音の中で一番静かな 1 秒から取る。(2) 同じ端末・同じ音色の録音が 2 本あるのに 1 つの組にまとめたら、素材の半分が別の録音の時刻を指して無音を切り出していた。組は録音単位で作る。**ベンチの数字が悪すぎるときは、検出器より先にベンチを疑う。**
- 合意の回帰フィクスチャは `tests/fixtures/pitch/consensus-strikes.wav` と `consensus-strikes.js`、生成は `node scripts/build_consensus_fixture.js <合意を切った eval の results.json>`。合意を切ると締切までに答えが出ない実録音の初打 22 件を**全部**載せてある（合意で拾えるのはうち 9 件。拾えるものだけを集めると、合意が効かなくなっても気付けない）。それに、幻（A2）が 1 位に居続ける打鍵 1 件と、鳴り続けている前の音が 1 位に居続ける箇所 1 件。抜粋だけを流しても再現する箇所だけを載せた。テストは雑音床を静かな部屋で落ち着いた値（0.0006）から始める。前置きに音が鳴り続けている抜粋では床が下がる機会が無く、既定の初期値のままだと実際のセッションで通っていたゲートを通らない。
- `tests/pitch-change-attack.test.js` は、伸びる音色でつないだ合成の旋律（音量が上がらないレガート）で、変わり目からの attack が音を拾うこと、入口を閉じると最初の 1 音しか答えにならないこと、押さえているだけの音・物音・状態機械の追いつきからは何も出ないこと、前から鳴っていた音（D4 の上の D5）を新しい音として答えないこと、attack を発音の位置（±40ms）へ置くこと、重なった 2 音に共通の低い音（C4 と G4 の C3）で確定しないこと、音域外の答えでは入口が開かないこと、chunk 境界に依らないことを固定する。`tests/lab-corpus.test.js` は打鍵の測定を、打撃音・半音隣・オクターブ違い・トレモロを作った合成 PCM で固定する。
- レガートの回帰フィクスチャは `tests/fixtures/pitch/legato-melody.wav` と `legato-melody.js`、生成は `node scripts/build_legato_fixture.js`。旋律ベンチと同じ作り方の旋律（実録音の確かめられた初打をレガート・間隔 300ms で並べ直したもの）を、端末と音色の違う録音 2 本から 14 音ずつ載せてある。`tests/legato-melody.test.js` が、28 音のうち 26 音以上に正しく答えること（実測 27。残る 1 音は E4→D#4 の半音隣）、誤答とどの音符にも属さない答えが 0 件であること、入口を閉じると 12 音以下しか答えられないこと（実測 8）、変わり目からの attack が発音から ±80ms 以内に置かれること（実測 -36〜+52ms）、答えの時刻が実際に答えを出した時点であることを固定する。
- 第2段の診断は `createProcessor` の `onPitchWindow`（窓ごとの候補・identity・格子からのずれ・`rose`＝立ち上がりの判定・`tracked_midi`）と `onToneOnset`（鳴り始めを探したときの部分音のレベルと増え方）で取れる。どちらも判定を変えない。
- 実機で録った WAV + JSONL は `data/lab-recordings/` へ置き、`npm run report:replay` で流し直す。手順と読み方は `data/lab-recordings/README.md`。生音はGitへ入れず、裁定台帳 `adjudications.json` だけ追跡する。
- リプレイの突き合わせ原点は JSONL の `recording.start_sample_index` で、イベントの `timestamp_ms` と同じストリーム原点である。録音経路（worker の record / detector の recording / `setRecording`）を触るときはこの原点を壊さない。壊すと過去の録音が全部突き合わせ不能になる。
- 人間の押しミス候補を自動で無罪にしない。裁定するまでは誤りとして数え、裁定は `session_id:take_id` で台帳へ残す。オクターブ誤りは押しミス候補にしない。
- 回帰用の音声 export は 32bit IEEE-float WAV（`core.encodeWav`）。16bitへ落とすと収録時に一度だけ効く不可逆な劣化が入るので戻さない。`decodeWav` は 16bit の外部コーパスと float32 の lab 録音を両方読む。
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
