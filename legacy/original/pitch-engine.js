/*
 * OnkanPitchEngine — 単音の読譜練習向けピッチ検出エンジン。
 *
 * 判定は次の独立した証拠を組み合わせる。
 *  - MPM (McLeod Pitch Method) の NSDF key maximum による周期性
 *  - FFT の局所雑音床を引いた基音・素数次倍音・奇偶倍音の構造
 *  - 1 位と 2 位、同音名の別オクターブ候補とのスコア差
 *  - ミリ秒基準の onset / change / noteoff ヒステリシス
 *
 * 曖昧なフレームは音名を推測して返さず、状態機械の中で保留する。
 * 判定用 FFT は NSDF と同じ長さ、平滑化なしで使い、表示用 FFT だけを平滑化する。
 */
(function (global) {
  "use strict";

  var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

  var DEFAULTS = {
    pitchFftSize: 4096,
    specFftSize: 4096,
    vizFftSize: 8192,
    highpassHz: 90,
    lowpassHz: 3000,
    // 受理音域より上下へ探索する。範囲外音を別オクターブへ折り返さず棄却するため。
    minFrequencyHz: 105,
    maxFrequencyHz: 1500,
    minMidi: 60,
    maxMidi: 76,
    octaveShift: 0,

    // 音名の同定条件。感度つまみでは緩めない。
    nsdfPeakRatio: 0.80,
    nsdfCandidateFloorRatio: 0.52,
    nsdfCandidateLimit: 10,
    clarityStart: 0.72,
    claritySustain: 0.56,
    clarityNoise: 0.48,
    pitchScoreStart: 0.48,
    pitchScoreSustain: 0.42,
    candidateMarginStart: 0.040,
    candidateMarginSustain: 0.012,
    octaveMarginStart: 0.060,
    octaveMarginSustain: 0.025,
    spectralStartMin: 0.045,
    spectralSustainMin: 0.020,

    // 入力レベルと環境音。感度つまみは主にここを調整する。
    rmsAbsoluteMin: 0.0008,
    noiseFactorStart: 2.45,
    noiseFactorSustain: 1.45,
    noiseFloorInitial: 0.0015,
    noiseFloorMin: 0.00035,
    noiseWindowMs: 8000,
    noisePercentile: 0.25,
    noiseRiseTimeMs: 1800,
    noiseFallTimeMs: 260,
    calibrationMs: 750,
    analysisIntervalMs: 18,

    // --- T-607: 環境音を学習してよい範囲 ---
    // 離鍵してから環境音の学習を再開するまでの保留。減衰しきっていない演奏音を
    // 環境音として覚えると、次の弱い打鍵ほど自分で上げた閾値に埋もれる。
    noiseFloorHoldMs: 400,
    // 直近の環境レベルが noise floor のこの倍率を超え続けたら「環境が変わった」とみなす。
    noiseSurgeRatio: 5.0,
    // その状態がこのミリ秒続いたときに再調整要求を出す。閾値は跳ね上げない。
    noiseSurgeConfirmMs: 900,
    // 再調整要求を再び出せる状態へ戻す倍率。要求を出し続けないためのヒステリシス。
    noiseSurgeReleaseRatio: 3.0,
    // 直近環境レベルの追従時定数。noise floor 本体より速く、単発の打鍵より遅い。
    noiseSurgeTrackMs: 250,

    // requestAnimationFrame の回数ではなく実時間で判定する。
    onsetConfirmMs: 32,
    pendingGraceMs: 42,
    changeConfirmMs: 48,
    octaveChangeConfirmMs: 96,
    offConfirmMs: 135,
    retriggerRatio: 2.35,
    retriggerReleaseRatio: 0.62,
    retriggerMinMs: 110,
    attackRatio: 1.65,
    clippingRatioWarn: 0.012,

    // --- T-604: DOM 非依存 processor の固定 hop ---
    // 出力位置を chunk 境界ではなく絶対 sample index だけで決めるための刻み。
    processorHopSamples: 512,

    // --- T-605: 第1段 attack 検出 ---
    // 音声 render thread でも回せる短窓だけを使う。4096点 MPM はここに入れない。
    attackHopSamples: 128,
    attackWindowSamples: 512,
    // 立ち上がりから外す低域と、その取り分の上限。
    //
    // 静かな部屋の無音3分を2台同時に録ると、R5G の attack 24件のうち21件は
    // chromebook にも一定オフセットで出た (偶然の一致は3.3件)。つまり静音録音の
    // attack の大半は端末の雑音ではなく部屋で実際に鳴った音である。片方にしか
    // 出ない分だけが端末固有で、chromebook の40件は生の帯域で 20-120Hz に
    // エネルギーの53%を置いていた。裏付けのある分は17%、実打鍵は3-4%である。
    //
    // そこで「低域の取り分」そのものを条件にする。閾値を超える dB 差ではなく比なので、
    // 基準の高さに依らず、連打にも減衰にも中立である。実打鍵の分布からは10dB以上
    // 離れており、上げ幅を稼ぐために実打鍵を削る取引になっていない。
    attackLowFreqHz: 120,
    attackLowFreqRejectDb: 0,
    // 直近の静穏区間に対して何 dB 跳ねたら立ち上がりとみなすか。
    attackRiseDb: 7.5,
    // attack 直後の二重検出を抑える不応期。16分音符 (>=110ms) を潰さない値にする。
    attackRefractoryMs: 45,
    // attack 判定に使う短窓 log-RMS の追従時定数。
    attackBaselineRiseMs: 220,
    attackBaselineFallMs: 60,

    // --- T-607: 立ち上がりの速さと持続の確認 ---
    // 立ち上がりは「基準より高い」だけでなく「短時間で跳ねた」ことも要求する。
    // 空調が入るような数百msかけた環境変化はこちらで落ちる。
    attackFluxDb: 6.0,
    attackFluxLookbackMs: 23,
    // 立ち上がり候補を attack として確定するまでの確認時間。
    // 報告する sample index は候補を立てた時点のままなので attack 誤差 KPI は変わらない。
    attackConfirmMs: 30,
    // 確認時点で、候補を立てたときの基準よりこの dB 以上残っていること。
    // 数ミリ秒で崩れる打音・機械音はここで落ちる。
    attackSustainDb: 5.0,

    // --- T-605: 第2段 pitch 確定 ---
    // attack から terminal pitch までの締切。過ぎたら timeout で必ず1件確定させる。
    pitchDecisionDeadlineMs: 250,
    // attack sample index を起点に、この刻みで pitch 窓をずらして再評価する。
    pitchWindowHopSamples: 1024,
    // 同じ raw MIDI がこの窓数そろえば受理する。単一フレームだけで決めないため。
    pitchAgreementWindows: 2,
    // 打鍵が雑音床のこの倍率を超えていたら、安定の確認を省いて受理してよい。
    //
    // 安定の確認は、生活雑音の中から偽の答えを落とすために要る。しかし静かな部屋や
    // 十分な音量の打鍵では落とすべき雑音が無く、確認を課すと弱音や遠い打鍵を
    // 取りこぼすだけになる。実測（1m ピアニッシモ）では確認を入れると検出が
    // 487 件から 288 件へ落ちた。落とす相手がいない場面で代償だけ払わない。
    // 0 にすると常に確認する。
    pitchStabilityBypassRatio: 20,
    // 安定を確かめる最小の区間。最初の窓からこの時間ぶん、同じ高さに留まることを要求する。
    //
    // 隣り合う窓は 21ms しか離れていないので、そこだけを見ても人の声は十分安定に見える。
    // 実測では、観測範囲を 240ms へ広げたときに初めて分離した（30cent 以内に収まる割合が
    // 生活雑音 7% に対し 1m mf の実打鍵 84%）。締切 250ms の内側に収まる長さにする。
    pitchStabilitySpanMs: 80,
    // 基準の窓からの推定周波数がこのセント数以内でなければ「一致」と数えない。
    //
    // 同じ raw MIDI で揃うことだけを条件にすると、半音の幅 (±50 cent) の中で
    // 滑っている音を「安定している」と読んでしまう。自宅の生活雑音 6.2 分 × 2 台の
    // 実測では、受理された 66 件のうち打鍵後 90〜420ms の揺れが 30 cent 以内に
    // 収まったのは 2% だけで、1m mf の実打鍵は 76% が収まり中央値は 3 cent だった。
    // 人の声やテレビは滑り、打鍵された弦は滑らない。
    pitchAgreementCents: 35,
    // 1窓目でも明らかに差が付いている場合だけ即時受理する。
    // 通常の identity gate より厳しいので、受理範囲は広がらず確定時刻だけ早くなる。
    pitchFastAcceptMargin: 0.12,
    pitchFastAcceptOctaveMargin: 0.18,
    // 半音の格子からのずれの許容。0 で無効。
    pitchTuningToleranceCents: 25,
    // 楽器の基準ピッチのずれ（cent）。格子はこの分だけずらして見る。
    pitchTuningReferenceCents: 0,
    // 基準ピッチのずれを演奏から推定して格子へ足す。調律の狂ったアコースティックピアノで
    // 格子の外に居続けて一つも答えられなくなるのを防ぐ。
    pitchTuningAuto: true,
    // 締切の時点で答えが立ち上がりかけている打鍵に限り、締切をこの分だけ一度だけ延ばす。0 で無効。
    pitchDeadlineExtensionMs: 50,
    // 揃いの良い打鍵は span を待たずに受理する。0 で無効。
    pitchSteadyWindows: 3,
    pitchSteadyCents: 5,
    pitchSteadyTuningCents: 12,
    pitchSteadyClarity: 0.8,
    // 1 位の候補が同じ高さに居続けた打鍵は、窓ごとの候補差が閾値を割っていても受理する。0 で無効。
    //
    // 弱い打鍵や減衰の速い音色では、推定周波数は ±2cent で格子の真上に居続けるのに、
    // 整数分の 1 の幻候補（f/3, f/4, f/5。スペクトル上の支持は雑音だけ）との差が
    // 0.03〜0.15 を行き来して identity が窓ごとに点いたり消えたりする。連続を要求する
    // 既存の規則はそのたびに数え直すので、音名が 8 窓ずっと同じでも締切へ落ちていた
    // （実録音の確かめられた初打 1910 件で timeout 22 件のうち 12 件）。
    //
    // 判定に使うのは「何度も勝ったか」ではなく「同じ高さに居続けたか」である。
    // 連続 pitchConsensusWindows 窓（窓の終端で 85ms、信号では 171ms）にわたって、
    // 1 位の候補が同じ raw MIDI・互いに pitchConsensusCents 以内・格子から
    // pitchConsensusTuningCents 以内・clarity が持続条件以上・rms が持続ゲート以上、
    // かつ直近に別の音で identity を満たした窓が無いこと。雑音の 1 位候補は窓ごとに
    // 入れ替わり、声は滑るので、この条件を満たさない（雑音だけの実録音 12.3 分で増分 0 件）。
    pitchConsensusWindows: 5,
    pitchConsensusCents: 6,
    pitchConsensusTuningCents: 10,
    // 2 位の候補が 1 位の整数倍（この cent 幅以内）にいる窓は票にしない。0 で無効。
    // 1 位が整数分の 1 の幻で、真の音が上にいる疑いが残るため。
    pitchConsensusHarmonicCents: 40,
    // 「この発音で鳴り始めた音」とみなすのに要る、基音と奇数次倍音のパワーの立ち上がり (dB)。
    // 合意による受理と、音の変わり目からの attack が使う。0 で無効。
    // 実測では、新しい打鍵は 8〜42dB、鳴り続けている前の音は -4〜+6dB だった。
    pitchNewEnergyMinRiseDb: 6,

    // --- 音の変わり目からの attack ---
    // 第1段は音量の立ち上がりしか見ない。前の音が鳴り終わらないうちに次を弾くと
    // （レガート、ペダル、伸びる音色）、新しい音は鳴っているのに音量はほとんど上がらず、
    // attack が立たない。attack が無ければ第2段も走らないので、その音は無かったことになる。
    // 実録音の打鍵を並べ直した旋律（scripts/lab_melody.js）では、単独なら読める打鍵が、
    // レガート・間隔 500ms で 35%、300ms で 62% 取り逃されていた。
    //
    // 連続観測の状態機械は、音量に頼らず「いま鳴っている音名」を追っている。そこで
    // 状態機械が新しい音名を確定したのに、その発音に対応する attack が無いとき、
    // 状態機械の確定を attack として扱い、第2段へ回す。音名を決めるのは第2段のままである。
    //
    // 入口を広げるのは演奏の最中だけにする。直近 pitchChangeAttackWindowMs の間に
    // 第2段が受理した音があるときだけ有効で、物音しか無い部屋では従来どおり何も増えない。
    // 0 で無効。
    pitchChangeAttackWindowMs: 2500,
    // 音量の attack からこの時間内の確定は、その attack と同じ発音とみなして何もしない。
    pitchChangeAttackGuardMs: 250,
    // 状態機械が確定した音が「いつ鳴り始めたか」を、この時間だけ過去の窓へ遡って探す。
    //
    // 状態機械の確定は発音から 100〜300ms 遅れ、遅れ方は音の組み合わせで大きく変わる
    // （同じ音名のオクターブ違いへの変更は長く確認するので特に遅い）。確定時刻から固定の
    // 時間だけ遡って発音位置とみなすと、遅れた確定では「発音の直前」のつもりの窓に
    // 新しい音が入り込み、新しい音が「前から鳴っていた」ことになって受理されない
    // （旋律ベンチのレガート・間隔 300ms で、timeout 115 件のうち 71 件がこれだった。
    // 音名は 5〜6 窓ずっと正しく取れていた）。
    // そこで確定した音の基音と 3 次倍音のレベルを過去の窓で測り、パワーが最も増えた
    // 場所を鳴り始めとする（locateToneOnset）。
    // 遡っても鳴り始めが見つからない音は、前から鳴っていた音なので attack を立てない。
    pitchChangeAttackLookbackMs: 320,
    // 変わり目からの attack を第2段が判定してよい時間（attack を立てた時点から）。
    // 状態機械が確定した時点で、判定に要る窓は既に手元にある。長く待つと、
    // 次に弾かれた音がこの attack の答えとして出てしまう。
    pitchChangeAttackDecisionMs: 110,

    // --- T-608: timbre profile が動かしてよい唯一の候補採点パラメータ ---
    // 倍音を探す幅の倍率。1 は従来と完全に同じで、profile を当てない限り変わらない。
    // 許容範囲は docs/PITCH_CALIBRATION_SPEC.md 8 章の 0.85〜1.25。
    // 倍音の位置・音名・受理音域はここでも動かさない。
    harmonicToleranceScale: 1.0,

    // 診断用の候補内訳を frame へ載せる。lab 用であり、判定結果は変えない。
    diagnostics: false
  };

  // 候補として試す周期の倍率。NSDF は真の周期の整数倍でも高い clarity を返すので、
  // 2 倍だけを見ていると 3 倍・4 倍に落ちた場合に正解が候補へ入らない。
  var PERIOD_PROBE_RATIOS = [2, 3, 4];

  var PARTIALS = [1, 2, 3, 4, 5, 6, 7];
  var PARTIAL_WEIGHTS = [1.0, 0.82, 0.68, 0.48, 0.40, 0.30, 0.24];
  var SPECTRUM_MIN_HZ = 80;
  var SPECTRUM_MAX_HZ = 3200;
  var HARMONIC_MAX_HZ = 3000;
  var BYTE_MIN_DB = -100;
  var BYTE_MAX_DB = -30;
  // Digital rails, including the highest positive signed 16-bit PCM sample.
  // A merely loud but undistorted input need not touch either rail.
  var INPUT_RAIL = 1 - 1 / 32768;
  function atInputRail(x) { return isFinite(x) && Math.abs(x) >= INPUT_RAIL; }
  // partialMagnitude は雑音床を引いた power の平方根なので、値 m は最強倍音より
  // 20*log10(m) dB を意味する。0.10 は -20 dB であり、ここまで残っていれば
  // 雑音ではなく実在の部分音として扱う。
  var ODD_PARTIAL_PRESENT_MAG = 0.10;
  // 1 オクターブ上/下の誤りを否定する証拠の重み。score の正の項の合計
  // (0.18 + 0.72 + 0.10) と等しくしてあるので、決定的なオクターブ証拠は
  // その候補の倍音的な支持をちょうど打ち消せる。上下で同じ値を使う。
  var OCTAVE_EVIDENCE_WEIGHT = 1.00;
  // c/2 と 1.5c の位置へ漏れる分の許容量。同梱実録音 17 音での実測は最大 0.0013、
  // 本物の 1 オクターブ上候補は最小 0.19 だった。その間に置く。
  var SUBHARMONIC_LEAK_MAG = 0.02;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function clamp01(value) {
    return clamp(value, 0, 1);
  }

  // The reference configuration was measured at 44.1/48 kHz. At 16 kHz a
  // 4096-sample window alone lasts 256 ms: an attack times out before even
  // one pitch window exists. Scale *sample counts*, not confidence or time
  // limits. The nearest power-of-two keeps the FFT legal and preserves the
  // relative window/hop alignment and the original stream sample indices.
  var REFERENCE_CAPTURE_HZ = 48000;
  var LOWEST_WEB_AUDIO_HZ = 8000;
  var RATE_SIZED_OPTIONS = [
    "pitchFftSize", "specFftSize", "processorHopSamples",
    "attackHopSamples", "attackWindowSamples", "pitchWindowHopSamples"
  ];

  function copyOptions(options, sampleRate) {
    var result = {};
    var key;
    for (key in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) result[key] = DEFAULTS[key];
    }
    if (sampleRate >= LOWEST_WEB_AUDIO_HZ && sampleRate < REFERENCE_CAPTURE_HZ) {
      var scale = Math.pow(2, Math.round(Math.log2(sampleRate / REFERENCE_CAPTURE_HZ)));
      for (var i = 0; i < RATE_SIZED_OPTIONS.length; i += 1) {
        key = RATE_SIZED_OPTIONS[i];
        result[key] = DEFAULTS[key] * scale;
      }
    }
    // Explicit geometry is in native samples (for replay and diagnostic tools).
    options = options || {};
    for (key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key) &&
          Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
        result[key] = options[key];
      }
    }
    return result;
  }

  function midiToName(midi) {
    var name = NOTE_NAMES[((midi % 12) + 12) % 12];
    return name + (Math.floor(midi / 12) - 1);
  }

  function frequencyToMidi(freq) {
    return 69 + 12 * (Math.log(freq / 440) / Math.LN2);
  }

  function centsBetween(a, b) {
    if (!(a > 0) || !(b > 0)) return Infinity;
    return 1200 * (Math.log(a / b) / Math.LN2);
  }

  function computeFrameStats(buf) {
    var sum = 0;
    var peak = 0;
    var clipped = 0;
    for (var i = 0; i < buf.length; i += 1) {
      var value = isFinite(buf[i]) ? buf[i] : 0;
      var abs = Math.abs(value);
      sum += value * value;
      if (abs > peak) peak = abs;
      if (abs >= 0.985) clipped += 1;
    }
    return {
      rms: Math.sqrt(sum / Math.max(1, buf.length)),
      peak: peak,
      clippingRatio: clipped / Math.max(1, buf.length)
    };
  }

  function quantile(values, ratio) {
    if (!values.length) return 0;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var index = clamp(Math.floor((sorted.length - 1) * ratio), 0, sorted.length - 1);
    return sorted[index];
  }

  function parabolicPeak(nsdf, lag, sampleRate) {
    var y1 = nsdf[lag - 1];
    var y2 = nsdf[lag];
    var y3 = nsdf[lag + 1];
    var denom = y1 - 2 * y2 + y3;
    var shift = denom !== 0 ? 0.5 * (y1 - y3) / denom : 0;
    shift = clamp(shift, -0.5, 0.5);
    var tau = lag + shift;
    var peakValue = y2 - 0.25 * (y1 - y3) * shift;
    return {
      frequency: sampleRate / tau,
      clarity: clamp01(peakValue),
      lag: tau,
      direct: true,
      source: "nsdf"
    };
  }

  function collectKeyMaxima(nsdf, minLag, maxLag, sampleRate) {
    var maxima = [];
    var lag = minLag;
    while (lag <= maxLag) {
      while (lag <= maxLag && nsdf[lag] <= 0) lag += 1;
      if (lag > maxLag) break;

      var peakLag = lag;
      var peakValue = nsdf[lag];
      while (lag <= maxLag && nsdf[lag] > 0) {
        if (nsdf[lag] > peakValue) {
          peakValue = nsdf[lag];
          peakLag = lag;
        }
        lag += 1;
      }

      if (peakLag > minLag && peakLag < maxLag) {
        maxima.push(parabolicPeak(nsdf, peakLag, sampleRate));
      }
    }
    return maxima;
  }

  /**
   * MPM の NSDF と key maximum を計算する。
   * 小さな局所ピークを全て候補にするのではなく、正の lobe ごとの最大だけを使う。
   */
  function detectPitchNsdf(buf, sampleRate, minFreq, maxFreq, options, scratch) {
    var opts = options || DEFAULTS;
    var n = buf.length;
    var minLag = Math.max(2, Math.floor(sampleRate / maxFreq));
    var maxLag = Math.min(n - 2, Math.ceil(sampleRate / minFreq));
    if (maxLag <= minLag + 2 || n < 16) return null;

    scratch = scratch || {};
    if (!scratch.centered || scratch.centered.length !== n) {
      scratch.centered = new Float32Array(n);
      scratch.energy = new Float64Array(n + 1);
    }
    if (!scratch.nsdf || scratch.nsdf.length < maxLag + 2) {
      scratch.nsdf = new Float32Array(maxLag + 2);
    }

    var centered = scratch.centered;
    var energy = scratch.energy;
    var nsdf = scratch.nsdf;
    var mean = 0;
    var i;
    for (i = 0; i < n; i += 1) mean += isFinite(buf[i]) ? buf[i] : 0;
    mean /= n;
    energy[0] = 0;
    for (i = 0; i < n; i += 1) {
      centered[i] = (isFinite(buf[i]) ? buf[i] : 0) - mean;
      energy[i + 1] = energy[i] + centered[i] * centered[i];
    }

    for (var tau = minLag; tau <= maxLag; tau += 1) {
      var acf = 0;
      var length = n - tau;
      for (i = 0; i < length; i += 1) acf += centered[i] * centered[i + tau];
      var m = energy[length] + (energy[n] - energy[tau]);
      nsdf[tau] = m > 1e-15 ? (2 * acf) / m : 0;
    }

    var keyMaxima = collectKeyMaxima(nsdf, minLag, maxLag, sampleRate);
    if (!keyMaxima.length) return null;

    var globalMax = 0;
    for (i = 0; i < keyMaxima.length; i += 1) {
      if (keyMaxima[i].clarity > globalMax) globalMax = keyMaxima[i].clarity;
    }
    if (!(globalMax > 0)) return null;

    var primaryThreshold = globalMax * (typeof opts.nsdfPeakRatio === "number"
      ? opts.nsdfPeakRatio : DEFAULTS.nsdfPeakRatio);
    var candidateThreshold = globalMax * (typeof opts.nsdfCandidateFloorRatio === "number"
      ? opts.nsdfCandidateFloorRatio : DEFAULTS.nsdfCandidateFloorRatio);
    var primary = null;
    var candidates = [];
    var limit = Math.max(1, opts.nsdfCandidateLimit || DEFAULTS.nsdfCandidateLimit);

    for (i = 0; i < keyMaxima.length; i += 1) {
      var peak = keyMaxima[i];
      if (!primary && peak.clarity >= primaryThreshold) primary = peak;
      if (peak.clarity >= candidateThreshold &&
          peak.frequency >= minFreq && peak.frequency <= maxFreq &&
          candidates.length < limit) {
        candidates.push(peak);
      }
    }
    if (!primary) {
      primary = keyMaxima.slice().sort(function (a, b) { return b.clarity - a.clarity; })[0];
    }
    if (primary.frequency < minFreq || primary.frequency > maxFreq) return null;
    if (!candidates.length) candidates.push(primary);

    return {
      frequency: primary.frequency,
      clarity: primary.clarity,
      candidates: candidates,
      globalClarity: clamp01(globalMax),
      nsdf: nsdf,
      sampleRate: sampleRate,
      minLag: minLag,
      maxLag: maxLag
    };
  }

  function spectrumValueToDb(value, format) {
    if (format === "db") return isFinite(value) ? value : -160;
    return BYTE_MIN_DB + clamp(Number(value) || 0, 0, 255) * (BYTE_MAX_DB - BYTE_MIN_DB) / 255;
  }

  function makeSpectrumProfile(specData, specBinHz, format) {
    if (!specData || !specData.length || !(specBinHz > 0)) return { available: false };
    var start = Math.max(1, Math.floor(SPECTRUM_MIN_HZ / specBinHz));
    var end = Math.min(specData.length - 1, Math.ceil(SPECTRUM_MAX_HZ / specBinHz));
    if (end <= start) return { available: false };

    if (!format) {
      format = specData instanceof Float32Array ? "db" : "byte";
    }
    var dbValues = new Float32Array(specData.length);
    var band = [];
    var peakDb = -160;
    for (var i = 0; i < specData.length; i += 1) {
      var db = spectrumValueToDb(specData[i], format);
      dbValues[i] = db;
      if (i >= start && i <= end) {
        band.push(db);
        if (db > peakDb) peakDb = db;
      }
    }
    if (!(peakDb > -159)) return { available: false };
    var noiseDb = quantile(band, 0.30);
    if (peakDb - noiseDb < 2) return { available: false };
    var noisePower = Math.pow(10, (noiseDb - peakDb) / 10);
    return {
      available: true,
      dataDb: dbValues,
      binHz: specBinHz,
      peakDb: peakDb,
      noiseDb: noiseDb,
      noisePower: noisePower,
      powerSpan: Math.max(1e-9, 1 - noisePower)
    };
  }

  /**
   * toleranceScale は T-608 の timbre profile が持つ harmonic_tolerance_scale。
   * 既定 1 では従来と完全に同じ値になるので、profile を当てない限り挙動は変わらない。
   * 非調和性の大きい音色ほど倍音が理論位置からずれるので、探索幅だけを広げる。
   * 位置そのものは動かさない。動かすと周波数→MIDI 変換を変えたのと同じになる。
   */
  function partialMagnitude(profile, frequency, harmonicNumber, toleranceScale) {
    if (!profile.available || !(frequency > 0)) return 0;
    var scale = toleranceScale > 0 ? toleranceScale : 1;
    var center = frequency / profile.binHz;
    var centsTolerance = (24 + Math.min(18, (harmonicNumber || 1) * 3)) * scale;
    var hzTolerance = frequency * (Math.pow(2, centsTolerance / 1200) - 1);
    var radius = clamp(Math.ceil(hzTolerance / profile.binHz), 1, 3);
    var centerBin = Math.round(center);
    var bestDb = -160;
    for (var offset = -radius; offset <= radius; offset += 1) {
      var index = centerBin + offset;
      if (index > 0 && index < profile.dataDb.length && profile.dataDb[index] > bestDb) {
        bestDb = profile.dataDb[index];
      }
    }
    var power = Math.pow(10, (bestDb - profile.peakDb) / 10);
    var normalizedPower = clamp01((power - profile.noisePower) / profile.powerSpan);
    // 振幅圧縮。弱い基音を残しつつ、dB byte 値を直接加算しない。
    return Math.sqrt(normalizedPower);
  }

  function weightedAverage(values, weights) {
    var sum = 0;
    var weightSum = 0;
    for (var i = 0; i < values.length; i += 1) {
      if (weights[i] <= 0) continue;
      sum += values[i] * weights[i];
      weightSum += weights[i];
    }
    return weightSum > 0 ? sum / weightSum : 0;
  }

  function spectralEvidence(profile, frequency, toleranceScale) {
    var partialValues = [];
    var partialWeights = [];
    var oddValues = [];
    var oddWeights = [];
    var evenValues = [];
    var evenWeights = [];

    for (var i = 0; i < PARTIALS.length; i += 1) {
      var harmonic = PARTIALS[i];
      var partialFrequency = frequency * harmonic;
      if (partialFrequency > HARMONIC_MAX_HZ) break;
      var magnitude = partialMagnitude(profile, partialFrequency, harmonic, toleranceScale);
      var weight = PARTIAL_WEIGHTS[i];
      partialValues.push(magnitude);
      partialWeights.push(weight);
      if (harmonic % 2 === 0) {
        evenValues.push(magnitude);
        evenWeights.push(weight);
      } else {
        oddValues.push(magnitude);
        oddWeights.push(weight);
      }
    }

    var fundamental = partialValues.length ? partialValues[0] : 0;
    var harmonicSupport = weightedAverage(partialValues, partialWeights);
    var oddSupport = weightedAverage(oddValues, oddWeights);
    var evenSupport = weightedAverage(evenValues, evenWeights);
    var oddPeak = oddValues.length ? Math.max.apply(Math, oddValues) : 0;
    var evenPeak = evenValues.length ? Math.max.apply(Math, evenValues) : 0;

    // 真の周波数が 2f のとき、f 候補には偶数次だけが並ぶ。この構造を強く減点する。
    // 平均だけでは高次の未観測倍音に薄められるため、奇数次の最大ピークも見る。
    //
    // ただし「偶数次より弱い」と「奇数次が存在しない」は別の事実である。
    // 1 オクターブ下の幻候補は、奇数次の位置に雑音床しか持たないので oddPeak が 0 になる。
    // 一方でエレピや 4' 主体のオルガンは、偶数次が優勢でも奇数次を必ず残す実在の音色である。
    // 差だけで減点すると後者を周期倍化と誤認し、真の基音を 1 オクターブ上へ譲る。
    // そこで減点は「奇数次が雑音床に埋もれている度合い」でゲートする。
    var oddAbsence = clamp01(1 - oddPeak / ODD_PARTIAL_PRESENT_MAG);
    var evenOnlyPenalty = Math.max(0, evenPeak - oddPeak - 0.12) * oddAbsence;

    // 真の周波数が f/2 のとき、f 候補の下側に 1,3,5 次成分が残る。
    var subharmonicSupport = 0;
    if (frequency / 2 >= SPECTRUM_MIN_HZ) {
      var subValues = [
        partialMagnitude(profile, frequency / 2, 1, toleranceScale),
        partialMagnitude(profile, frequency * 1.5, 3, toleranceScale),
        partialMagnitude(profile, frequency * 2.5, 5, toleranceScale)
      ];
      subharmonicSupport = 0.46 * subValues[0] + 0.34 * subValues[1] + 0.20 * subValues[2];
    }

    var score = 0.18 * fundamental + 0.72 * harmonicSupport + 0.10 * oddPeak;
    // オクターブの証拠は上下どちらの側から見ても同じ事実なので、同じ重みで効かせる。
    // 重みを片側だけ小さくすると、検出器に「高いオクターブを選びやすい」偏りが残る。
    score -= OCTAVE_EVIDENCE_WEIGHT * evenOnlyPenalty;
    score -= OCTAVE_EVIDENCE_WEIGHT * Math.max(0, subharmonicSupport - SUBHARMONIC_LEAK_MAG);

    return {
      // 負の証拠も候補間の差として残す。0 に丸めると、倍周期候補と同点になる。
      score: clamp(score, -1, 1),
      confidence: clamp01(harmonicSupport + 0.12 * oddPeak - 0.55 * evenOnlyPenalty),
      fundamental: fundamental,
      harmonic: harmonicSupport,
      oddSupport: oddSupport,
      evenSupport: evenSupport,
      subharmonicSupport: subharmonicSupport,
      evenOnlyPenalty: evenOnlyPenalty
    };
  }

  function nsdfSupportAtFrequency(nsdfPitch, frequency) {
    if (!nsdfPitch.nsdf || !(nsdfPitch.sampleRate > 0)) return 0;
    var lag = nsdfPitch.sampleRate / frequency;
    if (lag < nsdfPitch.minLag || lag > nsdfPitch.maxLag) return 0;
    var center = Math.round(lag);
    var best = 0;
    for (var offset = -2; offset <= 2; offset += 1) {
      var index = center + offset;
      if (index >= nsdfPitch.minLag && index <= nsdfPitch.maxLag) {
        best = Math.max(best, nsdfPitch.nsdf[index] || 0);
      }
    }
    return clamp01(best);
  }

  function addCandidate(list, frequency, clarity, direct, source) {
    if (!(frequency > 0) || !isFinite(frequency)) return;
    for (var i = 0; i < list.length; i += 1) {
      if (Math.abs(centsBetween(frequency, list[i].frequency)) < 18) {
        if (clarity > list[i].clarity) {
          list[i].frequency = frequency;
          list[i].clarity = clamp01(clarity);
        }
        list[i].direct = list[i].direct || !!direct;
        if (list[i].sources.indexOf(source) === -1) list[i].sources.push(source);
        return;
      }
    }
    list.push({
      frequency: frequency,
      clarity: clamp01(clarity),
      direct: !!direct,
      sources: [source]
    });
  }

  function buildCandidatePool(nsdfPitch, opts) {
    var pool = [];
    var sourceCandidates = nsdfPitch.candidates && nsdfPitch.candidates.length
      ? nsdfPitch.candidates : [nsdfPitch];
    var limit = Math.min(sourceCandidates.length, Math.max(1, opts.nsdfCandidateLimit));
    for (var i = 0; i < limit; i += 1) {
      addCandidate(pool, sourceCandidates[i].frequency, sourceCandidates[i].clarity, true, "nsdf");
    }

    // FFT だけに上下オクターブの周期性を捏造させない。NSDF 配列上の実測値を使う。
    //
    // 倍率は 2 だけでは足りない。NSDF は真の周期の整数倍でも高い clarity を返すので、
    // 3 倍・4 倍の周期に落ちることがある。自宅収録 21 本の実測では、大きく外した
    // 120 件の大半が正確に f/3 (E4→A2, G4→C3, A4→D3) と f/4 であり、そのとき
    // 正解音は候補にすら入っていなかった。候補に無いものは、あとでどれだけ
    // うまく採点しても選べない。
    var snapshot = pool.slice();
    for (i = 0; i < snapshot.length; i += 1) {
      for (var r = 0; r < PERIOD_PROBE_RATIOS.length; r += 1) {
        var ratio = PERIOD_PROBE_RATIOS[r];
        var down = snapshot[i].frequency / ratio;
        var up = snapshot[i].frequency * ratio;
        if (down >= opts.minFrequencyHz) {
          addCandidate(pool, down, nsdfSupportAtFrequency(nsdfPitch, down), false, "period-probe");
        }
        if (up <= opts.maxFrequencyHz) {
          addCandidate(pool, up, nsdfSupportAtFrequency(nsdfPitch, up), false, "period-probe");
        }
      }
    }
    return pool;
  }

  function samePitchClassAcrossOctave(a, b) {
    if (!(a > 0) || !(b > 0)) return false;
    var cents = Math.abs(centsBetween(a, b));
    var octaves = Math.round(cents / 1200);
    return octaves >= 1 && Math.abs(cents - octaves * 1200) < 45;
  }

  function refinePitchWithSpectrum(nsdfPitch, specData, specBinHz, options, spectrumFormat, baselineProfile) {
    if (!nsdfPitch) return null;
    var opts = copyOptions(options);
    var profile = makeSpectrumProfile(specData, specBinHz, spectrumFormat);
    var pool = buildCandidatePool(nsdfPitch, opts);
    if (!pool.length) return null;

    var evaluated = [];
    for (var i = 0; i < pool.length; i += 1) {
      var candidate = pool[i];
      if (candidate.frequency < opts.minFrequencyHz || candidate.frequency > opts.maxFrequencyHz) continue;
      var spectrum = profile.available ? spectralEvidence(profile, candidate.frequency, opts.harmonicToleranceScale) : {
        score: 1,
        confidence: 1,
        fundamental: 1,
        harmonic: 1,
        oddSupport: 1,
        evenSupport: 1,
        subharmonicSupport: 0,
        evenOnlyPenalty: 0
      };
      var relativeClarity = nsdfPitch.globalClarity > 0
        ? clamp01(candidate.clarity / nsdfPitch.globalClarity) : candidate.clarity;
      var score = profile.available
        ? 0.52 * candidate.clarity + 0.10 * relativeClarity + 0.38 * spectrum.score
        : 0.82 * candidate.clarity + 0.18 * relativeClarity;
      if (Math.abs(centsBetween(candidate.frequency, nsdfPitch.frequency)) < 24) score += 0.008;
      evaluated.push({
        candidate: candidate,
        score: score,
        spectrum: spectrum
      });
    }
    if (!evaluated.length) return null;

    evaluated.sort(function (a, b) { return b.score - a.score; });

    var best = evaluated[0];
    var runnerUp = evaluated.length > 1 ? evaluated[1] : null;
    var margin = runnerUp ? best.score - runnerUp.score : 1;
    var octaveCompetitor = null;
    for (i = 1; i < evaluated.length; i += 1) {
      if (samePitchClassAcrossOctave(best.candidate.frequency, evaluated[i].candidate.frequency)) {
        octaveCompetitor = evaluated[i];
        break;
      }
    }
    var octaveMargin = octaveCompetitor ? best.score - octaveCompetitor.score : 1;
    var ambiguous = best.score < opts.pitchScoreStart ||
      margin < opts.candidateMarginStart ||
      octaveMargin < opts.octaveMarginStart;

    // 診断は判定後にだけ組み立てる。ここで結果を変えない。
    var candidateDetails = null;
    if (opts.diagnostics) {
      candidateDetails = [];
      for (i = 0; i < evaluated.length; i += 1) {
        var entry = evaluated[i];
        candidateDetails.push({
          frequency: entry.candidate.frequency,
          rawNote: midiToName(Math.round(frequencyToMidi(entry.candidate.frequency))),
          clarity: entry.candidate.clarity,
          direct: !!entry.candidate.direct,
          sources: entry.candidate.sources ? entry.candidate.sources.slice() : [],
          score: entry.score,
          spectrumScore: entry.spectrum.score,
          spectralConfidence: entry.spectrum.confidence,
          fundamental: entry.spectrum.fundamental,
          harmonic: entry.spectrum.harmonic,
          oddSupport: entry.spectrum.oddSupport,
          evenSupport: entry.spectrum.evenSupport,
          subharmonicSupport: entry.spectrum.subharmonicSupport,
          evenOnlyPenalty: entry.spectrum.evenOnlyPenalty,
          isOctaveCompetitor: octaveCompetitor === entry
        });
      }
    }

    return {
      candidateDetails: candidateDetails,
      frequency: best.candidate.frequency,
      clarity: best.candidate.clarity,
      confidence: clamp01(best.score),
      score: best.score,
      margin: margin,
      octaveMargin: octaveMargin,
      ambiguous: ambiguous,
      candidates: nsdfPitch.candidates || [],
      hasSpectrum: profile.available,
      spectralConfidence: best.spectrum.confidence,
      fundamental: best.spectrum.fundamental,
      harmonic: best.spectrum.harmonic,
      oddSupport: best.spectrum.oddSupport,
      evenSupport: best.spectrum.evenSupport,
      subharmonicSupport: best.spectrum.subharmonicSupport,
      runnerUpFrequency: runnerUp ? runnerUp.candidate.frequency : 0,
      runnerUpScore: runnerUp ? runnerUp.score : 0
    };
  }

  function analyzePitchFrameForTest(buf, sampleRate, specData, specBinHz, options, spectrumFormat) {
    var opts = copyOptions(options);
    var pitch = detectPitchNsdf(buf, sampleRate, opts.minFrequencyHz, opts.maxFrequencyHz, opts);
    if (!pitch) return null;
    return refinePitchWithSpectrum(pitch, specData, specBinHz, opts, spectrumFormat);
  }

  // ==========================================================================
  // T-604: AudioContext を使わずに同じ前処理を再現するための純粋 DSP
  // ==========================================================================

  /**
   * BiquadFilterNode と同じ係数の直接形 I 実装。
   * Web Audio 1.0 の lowpass / highpass では Q が dB 単位なので、
   * alpha = sin(w0) / (2 * 10^(Q/20)) を使う。ここを線形 Q にすると
   * ライブ経路とリプレイ経路で通過帯域が食い違う。
   */
  function createBiquad(type, frequencyHz, qDb, sampleRate) {
    var w0 = 2 * Math.PI * (frequencyHz / sampleRate);
    var cosw0 = Math.cos(w0);
    var alpha = Math.sin(w0) / (2 * Math.pow(10, qDb / 20));
    var b0;
    var b1;
    var b2;
    if (type === "highpass") {
      b0 = (1 + cosw0) / 2;
      b1 = -(1 + cosw0);
      b2 = (1 + cosw0) / 2;
    } else {
      b0 = (1 - cosw0) / 2;
      b1 = 1 - cosw0;
      b2 = (1 - cosw0) / 2;
    }
    var a0 = 1 + alpha;
    var a1 = -2 * cosw0;
    var a2 = 1 - alpha;

    var nb0 = b0 / a0;
    var nb1 = b1 / a0;
    var nb2 = b2 / a0;
    var na1 = a1 / a0;
    var na2 = a2 / a0;

    var x1 = 0;
    var x2 = 0;
    var y1 = 0;
    var y2 = 0;

    return {
      processSample: function (x) {
        var y = nb0 * x + nb1 * x1 + nb2 * x2 - na1 * y1 - na2 * y2;
        x2 = x1;
        x1 = x;
        y2 = y1;
        y1 = y;
        return y;
      },
      reset: function () {
        x1 = 0;
        x2 = 0;
        y1 = 0;
        y2 = 0;
      }
    };
  }

  /**
   * detector.js / eq.js が AudioContext 上で組む
   * highpass → highpass → lowpass と同じ経路を、サンプル単位で再現する。
   */
  function createFilterChain(opts, sampleRate) {
    var stages = [
      createBiquad("highpass", opts.highpassHz, 0.71, sampleRate),
      createBiquad("highpass", opts.highpassHz, 0.71, sampleRate),
      createBiquad("lowpass", opts.lowpassHz, 0.71, sampleRate)
    ];
    return {
      processSample: function (x) {
        var value = isFinite(x) ? x : 0;
        for (var i = 0; i < stages.length; i += 1) value = stages[i].processSample(value);
        return value;
      },
      reset: function () {
        for (var i = 0; i < stages.length; i += 1) stages[i].reset();
      }
    };
  }

  function blackmanWindow(size) {
    var w = new Float64Array(size);
    for (var i = 0; i < size; i += 1) {
      var t = (2 * Math.PI * i) / size;
      w[i] = 0.42 - 0.5 * Math.cos(t) + 0.08 * Math.cos(2 * t);
    }
    return w;
  }

  /** 反復 Cooley-Tukey。size は 2 の冪であること。 */
  function fftInPlace(re, im, size) {
    var i;
    var j = 0;
    for (i = 1; i < size; i += 1) {
      var bit = size >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        var tr = re[i]; re[i] = re[j]; re[j] = tr;
        var ti = im[i]; im[i] = im[j]; im[j] = ti;
      }
    }
    for (var len = 2; len <= size; len <<= 1) {
      var angle = -2 * Math.PI / len;
      var wr = Math.cos(angle);
      var wi = Math.sin(angle);
      for (i = 0; i < size; i += len) {
        var cr = 1;
        var ci = 0;
        for (var k = 0; k < len / 2; k += 1) {
          var ar = re[i + k];
          var ai = im[i + k];
          var br = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          var bi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ar + br;
          im[i + k] = ai + bi;
          re[i + k + len / 2] = ar - br;
          im[i + k + len / 2] = ai - bi;
          var ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  /**
   * AnalyserNode.getFloatFrequencyData と同じ定義でスペクトルを作る。
   * Blackman 窓 → FFT → fftSize で正規化 → 20*log10。
   * smoothingTimeConstant は 0 相当なので時間平滑化はしない。
   * 判定用スペクトルは NSDF と「同じ PCM 窓」から作るため、
   * ライブの AnalyserNode 二読み取りにあった窓ずれがここでは起きない。
   */
  function createSpectrumAnalyzer(fftSize, sampleRate) {
    var window = blackmanWindow(fftSize);
    var re = new Float64Array(fftSize);
    var im = new Float64Array(fftSize);
    var bins = fftSize / 2;
    var db = new Float32Array(bins);
    return {
      binHz: (sampleRate / 2) / bins,
      format: "db",
      compute: function (buf) {
        var i;
        for (i = 0; i < fftSize; i += 1) {
          re[i] = (isFinite(buf[i]) ? buf[i] : 0) * window[i];
          im[i] = 0;
        }
        fftInPlace(re, im, fftSize);
        for (i = 0; i < bins; i += 1) {
          var magnitude = Math.sqrt(re[i] * re[i] + im[i] * im[i]) / fftSize;
          db[i] = magnitude > 1e-12 ? 20 * (Math.log(magnitude) / Math.LN10) : -240;
        }
        return db;
      }
    };
  }

  // ==========================================================================
  // 状態機械（唯一の実装）
  // ==========================================================================

  /**
   * onset / change / retrigger / noteoff の状態機械と、frame 単位の候補評価。
   * DOM も AudioContext も知らないので、ライブ (AnalyserNode) と
   * 録音リプレイ (createProcessor) が同じ一つの実装を通る。
   *
   * opts は呼び出し側が所有する可変オブジェクト。updateOptions がそれを書き換える。
   * input は { timeBuf, sampleRate, nowMs, spectrum } で、
   * spectrum は必要になったときだけ呼ばれ { data, binHz, format } を返す遅延関数。
   */
  function createTracker(opts, emit) {
    var onEvent = typeof emit === "function" ? emit : function () {};
    var analysisScratch = {};

    var sm = {
      state: "silent",
      note: null,
      frequency: 0,
      clarity: 0,
      confidence: 0,
      candidate: null,
      candidateSinceMs: 0,
      candidateLastSeenMs: 0,
      changeCandidate: null,
      changeSinceMs: 0,
      offSinceMs: 0,
      lastOnsetMs: 0,
      lastProcessMs: 0,
      lastAnalysisMs: 0,
      lastPitch: null,
      resolved: null,
      startGate: 0,
      lastRms: 0,
      peakRms: 0,
      valleyRms: 0,
      retriggerArmed: false,
      noiseFloor: opts.noiseFloorInitial,
      noiseSamples: [],
      calibrationStartMs: 0,
      calibrating: opts.calibrationMs > 0,
      clipping: false,
      // --- T-607 ---
      // この時刻までは環境音の学習を止める。離鍵直後の減衰音を環境音にしないため。
      noiseHoldUntilMs: 0,
      // noise floor より速く追従する直近の環境レベル。急変の検出だけに使う。
      environmentLevel: 0,
      surgeSinceMs: 0,
      surgeReported: false,
      calibrationStarted: false,
      calibrationFailed: false
    };

    /**
     * 校正・再調整の通知。判定そのものは変えない。
     * status は started / ready / failed / needs_recalibration。
     */
    function emitCalibration(status, nowMs, extra) {
      var payload = {
        type: "calibration",
        status: status,
        noiseFloor: sm.noiseFloor,
        startGate: Math.max(opts.rmsAbsoluteMin, sm.noiseFloor * opts.noiseFactorStart),
        environmentLevel: sm.environmentLevel,
        timestamp_ms: nowMs
      };
      if (extra) {
        for (var key in extra) {
          if (Object.prototype.hasOwnProperty.call(extra, key)) payload[key] = extra[key];
        }
      }
      onEvent(payload);
    }

    /**
     * 周波数を三つの音名へ分解する。
     *  - raw:       補正前の音響推定。正式KPIの正本。
     *  - effective: ユーザーが明示したオクターブ補正を raw MIDI へ加えた音。通常練習の回答用。
     *  - display:   画面表示用。
     * 受理音域 (minMidi..maxMidi) は候補を折り返すためではなく、フラグとして返す。
     */
    function resolveNote(freq) {
      if (!(freq > 0) || !isFinite(freq)) return null;
      var rawMidi = Math.round(frequencyToMidi(freq));
      if (rawMidi < 0 || rawMidi > 127) return null;
      var shift = (opts.octaveShift | 0);
      var effectiveMidi = rawMidi + shift * 12;
      var effectiveNote = midiToName(effectiveMidi);
      return {
        rawMidi: rawMidi,
        rawNote: midiToName(rawMidi),
        effectiveMidi: effectiveMidi,
        effectiveNote: effectiveNote,
        displayNote: effectiveNote,
        octaveShift: shift,
        rawInTargetRange: rawMidi >= opts.minMidi && rawMidi <= opts.maxMidi,
        effectiveInTargetRange: effectiveMidi >= opts.minMidi && effectiveMidi <= opts.maxMidi
      };
    }

    function updateNoiseFloor(rms, nowMs, force) {
      var safeRms = Math.max(opts.noiseFloorMin, rms);
      sm.noiseSamples.push({ time: nowMs, logRms: Math.log(safeRms) });
      var cutoff = nowMs - opts.noiseWindowMs;
      while (sm.noiseSamples.length && sm.noiseSamples[0].time < cutoff) sm.noiseSamples.shift();
      if (sm.noiseSamples.length > 480) sm.noiseSamples.splice(0, sm.noiseSamples.length - 480);
      var logs = [];
      for (var i = 0; i < sm.noiseSamples.length; i += 1) logs.push(sm.noiseSamples[i].logRms);
      var target = Math.max(opts.noiseFloorMin, Math.exp(quantile(logs, opts.noisePercentile)));
      if (force || sm.noiseSamples.length < 4) {
        sm.noiseFloor = target;
        return;
      }
      var dt = sm.lastProcessMs > 0 ? clamp(nowMs - sm.lastProcessMs, 1, 100) : 16;
      var timeConstant = target > sm.noiseFloor ? opts.noiseRiseTimeMs : opts.noiseFallTimeMs;
      var alpha = 1 - Math.exp(-dt / Math.max(1, timeConstant));
      sm.noiseFloor += (target - sm.noiseFloor) * alpha;
      sm.noiseFloor = Math.max(opts.noiseFloorMin, sm.noiseFloor);
    }

    /**
     * 環境の急変を見る。noise floor 自体は既存の時定数のままゆっくりしか動かさず、
     * 跳ね上げる代わりに再調整要求を出す。演奏中のフレームは一切入れない。
     */
    function updateEnvironment(rms, nowMs) {
      var dt = sm.lastProcessMs > 0 ? clamp(nowMs - sm.lastProcessMs, 1, 100) : 16;
      var alpha = 1 - Math.exp(-dt / Math.max(1, opts.noiseSurgeTrackMs));
      sm.environmentLevel = sm.environmentLevel > 0
        ? sm.environmentLevel + (rms - sm.environmentLevel) * alpha
        : rms;
      if (sm.environmentLevel >= sm.noiseFloor * opts.noiseSurgeRatio) {
        if (!sm.surgeSinceMs) sm.surgeSinceMs = nowMs;
        if (!sm.surgeReported && nowMs - sm.surgeSinceMs >= opts.noiseSurgeConfirmMs) {
          sm.surgeReported = true;
          emitCalibration("needs_recalibration", nowMs, {
            surgeRatio: sm.noiseFloor > 0 ? sm.environmentLevel / sm.noiseFloor : 0
          });
        }
        return;
      }
      sm.surgeSinceMs = 0;
      // floor が追いついたら再び通知できる状態へ戻す。要求を出し続けない。
      if (sm.environmentLevel < sm.noiseFloor * opts.noiseSurgeReleaseRatio) {
        sm.surgeReported = false;
      }
    }

    function resetPending() {
      sm.state = "silent";
      sm.candidate = null;
      sm.candidateSinceMs = 0;
      sm.candidateLastSeenMs = 0;
    }

    function noteFields(resolved) {
      return {
        rawNote: resolved ? resolved.rawNote : null,
        rawMidi: resolved ? resolved.rawMidi : null,
        effectiveNote: resolved ? resolved.effectiveNote : null,
        effectiveMidi: resolved ? resolved.effectiveMidi : null,
        displayNote: resolved ? resolved.displayNote : null,
        rawInTargetRange: resolved ? resolved.rawInTargetRange : false,
        effectiveInTargetRange: resolved ? resolved.effectiveInTargetRange : false,
        octaveShift: resolved ? resolved.octaveShift : (opts.octaveShift | 0)
      };
    }

    function emitOn(nowMs, retrigger, pitch, rms) {
      var fields = noteFields(sm.resolved);
      onEvent({
        type: retrigger ? "retrigger" : "noteon",
        note: sm.note,
        rawNote: fields.rawNote,
        rawMidi: fields.rawMidi,
        effectiveNote: fields.effectiveNote,
        effectiveMidi: fields.effectiveMidi,
        displayNote: fields.displayNote,
        rawInTargetRange: fields.rawInTargetRange,
        effectiveInTargetRange: fields.effectiveInTargetRange,
        octaveShift: fields.octaveShift,
        frequency: sm.frequency,
        clarity: sm.clarity,
        confidence: sm.confidence,
        spectralConfidence: pitch ? pitch.spectralConfidence : 0,
        margin: pitch ? pitch.margin : 0,
        octaveMargin: pitch ? pitch.octaveMargin : 0,
        rms: rms,
        noiseFloor: sm.noiseFloor,
        startGate: sm.startGate,
        clipping: sm.clipping,
        timestamp_ms: nowMs
      });
    }

    function startNote(resolved, pitch, rms, nowMs, retrigger) {
      sm.state = "held";
      sm.note = resolved.effectiveNote;
      sm.resolved = resolved;
      sm.frequency = pitch.frequency;
      sm.clarity = pitch.clarity;
      sm.confidence = pitch.confidence;
      sm.lastOnsetMs = nowMs;
      sm.offSinceMs = 0;
      sm.changeCandidate = null;
      sm.changeSinceMs = 0;
      sm.peakRms = rms;
      sm.valleyRms = rms;
      sm.retriggerArmed = false;
      emitOn(nowMs, retrigger, pitch, rms);
    }

    function endNote(nowMs) {
      var ended = sm.note;
      var endedFields = noteFields(sm.resolved);
      sm.state = "silent";
      sm.note = null;
      sm.resolved = null;
      sm.frequency = 0;
      sm.clarity = 0;
      sm.confidence = 0;
      sm.candidate = null;
      sm.changeCandidate = null;
      sm.offSinceMs = 0;
      sm.retriggerArmed = false;
      // 離鍵直後はまだ弦が鳴っている。ここから環境音の学習を再開すると
      // 減衰音そのものを環境音として覚え、次の弱い打鍵を自分で埋めてしまう。
      sm.noiseHoldUntilMs = nowMs + opts.noiseFloorHoldMs;
      if (ended) emitOff(ended, endedFields, nowMs);
    }

    function emitOff(endedNote, fields, nowMs) {
      onEvent({
        type: "noteoff",
        note: endedNote,
        rawNote: fields.rawNote,
        rawMidi: fields.rawMidi,
        effectiveNote: fields.effectiveNote,
        effectiveMidi: fields.effectiveMidi,
        displayNote: fields.displayNote,
        rawInTargetRange: fields.rawInTargetRange,
        effectiveInTargetRange: fields.effectiveInTargetRange,
        octaveShift: fields.octaveShift,
        timestamp_ms: nowMs
      });
    }

    function isOctaveNoteChange(a, b) {
      if (!a || !b) return false;
      var aName = a.replace(/-?\d+$/, "");
      var bName = b.replace(/-?\d+$/, "");
      return aName === bName && a !== b;
    }

    function identityPasses(pitch, start) {
      if (!pitch) return false;
      var marginMin = start ? opts.candidateMarginStart : opts.candidateMarginSustain;
      var octaveMarginMin = start ? opts.octaveMarginStart : opts.octaveMarginSustain;
      var spectrumMin = start ? opts.spectralStartMin : opts.spectralSustainMin;
      var strongPeriodicEvidence = pitch.clarity >= 0.90 &&
        pitch.margin >= Math.max(0.08, marginMin) &&
        pitch.octaveMargin >= Math.max(0.08, octaveMarginMin);
      return pitch.clarity >= (start ? opts.clarityStart : opts.claritySustain) &&
        pitch.score >= (start ? opts.pitchScoreStart : opts.pitchScoreSustain) &&
        pitch.margin >= marginMin &&
        pitch.octaveMargin >= octaveMarginMin &&
        (!pitch.hasSpectrum || pitch.spectralConfidence >= spectrumMin || strongPeriodicEvidence);
    }

    /**
     * 診断用の棄却理由。canonical pitch event は createTwoStageProcessor が持つ。
     * ここでは frame 上の観測結果としてだけ返す。判定そのものは変えない。
     */
    function rejectReasonFor(pitch, resolved, rms, startGate) {
      if (sm.clipping) return "clipped";
      if (!pitch || !resolved) return "noise";
      if (rms < startGate && sm.state !== "held") return "noise";
      if (pitch.ambiguous || !identityPasses(pitch, sm.state !== "held")) return "ambiguous";
      if (!resolved.effectiveInTargetRange) return "out_of_range";
      return null;
    }

    function updateRetrigger(resolved, pitch, rms, startGate, nowMs) {
      if (rms > sm.peakRms) sm.peakRms = rms;
      else sm.peakRms = Math.max(rms, sm.peakRms * 0.992);
      if (!sm.retriggerArmed && rms <= sm.peakRms * opts.retriggerReleaseRatio) {
        sm.retriggerArmed = true;
        sm.valleyRms = rms;
      } else if (sm.retriggerArmed) {
        if (rms < sm.valleyRms) sm.valleyRms = rms;
        // クリッピング中は再トリガーも出さない。歪んだ波形を新しい発音として採点しない。
        if (!sm.clipping && resolved.effectiveNote === sm.note && identityPasses(pitch, true) &&
            rms >= startGate && rms >= sm.valleyRms * opts.retriggerRatio &&
            nowMs - sm.lastOnsetMs >= opts.retriggerMinMs) {
          startNote(resolved, pitch, rms, nowMs, true);
        }
      }
    }

    /** 一窓ぶんの候補評価。状態機械を進めないので二段階側からも呼べる。 */
    function evaluateWindow(timeBuf, sampleRate, spectrum, baselineProfile) {
      var pitch = detectPitchNsdf(timeBuf, sampleRate, opts.minFrequencyHz, opts.maxFrequencyHz, opts, analysisScratch);
      if (!pitch) return null;
      var spec = typeof spectrum === "function" ? spectrum() : null;
      return spec
        ? refinePitchWithSpectrum(pitch, spec.data, spec.binHz, opts, spec.format, baselineProfile)
        : refinePitchWithSpectrum(pitch, null, 0, opts, null, baselineProfile);
    }

    function processFrame(input) {
      var timeBuf = input.timeBuf;
      var sampleRate = input.sampleRate;
      var nowMs = typeof input.nowMs === "number" ? input.nowMs : Date.now();
      if (!sm.calibrationStartMs) sm.calibrationStartMs = nowMs;
      var stats = computeFrameStats(timeBuf);
      stats.clippingRatio = typeof input.inputRailRatio === "number" ? input.inputRailRatio : stats.clippingRatio;
      var rms = stats.rms;
      sm.clipping = stats.clippingRatio >= opts.clippingRatioWarn;

      if (sm.calibrating) {
        if (!sm.calibrationStarted) {
          sm.calibrationStarted = true;
          emitCalibration("started", nowMs);
        }
        updateNoiseFloor(rms, nowMs, true);
        if (nowMs - sm.calibrationStartMs >= opts.calibrationMs && sm.noiseSamples.length >= 3) {
          if (sm.clipping) {
            // 入力が飽和したままでは環境音を測れない。黙って採用せず測り直す。
            sm.calibrationStartMs = nowMs;
            sm.noiseSamples = [];
            sm.noiseFloor = opts.noiseFloorInitial;
            if (!sm.calibrationFailed) {
              sm.calibrationFailed = true;
              emitCalibration("failed", nowMs, { reason: "clipped" });
            }
          } else {
            sm.calibrating = false;
            sm.calibrationFailed = false;
            sm.environmentLevel = Math.max(rms, sm.noiseFloor);
            emitCalibration("ready", nowMs);
          }
        }
        sm.lastRms = rms;
        sm.lastProcessMs = nowMs;
        sm.startGate = Math.max(opts.rmsAbsoluteMin, sm.noiseFloor * opts.noiseFactorStart);
        return {
          state: "calibrating",
          note: null,
          candidateNote: null,
          rawNote: null,
          rawMidi: null,
          effectiveNote: null,
          effectiveMidi: null,
          displayNote: null,
          rawInTargetRange: false,
          effectiveInTargetRange: false,
          octaveShift: opts.octaveShift | 0,
          frequency: 0,
          clarity: 0,
          confidence: 0,
          margin: 0,
          octaveMargin: 0,
          ambiguous: false,
          rejectReason: sm.clipping ? "clipped" : "noise",
          rms: rms,
          noiseFloor: sm.noiseFloor,
          startGate: sm.startGate,
          sustainGate: Math.max(opts.rmsAbsoluteMin * 0.65, sm.noiseFloor * opts.noiseFactorSustain),
          calibrating: true,
          clipping: sm.clipping,
          clippingRatio: stats.clippingRatio,
          peak: stats.peak,
          timestamp_ms: nowMs
        };
      }

      var startGate = Math.max(opts.rmsAbsoluteMin, sm.noiseFloor * opts.noiseFactorStart);
      var sustainGate = Math.max(opts.rmsAbsoluteMin * 0.65, sm.noiseFloor * opts.noiseFactorSustain);
      var pitch = null;
      if (rms >= sustainGate) {
        if (!sm.lastAnalysisMs || nowMs - sm.lastAnalysisMs >= opts.analysisIntervalMs) {
          pitch = evaluateWindow(timeBuf, sampleRate, input.spectrum);
          sm.lastPitch = pitch;
          sm.lastAnalysisMs = nowMs;
        } else {
          pitch = sm.lastPitch;
        }
      } else {
        sm.lastPitch = null;
      }

      var resolved = pitch ? resolveNote(pitch.frequency) : null;
      var noteName = resolved ? resolved.effectiveNote : null;
      // クリッピング中は新規 noteon / 音変更 / retrigger を出さない。歪んだ波形は音名の証拠にならない。
      var strongNote = !sm.clipping && noteName !== null &&
        rms >= startGate && identityPasses(pitch, true);
      var sustainNote = noteName !== null && rms >= sustainGate && identityPasses(pitch, false);

      // 環境音として学習してよいのは、確定音も候補音も無く、離鍵からの保留も明けたフレームだけ。
      // pending / held と離鍵直後を除くのは、演奏そのものを環境音として覚えないためである。
      var learningNoise = sm.state === "silent" && !strongNote &&
        (!pitch || pitch.clarity < opts.clarityNoise) &&
        nowMs >= sm.noiseHoldUntilMs;
      if (learningNoise) {
        updateNoiseFloor(rms, nowMs, false);
        startGate = Math.max(opts.rmsAbsoluteMin, sm.noiseFloor * opts.noiseFactorStart);
        sustainGate = Math.max(opts.rmsAbsoluteMin * 0.65, sm.noiseFloor * opts.noiseFactorSustain);
      }

      // 環境の急変判定は noise floor の学習より広い範囲で回す。
      //
      // ユーザーの演奏と呼べるのは受理音域内で保持している音だけで、それ以外は環境である。
      // ここを learningNoise と同じ条件にすると、受理音域外のハム（例: 124Hz を B2 として
      // 掴んだ状態）が held のまま続くあいだ環境の追従が止まり、以後どれだけ環境が変わっても
      // 二度と検出できなくなる。受理音域外の音を状態機械で確定させること自体は仕様なので、
      // 直すのは状態機械ではなくこちら側である。
      var playingInTargetRange =
        (sm.state === "held" && sm.resolved && sm.resolved.effectiveInTargetRange) ||
        (strongNote && resolved && resolved.effectiveInTargetRange);
      if (!playingInTargetRange && !sm.clipping) {
        updateEnvironment(rms, nowMs);
      } else {
        // 演奏中は環境の急変を判定しない。打鍵を環境変化と読み違えないため。
        sm.surgeSinceMs = 0;
      }
      sm.startGate = startGate;

      if (sm.state === "silent") {
        if (strongNote) {
          sm.state = "pending";
          sm.candidate = noteName;
          sm.candidateSinceMs = nowMs;
          sm.candidateLastSeenMs = nowMs;
        }
      } else if (sm.state === "pending") {
        if (strongNote && noteName === sm.candidate) {
          sm.candidateLastSeenMs = nowMs;
          if (nowMs - sm.candidateSinceMs >= opts.onsetConfirmMs) {
            startNote(resolved, pitch, rms, nowMs, false);
          }
        } else if (strongNote) {
          sm.candidate = noteName;
          sm.candidateSinceMs = nowMs;
          sm.candidateLastSeenMs = nowMs;
        } else if (nowMs - sm.candidateLastSeenMs >= opts.pendingGraceMs) {
          resetPending();
        }
      } else if (sm.state === "held") {
        var attack = sm.lastRms > 0 && rms >= sm.lastRms * opts.attackRatio && rms >= startGate;
        if (sustainNote && noteName === sm.note) {
          sm.offSinceMs = 0;
          sm.changeCandidate = null;
          sm.changeSinceMs = 0;
          sm.frequency = Math.exp(0.72 * Math.log(sm.frequency) + 0.28 * Math.log(pitch.frequency));
          sm.clarity = pitch.clarity;
          sm.confidence = pitch.confidence;
          updateRetrigger(resolved, pitch, rms, startGate, nowMs);
        } else if (strongNote && noteName !== sm.note) {
          sm.offSinceMs = 0;
          if (sm.changeCandidate !== noteName) {
            sm.changeCandidate = noteName;
            sm.changeSinceMs = nowMs;
          }
          var changeDelay = isOctaveNoteChange(noteName, sm.note) && !attack
            ? opts.octaveChangeConfirmMs : opts.changeConfirmMs;
          if (nowMs - sm.changeSinceMs >= changeDelay) {
            emitOff(sm.note, noteFields(sm.resolved), nowMs);
            startNote(resolved, pitch, rms, nowMs, false);
          }
        } else {
          sm.changeCandidate = null;
          sm.changeSinceMs = 0;
          if (!sm.offSinceMs) sm.offSinceMs = nowMs;
          if (nowMs - sm.offSinceMs >= opts.offConfirmMs) endNote(nowMs);
        }
      }

      sm.lastRms = rms;
      sm.lastProcessMs = nowMs;
      // 候補中・保持中は、このフレーム以降も学習を止めておく。
      if (sm.state !== "silent") sm.noiseHoldUntilMs = nowMs + opts.noiseFloorHoldMs;

      var held = sm.state === "held";
      var heldFields = noteFields(held ? sm.resolved : null);
      var frame = {
        state: sm.state,
        note: held ? sm.note : null,
        // frame の raw/effective/display は「このフレームの候補」を指す。held 中の確定音は note に入る。
        candidateNote: noteName,
        rawNote: resolved ? resolved.rawNote : null,
        rawMidi: resolved ? resolved.rawMidi : null,
        effectiveNote: resolved ? resolved.effectiveNote : null,
        effectiveMidi: resolved ? resolved.effectiveMidi : null,
        displayNote: resolved ? resolved.displayNote : null,
        rawInTargetRange: resolved ? resolved.rawInTargetRange : false,
        effectiveInTargetRange: resolved ? resolved.effectiveInTargetRange : false,
        heldRawNote: heldFields.rawNote,
        heldRawMidi: heldFields.rawMidi,
        heldEffectiveMidi: heldFields.effectiveMidi,
        heldEffectiveInTargetRange: heldFields.effectiveInTargetRange,
        octaveShift: opts.octaveShift | 0,
        frequency: held ? sm.frequency : (pitch ? pitch.frequency : 0),
        clarity: pitch ? pitch.clarity : 0,
        confidence: pitch ? pitch.confidence : 0,
        score: pitch ? pitch.score : 0,
        margin: pitch ? pitch.margin : 0,
        octaveMargin: pitch ? pitch.octaveMargin : 0,
        ambiguous: pitch ? pitch.ambiguous : false,
        spectralConfidence: pitch ? pitch.spectralConfidence : 0,
        runnerUpFrequency: pitch ? pitch.runnerUpFrequency : 0,
        runnerUpScore: pitch ? pitch.runnerUpScore : 0,
        identityStartPasses: identityPasses(pitch, true),
        identitySustainPasses: identityPasses(pitch, false),
        aboveStartGate: rms >= startGate,
        aboveSustainGate: rms >= sustainGate,
        rejectReason: rejectReasonFor(pitch, resolved, rms, startGate),
        rms: rms,
        noiseFloor: sm.noiseFloor,
        // T-607: このフレームを環境音として学習したか、直近の環境レベルはいくつか。
        // 観測用であり、判定はこの 2 つを読まない。
        noiseLearning: learningNoise,
        environmentLevel: sm.environmentLevel,
        needsRecalibration: sm.surgeReported,
        startGate: startGate,
        sustainGate: sustainGate,
        calibrating: false,
        clipping: sm.clipping,
        clippingRatio: stats.clippingRatio,
        peak: stats.peak,
        timestamp_ms: nowMs
      };
      if (opts.diagnostics) {
        frame.diagnostics = {
          candidates: pitch && pitch.candidateDetails ? pitch.candidateDetails : [],
          fundamental: pitch ? pitch.fundamental : 0,
          harmonic: pitch ? pitch.harmonic : 0,
          oddSupport: pitch ? pitch.oddSupport : 0,
          evenSupport: pitch ? pitch.evenSupport : 0,
          subharmonicSupport: pitch ? pitch.subharmonicSupport : 0,
          hasSpectrum: pitch ? !!pitch.hasSpectrum : false,
          analysisMinHz: opts.minFrequencyHz,
          analysisMaxHz: opts.maxFrequencyHz,
          targetMinMidi: opts.minMidi,
          targetMaxMidi: opts.maxMidi
        };
      }
      return frame;
    }

    function getStatus() {
      var fields = noteFields(sm.resolved);
      return {
        state: sm.calibrating ? "calibrating" : sm.state,
        note: sm.note,
        rawNote: fields.rawNote,
        rawMidi: fields.rawMidi,
        effectiveNote: fields.effectiveNote,
        effectiveMidi: fields.effectiveMidi,
        displayNote: fields.displayNote,
        rawInTargetRange: fields.rawInTargetRange,
        effectiveInTargetRange: fields.effectiveInTargetRange,
        octaveShift: opts.octaveShift | 0,
        noiseFloor: sm.noiseFloor,
        startGate: sm.startGate,
        calibrating: sm.calibrating,
        clipping: sm.clipping,
        confidence: sm.confidence
      };
    }

    return {
      processFrame: processFrame,
      evaluateWindow: evaluateWindow,
      identityPasses: identityPasses,
      resolveNote: resolveNote,
      getStatus: getStatus,
      sm: sm
    };
  }

  // ==========================================================================
  // T-605 第1段: attack (立ち上がり) 検出
  // ==========================================================================

  /**
   * 短窓 log-RMS の立ち上がりだけを見る軽量 attack 検出。
   * 4096 点の NSDF も FFT も使わないので、音声 render thread に載る重さで収まる。
   *
   * ここでは音名を一切決めない。音名は第2段 (pitch) の責務であり、
   * attack が pitch の候補を先取りすると二段階に分けた意味がなくなる。
   *
   * 判定は絶対 sample index 上の固定 hop 境界でだけ行う。したがって出力は
   * PCM の chunk の切り方にも、描画 FPS にも依存しない。
   */
  function createAttackDetector(opts, sampleRate) {
    var hop = Math.max(1, opts.attackHopSamples | 0);
    var windowSamples = Math.max(hop, opts.attackWindowSamples | 0);
    var ring = new Float32Array(windowSamples);
    // 低域の量を測るための窓。低域は上流の highpass より前の生信号から取る。
    // highpass の後では落としたい成分自体が薄まり、比として使えない。
    var lowRing = new Float32Array(windowSamples);
    var railRing = new Uint8Array(windowSamples);
    var lowFilter = createFilterChain({ highpassHz: 20, lowpassHz: opts.attackLowFreqHz }, sampleRate);
    var writeIndex = 0;
    var filled = 0;
    var sinceHop = 0;
    var processed = 0;
    var baselineDb = null;
    var lastAttackMs = null;
    var hopMs = (hop / sampleRate) * 1000;
    // baseline は上へゆっくり、下へ速く追従させる。
    // 上へ速いと連打の 2 音目を自分で潰し、下へ遅いと減衰後の次の音を拾えない。
    var riseAlpha = 1 - Math.exp(-hopMs / Math.max(1, opts.attackBaselineRiseMs));
    var fallAlpha = 1 - Math.exp(-hopMs / Math.max(1, opts.attackBaselineFallMs));
    var SILENCE_DB = -140;

    // T-607: 短窓 log-RMS の履歴。lookback との差を見て「短時間で跳ねたか」を判定する。
    // 基準との差だけだと、空調が入るような数百 ms の環境変化も立ち上がりに見える。
    var lookbackHops = Math.max(1, Math.round(opts.attackFluxLookbackMs / hopMs));
    var confirmHops = Math.max(1, Math.round(opts.attackConfirmMs / hopMs));
    var dbHistory = new Float64Array(lookbackHops + 1);
    for (var h = 0; h < dbHistory.length; h += 1) dbHistory[h] = SILENCE_DB;
    var dbHistoryIndex = 0;
    // 立ち上がり候補。確認が済むまで attack として外へ出さない。
    var candidate = null;

    function windowLevel() {
      var count = filled;
      var sum = 0;
      var peak = 0;
      var clipped = 0;
      var lowSum = 0;
      for (var i = 0; i < count; i += 1) {
        var v = ring[i];
        sum += v * v;
        var l = lowRing[i];
        lowSum += l * l;
        var a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        if (railRing[i]) clipped += 1;
      }
      var rms = count ? Math.sqrt(sum / count) : 0;
      var lowRms = count ? Math.sqrt(lowSum / count) : 0;
      return {
        rms: rms,
        peak: peak,
        clippingRatio: count ? clipped / count : 0,
        // 低域の取り分。打鍵は -12dB 以下、端末由来の低域うなりは 0dB 付近に出る。
        lowFreqDb: rms > 1e-7 ? 20 * (Math.log(lowRms / rms) / Math.LN10) : SILENCE_DB,
        db: rms > 1e-7 ? 20 * (Math.log(rms) / Math.LN10) : SILENCE_DB
      };
    }

    /** lookbackHops 個前の hop 境界の窓レベル。まだ埋まっていなければ無音扱い。 */
    function lookbackDb() {
      return dbHistory[(dbHistoryIndex + 1) % dbHistory.length];
    }

    function pushHistory(db) {
      dbHistoryIndex = (dbHistoryIndex + 1) % dbHistory.length;
      dbHistory[dbHistoryIndex] = db;
    }

    function followBaseline(db) {
      baselineDb += (db > baselineDb ? riseAlpha : fallAlpha) * (db - baselineDb);
    }

    /**
     * サンプルを 1 つ進める。hop 境界でだけ判定し、attack が確定したら記述子を返す。
     *
     * 判定は二段になっている。
     *  1. 立ち上がり候補: 基準より attackRiseDb 以上高く、かつ lookback より
     *     attackFluxDb 以上跳ねている。前者だけだと数百 ms かけた環境変化を拾い、
     *     後者だけだと環境音の中で常時揺れている帯を拾う。
     *  2. 確認: attackConfirmMs 後にまだ attackSustainDb 以上残っている。
     *     数ミリ秒で崩れる打音・機械音はここで落ちる。
     *
     * 返す sampleIndex は 1 の時点、つまり実際の立ち上がり位置である。
     * 確認に使った時間は emit を遅らせるだけで、報告される attack 時刻を動かさない。
     */
    function pushSample(value, rawValue) {
      var sample = isFinite(value) ? value : 0;
      var raw = rawValue === undefined ? sample : (isFinite(rawValue) ? rawValue : 0);
      ring[writeIndex] = sample;
      railRing[writeIndex] = (rawValue === undefined ? Math.abs(sample) >= 0.985 : atInputRail(raw)) ? 1 : 0;
      lowRing[writeIndex] = lowFilter.processSample(raw);
      writeIndex = (writeIndex + 1) % windowSamples;
      if (filled < windowSamples) filled += 1;
      processed += 1;
      sinceHop += 1;
      if (sinceHop < hop) return null;
      sinceHop = 0;

      var level = windowLevel();
      var nowMs = (processed / sampleRate) * 1000;
      if (baselineDb === null) {
        // 最初の窓は基準を作るだけ。ここで attack を出すと開始直後に必ず 1 発出る。
        baselineDb = level.db;
        pushHistory(level.db);
        return null;
      }

      var priorDb = lookbackDb();
      pushHistory(level.db);

      if (candidate) {
        candidate.hops += 1;
        if (candidate.hops < confirmHops) {
          // 確認中は基準を凍結する。ここで追従させると立ち上がりを自分で吸収してしまう。
          return null;
        }
        var confirmed = level.db >= candidate.baselineDb + opts.attackSustainDb;
        var pendingAttack = candidate.attack;
        candidate = null;
        if (confirmed) {
          // 立ち上がったら基準を現在値へ引き上げる。
          // そうしないと持続音のあいだ riseDb が閾値を超えたままになり、
          // 不応期が明けるたびに同じ 1 音から attack が繰り返し出る。
          baselineDb = level.db;
          lastAttackMs = pendingAttack.timeMs;
          return pendingAttack;
        }
        followBaseline(level.db);
        return null;
      }

      var refractoryPassed = lastAttackMs === null || nowMs - lastAttackMs >= opts.attackRefractoryMs;
      if (!refractoryPassed) {
        // 不応期のあいだは判定せず、基準だけを上へ追従させる。
        // 短窓は立ち上がりの途中で最初に閾値を超えるので、この間に音が本来の
        // レベルまで伸びる。ここで基準を据え置くと、同じ 1 打鍵が不応期明けに
        // もう一度 attack として出る。
        if (level.db > baselineDb) baselineDb = level.db;
        return null;
      }

      var riseDb = level.db - baselineDb;
      var fluxDb = level.db - priorDb;
      if (riseDb >= opts.attackRiseDb && fluxDb >= opts.attackFluxDb &&
          level.rms >= opts.rmsAbsoluteMin &&
          level.lowFreqDb < opts.attackLowFreqRejectDb) {
        candidate = {
          hops: 0,
          baselineDb: baselineDb,
          attack: {
            sampleIndex: processed,
            timeMs: nowMs,
            rms: level.rms,
            peak: level.peak,
            clippingRatio: level.clippingRatio,
            levelDb: level.db,
            baselineDb: baselineDb,
            riseDb: riseDb,
            fluxDb: fluxDb,
            lowFreqDb: level.lowFreqDb
          }
        };
        return null;
      }

      followBaseline(level.db);
      return null;
    }

    return {
      pushSample: pushSample,
      hopSamples: hop,
      windowSamples: windowSamples
    };
  }

  // ==========================================================================
  // T-604 / T-605: AudioContext も DOM も知らない PCM processor
  // ==========================================================================

  /**
   * 連続 mono PCM を受け取り、固定 hop で観測を出す processor。
   *
   *  - 既定 (twoStage: false) は T-604。`pitch_observation` と `legacy_detection` だけを出す。
   *  - `twoStage: true` は T-605。上に加えて canonical `attack` と terminal `pitch` を出す。
   *
   * 時刻は sample index と sampleRate からしか作らない。よって同じ PCM は
   * chunk の切り方 (128 / 441 / 4096 / 不規則) によらず同じイベント列になる。
   *
   * 判定用スペクトルは NSDF と同じ PCM 窓から作る。ライブの AnalyserNode 二読み取りに
   * あった窓ずれがこの経路には無い。
   */
  function createProcessor(options) {
    options = options || {};
    var sampleRate = options.sampleRate;
    var opts = copyOptions(options, sampleRate);
    if (!(sampleRate > 0) || !isFinite(sampleRate)) {
      throw new Error("sampleRate must be a positive number");
    }
    var emit = typeof options.onEvent === "function" ? options.onEvent : function () {};
    // 診断専用。第2段の各窓で何が見えていたかを返すだけで、判定は一切変えない。
    // 実録音の timeout や音域外の確定を解析するために使う。
    var traceWindow = typeof options.onPitchWindow === "function" ? options.onPitchWindow : null;
    var traceOnset = typeof options.onToneOnset === "function" ? options.onToneOnset : null;
    var twoStage = !!options.twoStage;
    var emitObservations = options.emitObservations !== false;

    var frameSize = opts.pitchFftSize | 0;
    var observationHop = Math.max(1, opts.processorHopSamples | 0);
    var pitchWindowHop = Math.max(1, opts.pitchWindowHopSamples | 0);
    var deadlineSamples = Math.max(1, Math.ceil(sampleRate * (opts.pitchDecisionDeadlineMs / 1000)));

    var filter = createFilterChain(opts, sampleRate);
    var spectrumAnalyzer = createSpectrumAnalyzer(frameSize, sampleRate);
    // 打鍵直前の窓を取るための作業領域。窓ごとに確保し直さない。
    var baselineBuf = new Float32Array(frameSize);
    var attackDetector = twoStage ? createAttackDetector(opts, sampleRate) : null;
    var attackHop = attackDetector ? attackDetector.hopSamples : observationHop;

    var historySize = frameSize + deadlineSamples + 2 * observationHop + 2 * attackHop +
      Math.ceil(sampleRate * ((opts.pitchDeadlineExtensionMs > 0 ? opts.pitchDeadlineExtensionMs : 0) +
        (opts.pitchChangeAttackLookbackMs > 0 ? opts.pitchChangeAttackLookbackMs : 0)) / 1000) + 3 * frameSize;
    var history = new Float32Array(historySize);
    // Only cumulative counts, not a second raw PCM stream. A prefix ring also
    // covers overlapping/replayed pitch windows without another O(frame) pass.
    var railCounts = new Uint32Array(historySize);
    var railTotal = 0;
    var written = 0;
    var observationBuf = new Float32Array(frameSize);
    var pitchBuf = new Float32Array(frameSize);

    var pending = [];
    var nextAttackId = 1;
    var lastObservationIndex = 0;
    // canonical pitch から legacy noteon / retrigger を一度だけ派生させるための保持音。
    var canonicalHeldRawMidi = null;
    // 音の変わり目からの attack のための文脈。
    var lastAttackIndex = -Infinity;   // 直近の attack（音量・変わり目のどちらでも）
    var lastAccepted = null;           // 第2段が直近に受理した音 { index, rawMidi }
    var lastTrackedMidi = null;        // 状態機械が直前に確定していた音
    var trackedOtherSinceAccepted = false; // 直近の受理のあと、状態機械が別の音を確定したか
    var changeWindowSamples = Math.round((opts.pitchChangeAttackWindowMs / 1000) * sampleRate);
    var changeGuardSamples = Math.round((opts.pitchChangeAttackGuardMs / 1000) * sampleRate);
    var changeDecisionSamples = Math.round((opts.pitchChangeAttackDecisionMs / 1000) * sampleRate);
    var changeLookbackSamples = Math.max(frameSize,
      Math.round(((opts.pitchChangeAttackLookbackMs > 0 ? opts.pitchChangeAttackLookbackMs : 0) / 1000) * sampleRate));
    // 過去の窓を測るための解析器は、判定用とは別に持つ。判定用の解析器は結果の配列を
    // 使い回すので、状態機械が観測の途中で確定を知らせてきたときに同じ解析器を回すと、
    // 状態機械がまだ読んでいるスペクトルを上書きしてしまう。
    var lookAnalyzer = twoStage && changeWindowSamples > 0 ? createSpectrumAnalyzer(frameSize, sampleRate) : null;
    var lookBuf = lookAnalyzer ? new Float32Array(frameSize) : null;
    // 鳴り始めを探すとき、その音の成分が「いま鳴っている」とみなす下限（スペクトルの最大からの dB）。
    var LOCATE_PRESENT_DB = 30;
    // 鳴り始めを探すとき、直前のレベルを取る窓の数（最大を取る）。
    var LOCATE_BASELINE_WINDOWS = 3;

    function msAt(sampleIndex) {
      return (sampleIndex / sampleRate) * 1000;
    }

    function inputRailRatio(endIndex) {
      var start = endIndex - frameSize;
      var before = start > 0 ? railCounts[(start - 1) % historySize] : 0;
      // Unsigned subtraction remains correct across counter rollover.
      return ((railCounts[(endIndex - 1) % historySize] - before) >>> 0) / frameSize;
    }

    /** 絶対 index endIndex で終わる 1 窓を history から取り出す。 */
    function copyWindow(endIndex, target) {
      var size = target.length;
      var start = endIndex - size;
      for (var i = 0; i < size; i += 1) {
        target[i] = history[(start + i) % historySize];
      }
    }

    function spectrumFor(buf) {
      return function () {
        return {
          data: spectrumAnalyzer.compute(buf),
          binHz: spectrumAnalyzer.binHz,
          format: spectrumAnalyzer.format
        };
      };
    }

    function handleLegacyEvent(ev) {
      // calibration は legacy 検出結果ではないので包まず canonical のまま配る。
      if (ev.type === "calibration") {
        emit(ev);
        return;
      }
      if (ev.type === "noteoff") canonicalHeldRawMidi = null;
      emit({
        type: "legacy_detection",
        sample_index: lastObservationIndex,
        timestamp_ms: ev.timestamp_ms,
        detection: ev
      });
      if (twoStage && ev.type === "noteon") {
        startPitchChangeAttack(ev);
        lastTrackedMidi = typeof ev.rawMidi === "number" ? ev.rawMidi : null;
        if (lastAccepted && lastTrackedMidi !== lastAccepted.rawMidi) trackedOtherSinceAccepted = true;
      }
    }

    /**
     * 状態機械が新しい音名を確定したのに、対応する attack が無い場合の入口。
     *
     * ここで音名は決めない。状態機械の音名は attack を立てる理由にだけ使い、
     * 答えにするかどうかは第2段が同じ条件（格子・安定・合意）で決める。
     * 状態機械の確定をそのまま答えにすると、生活雑音の誤受理が元へ戻る。
     */
    function startPitchChangeAttack(ev) {
      if (!(changeWindowSamples > 0) || !lastAccepted) return;
      var nowIndex = lastObservationIndex;
      // 演奏の最中でなければ入口を広げない。
      if (nowIndex - lastAccepted.index > changeWindowSamples) return;
      // いま判定中の attack がある、または直前に attack があったなら、同じ発音である。
      if (pending.length || nowIndex - lastAttackIndex < changeGuardSamples) return;
      if (typeof ev.rawMidi !== "number" || !ev.effectiveInTargetRange || ev.clipping) return;
      // 状態機械が同じ音を掴み直しただけなら入口にしない。トレモロのかかった音色や
      // 減衰の途中では、押さえたままの音を状態機械がいったん手放して掴み直す。揺れ戻しは
      // 成分の立ち上がりとしても見えるので、第2段の確認だけでは落とし切れず、
      // 押さえているだけの音にもう一度答えが出る（実録音で実測）。
      // 比べる相手は「状態機械が直前に確定していた音」であって「第2段が直前に受理した音」
      // ではない。後者で絞ると、間の打鍵が timeout した後に同じ音へ戻る旋律まで失う。
      // 同じ音の弾き直しは音量の attack が受け持つ。
      // 減衰の途中でオクターブを取り違えただけの場合はここでは落とさず、その音の成分が
      // 発音の前から立っていたことを第2段が確かめて落とす（roseSinceAttack）。
      if (ev.rawMidi === lastTrackedMidi) return;
      // 第2段が受理したばかりの音に、状態機械が後から追いついただけの場合も入口にしない。
      // 状態機械は起動直後の校正や確定待ちで第2段より遅れることがあり、そのたびに
      // 同じ発音へ attack をもう 1 つ立ててしまう。
      if (ev.rawMidi === lastAccepted.rawMidi && !trackedOtherSinceAccepted) return;
      // 直前の attack に答えが出ているなら、新しい音はその attack より後に鳴り始めている。
      // 答えが出ていない（timeout した）なら、その attack と同じ発音でもよい。
      // 音量の attack は立ったのに第2段が締切までに確かめ切れなかった打鍵を、
      // 状態機械が後から確定したときに、もう一度だけ第2段へ回すためである。
      var margin = 2 * pitchWindowHop;
      var answered = lastAccepted.attackIndex === lastAttackIndex;
      var onset = locateToneOnset(ev.frequency, nowIndex, lastAttackIndex + (answered ? margin : -margin));
      // 遡っても鳴り始めが見つからない音は、前から鳴っていた音である。
      if (onset === null) return;
      var baselineEnd = Math.max(onset, frameSize);
      // 同じ発音に音量の attack が既に立っていた（そして答えが出なかった）場合は、
      // その attack より後ろへ置く。直前の窓は、測った鳴り始めの位置のままにする。
      var index = Math.max(baselineEnd, lastAttackIndex + pitchWindowHop);
      if (index + frameSize > nowIndex + changeDecisionSamples) return;
      startPending({
        decisionEndIndex: nowIndex + changeDecisionSamples,
        baselineEndIndex: baselineEnd,
        trackedMidi: ev.rawMidi,
        sampleIndex: index,
        timeMs: msAt(index),
        rms: ev.rms || 0,
        peak: 0,
        clippingRatio: 0,
        levelDb: null,
        baselineDb: null,
        riseDb: 0,
        fluxDb: 0,
        lowFreqDb: null,
        source: "pitch_change"
      });
    }

    /**
     * frequency の音がいつ鳴り始めたかを、過去の窓から探す。
     * 鳴り始めの直前で終わる窓の終端（= 鳴り始めの位置）を返す。見つからなければ null。
     *
     * 基音と 3 次倍音のレベルを、窓を 1 hop ずつ過去へずらして測る。重ならない隣どうしの
     * 2 窓（ちょうど 1 窓ぶん離れた 2 つ）でパワーが最も増えた場所が鳴り始めである。
     * 後ろの窓がまるごと新しい音の中にあり、前の窓がまるごと鳴り始めの前にあるとき、
     * 増え方は最大になる。どちらかが鳴り始めをまたぐと小さくなる。
     *
     * 作り方の注意（どれも実測で外した）:
     *  - 「いまのレベルより一定量低い、最も新しい窓」を探してはならない。基音がゆっくり
     *    膨らむ音色（電子ピアノ）では、いまのレベルが鳴り始めの直後より高いので、
     *    鳴り始めから 100ms 以上過ぎた窓を「直前」と取り違える。
     *  - 増え方は dB の差ではなくパワーの差で比べる。dB で比べると、立ち上がりの遅い
     *    音色（オルガン）で、雑音の底から最初にわずかに持ち上がった所が最大になり、
     *    鳴り始めを 100ms 以上早く見積もる。
     *  - その音の成分がいま実際に鳴っていることを先に確かめる。状態機械は立ち上がりの
     *    途中で一時的に 1 オクターブ下を報告することがあり、そのとき基音と 3 次倍音の
     *    位置には雑音しか無い。雑音のビンは窓ごとに 6dB 以上揺れるので、放っておくと
     *    揺れを鳴り始めと取り違える。
     *  - 直前のレベルは数窓の最大で取る。1 窓だけだと、雑音の谷や、半音隣の 2 音が
     *    同じビンで打ち消し合った瞬間（うなりの谷）を「鳴る前」と取り違える。
     *  - 立ち上がった直後だけでなく、いまも直前より高いことを要求する。
     *
     * 偶数次は 1 オクターブ上の音と共有なので見ない（roseSinceAttack と同じ理由）。
     * earliestEnd より前には遡らない。直前の attack より前に鳴り始めた音は、
     * その attack より後の新しい発音ではない。
     *
     * 見つけられない組み合わせが 2 つある（旋律ベンチで、取り逃しの大半がこの 2 つ）。
     *  - 低い音域の半音隣（C4〜F#4 あたり）。基音が 1.3〜1.7 ビンしか離れておらず、
     *    85ms の窓では前の音の裾と分離できない。3 次倍音が弱い音色では証拠が残らない。
     *  - 1 オクターブ上への跳躍。新しい音の成分が全部、前の音の偶数次倍音と同じ位置に載る。
     *    前の音の 2 次倍音が強いと、増え方が 6dB に届かない。
     * どちらも閾値を下げては救えない。鳴り続けている音でも +4dB 前後まで揺れる（実測）。
     * 裾に埋もれた基音の代わりに 2 次倍音で確かめる案は、ペダルの旋律でオクターブ誤りを
     * 7 件 → 19 件に増やしたので採らなかった。
     */
    function locateToneOnset(frequency, nowIndex, earliestEnd) {
      if (!(frequency > 0)) return null;
      var binHz = lookAnalyzer.binHz;
      var bins = oddPartialBins(frequency, binHz, frameSize / 2);
      if (!bins.length) return null;
      var b;
      var j;
      var oldest = Math.max(frameSize, written - historySize + frameSize);
      var steps = Math.floor(changeLookbackSamples / pitchWindowHop);
      var lag = Math.max(1, Math.round(frameSize / pitchWindowHop));
      var levels = [];
      var peakNow = -Infinity;
      for (j = 0; j <= steps + LOCATE_BASELINE_WINDOWS - 1; j += 1) {
        var end = nowIndex - j * pitchWindowHop;
        if (end < oldest) break;
        copyWindow(end, lookBuf);
        var spectrum = lookAnalyzer.compute(lookBuf);
        var row = [];
        for (b = 0; b < bins.length; b += 1) row.push(spectrum[bins[b]]);
        levels.push(row);
        if (j === 0) {
          var from = Math.max(1, Math.floor(SPECTRUM_MIN_HZ / binHz));
          var to = Math.min(spectrum.length - 1, Math.ceil(SPECTRUM_MAX_HZ / binHz));
          for (b = from; b <= to; b += 1) if (spectrum[b] > peakNow) peakNow = spectrum[b];
        }
      }
      var present = false;
      for (b = 0; b < bins.length; b += 1) {
        if (levels[0][b] >= peakNow - LOCATE_PRESENT_DB) present = true;
      }
      var gains = [];
      var bestGain = 0;
      var bestJ = -1;
      for (j = 0; present && j + lag < levels.length; j += 1) {
        if (nowIndex - (j + lag) * pitchWindowHop < earliestEnd) break;
        var base = [];
        for (b = 0; b < bins.length; b += 1) {
          var floorDb = levels[j + lag][b];
          for (var w = 1; w < LOCATE_BASELINE_WINDOWS && j + lag + w < levels.length; w += 1) {
            if (levels[j + lag + w][b] > floorDb) floorDb = levels[j + lag + w][b];
          }
          base.push(floorDb);
        }
        var gain = 0;
        // 立ち上がった直後だけでなく、いまも直前より高いこと。
        if (partialsRose(levels[j], base) && partialsRose(levels[0], base)) {
          for (b = 0; b < bins.length; b += 1) {
            gain += Math.pow(10, levels[j][b] / 10) - Math.pow(10, base[b] / 10);
          }
        }
        gains.push(gain);
        if (gain > bestGain) {
          bestGain = gain;
          bestJ = j;
        }
      }
      if (traceOnset) {
        traceOnset({ sample_index: nowIndex, frequency: frequency, levels: levels, gains: gains, best: bestJ, lag: lag, hop: pitchWindowHop, present: present, peak_db: peakNow });
      }
      if (bestJ < 0) return null;
      // 基音がゆっくり膨らむ音色では、増え方の最大は鳴り始めより後ろへずれる。
      // 最大の半分以上の増え方が続いているあいだは、その最初（最も古い位置）を鳴り始めとする。
      while (bestJ + 1 < gains.length && gains[bestJ + 1] >= 0.5 * bestGain) bestJ += 1;
      return nowIndex - (bestJ + lag) * pitchWindowHop;
    }

    var tracker = createTracker(opts, handleLegacyEvent);

    function runObservation(endIndex) {
      lastObservationIndex = endIndex;
      copyWindow(endIndex, observationBuf);
      var frame = tracker.processFrame({
        timeBuf: observationBuf,
        inputRailRatio: inputRailRatio(endIndex),
        sampleRate: sampleRate,
        nowMs: msAt(endIndex),
        spectrum: spectrumFor(observationBuf)
      });
      if (!emitObservations) return;
      frame.type = "pitch_observation";
      frame.sample_index = endIndex;
      emit(frame);
    }

    // ---- 第2段: attack ごとの terminal pitch ----

    function startPending(attack) {
      // 打鍵の直前の窓。ここに既に立っている成分は、いま弾かれた音ではない。
      // 参照が取れないほど手前が短い場合は null のままにし、判定へ影響させない。
      var baselineProfile = null;
      var source = attack.source || "energy";
      // 変わり目からの attack は、測った鳴り始めの位置で切る。attack の位置そのものは、
      // 同じ発音に先に立った音量の attack より後ろへずらしてあることがある。
      var baselineEnd = attack.baselineEndIndex ? attack.baselineEndIndex : attack.sampleIndex;
      lastAttackIndex = attack.sampleIndex;
      if (source === "energy") {
        // 音量の attack が来たら、判定中の「変わり目からの attack」は打ち切る。
        // ここから先の窓には新しい打鍵が入るので、待ち続けると新しい音を
        // 前の発音の答えとして出してしまう。
        for (var p = 0; p < pending.length; p += 1) {
          if (!pending[p].resolved && pending[p].source === "pitch_change") {
            finishPending(pending[p], "timeout", "superseded", attack.sampleIndex, null, null, null);
          }
        }
      }
      if (baselineEnd >= frameSize && written - baselineEnd < historySize - frameSize) {
        copyWindow(baselineEnd, baselineBuf);
        baselineProfile = makeSpectrumProfile(
          spectrumAnalyzer.compute(baselineBuf), spectrumAnalyzer.binHz, spectrumAnalyzer.format
        );
        if (!baselineProfile.available) baselineProfile = null;
      }
      var record = {
        baselineProfile: baselineProfile,
        source: source,
        trackedMidi: typeof attack.trackedMidi === "number" ? attack.trackedMidi : null,
        // この attack を立てた時点。変わり目からの attack は過去へ遡った位置に置くので、
        // 最初の何窓かは立てた瞬間にまとめて判定される。
        createdIndex: written,
        attackId: nextAttackId,
        sampleIndex: attack.sampleIndex,
        timeMs: attack.timeMs,
        clipping: attack.clippingRatio >= opts.clippingRatioWarn,
        deadlineIndex: attack.decisionEndIndex || (attack.sampleIndex + deadlineSamples),
        // 変わり目からの attack は延長しない。
        extended: source === "pitch_change",
        promising: false,
        nextWindowEnd: attack.sampleIndex + frameSize,
        agreeMidi: null,
        agreeCount: 0,
        // 窓ごとの推定周波数の履歴。span ミリ秒前と比べるために持つ。
        history: [],
        windows: 0,
        resolved: false
      };
      nextAttackId += 1;
      pending.push(record);
      emit({
        type: "attack",
        attack_id: record.attackId,
        // "energy" は音量の立ち上がり、"pitch_change" は状態機械が確定した音の変わり目。
        source: source,
        sample_index: attack.sampleIndex,
        timestamp_ms: attack.timeMs,
        rms: attack.rms,
        peak: attack.peak,
        levelDb: attack.levelDb,
        baselineDb: attack.baselineDb,
        riseDb: attack.riseDb,
        fluxDb: attack.fluxDb,
        lowFreqDb: attack.lowFreqDb,
        clipping: record.clipping,
        clippingRatio: attack.clippingRatio,
        // 締切の延長を有効にした場合は、延長込みの上限を知らせる。
        pitchDeadlineMs: opts.pitchDecisionDeadlineMs + (opts.pitchDeadlineExtensionMs > 0 ? opts.pitchDeadlineExtensionMs : 0)
      });
    }

    function finishPending(record, status, rejectReason, endIndex, pitch, resolved, stats) {
      record.resolved = true;
      learnTuning(record);
      // 答えの時刻は「判定に使った窓の終わり」ではなく「実際に答えを出せた時刻」にする。
      // 遡って置いた attack では、窓の終わりは attack を立てた時点より過去にある。
      // 過去の時刻を報告すると、発音から答えまでの遅れを短く見せてしまう。
      if (endIndex < record.createdIndex) endIndex = record.createdIndex;
      var timestampMs = msAt(endIndex);
      var trackerStatus = tracker.getStatus();
      var legacyType = null;
      if (status === "resolved" && resolved) {
        legacyType = canonicalHeldRawMidi === resolved.rawMidi ? "retrigger" : "noteon";
        canonicalHeldRawMidi = resolved.rawMidi;
        // 「演奏の最中」とみなすのは、答えになる音（受理音域の内側）を受理したときだけである。
        // 音域外の確定（部屋の低いうなりなど）で入口を開くと、物音しか無い部屋でも
        // 変わり目からの attack が立つ。
        if (resolved.effectiveInTargetRange) {
          lastAccepted = { index: endIndex, rawMidi: resolved.rawMidi, attackIndex: record.sampleIndex };
          trackedOtherSinceAccepted = false;
        }
      }
      emit({
        type: "pitch",
        attack_id: record.attackId,
        attackSource: record.source,
        status: status,
        rejectReason: rejectReason,
        legacyType: legacyType,
        attack_sample_index: record.sampleIndex,
        attack_timestamp_ms: record.timeMs,
        sample_index: endIndex,
        timestamp_ms: timestampMs,
        latencyMs: timestampMs - record.timeMs,
        windows: record.windows,
        note: resolved ? resolved.effectiveNote : null,
        rawNote: resolved ? resolved.rawNote : null,
        rawMidi: resolved ? resolved.rawMidi : null,
        effectiveNote: resolved ? resolved.effectiveNote : null,
        effectiveMidi: resolved ? resolved.effectiveMidi : null,
        displayNote: resolved ? resolved.displayNote : null,
        rawInTargetRange: resolved ? resolved.rawInTargetRange : false,
        effectiveInTargetRange: resolved ? resolved.effectiveInTargetRange : false,
        octaveShift: opts.octaveShift | 0,
        tuningReferenceCents: tuningReferenceCents(),
        frequency: pitch ? pitch.frequency : 0,
        clarity: pitch ? pitch.clarity : 0,
        confidence: pitch ? pitch.confidence : 0,
        spectralConfidence: pitch ? pitch.spectralConfidence : 0,
        margin: pitch ? pitch.margin : 0,
        octaveMargin: pitch ? pitch.octaveMargin : 0,
        ambiguous: pitch ? !!pitch.ambiguous : false,
        rms: stats ? stats.rms : 0,
        noiseFloor: trackerStatus.noiseFloor,
        startGate: trackerStatus.startGate,
        clipping: record.clipping || (stats ? stats.clippingRatio >= opts.clippingRatioWarn : false)
      });
    }

    // ---- 基準ピッチの推定 ----
    //
    // 格子からのずれで雑音を落とすには、格子の位置（楽器の基準ピッチ）を知っている必要がある。
    // 電子ピアノは A4=440Hz ちょうどだが、調律していないアコースティックピアノは全体で
    // 20〜30cent ずれていることがあり、固定の格子で ±25cent を課すと一つも答えられない
    // （実録音を -30cent ずらした模擬で exact 78.7% → 25.2%）。
    //
    // 推定には、格子で落とす前の窓を使う。落とした後の答えだけを材料にすると、
    // ずれた楽器は一つも答えないので永久に学習できない。材料にするのは、4 窓以上
    // 同じ高さに 10cent 以内で留まり、clarity の高い打鍵だけにする。声やテレビは滑るので
    // ここへ入りにくく、入ってもずれの向きがばらばらなので平均を動かさない。
    // 初めは A4=440Hz を事前分布として TUNING_PRIOR_WEIGHT 件ぶん持たせる。
    // 3 件ぶんでは、ピアノを弾かずに生活雑音だけが入り続けた録音で基準が 19cent まで
    // 流された。8 件ぶんなら雑音由来の標本が十数件入っても数 cent に収まり、
    // -30cent の楽器でも 4 打鍵ほどで追いつく。
    var TUNING_PRIOR_WEIGHT = 8;
    // 基準を学ぶのは雑音床よりはっきり大きい打鍵からだけにする。
    var TUNING_MIN_SNR = 4;
    var TUNING_HISTORY = 16;
    // 答えが早く出た打鍵は窓が 2〜3 しか無い。ここを大きくすると、格子が合って答え始めた途端に
    // 学習が止まり、基準が許容の縁に取り残される（-30cent の模擬で -6cent 止まり）。
    var TUNING_MIN_WINDOWS = 2;
    var TUNING_MAX_SPREAD_CENTS = 10;
    var TUNING_MIN_CLARITY = 0.9;
    var tuningSamples = [];
    var tuningAutoCents = 0;
    // 合意による受理を止める「別の音がはっきり見えた」窓の有効期間（窓数）。
    var CONSENSUS_CONTRA_WINDOWS = 8;
    // 「この発音で鳴り始めた音」かどうかを確かめるときに見る倍音の上限（基音と 3 次）。
    var NEW_ENERGY_MAX_PARTIAL = 3;
    // 締切の延長のあいだに評価できる窓の数。合意があと何窓で成立するかの見積もりに使う。
    var consensusExtensionWindows = opts.pitchDeadlineExtensionMs > 0
      ? Math.floor(((opts.pitchDeadlineExtensionMs / 1000) * sampleRate) / pitchWindowHop) : 0;

    /** 最寄りの半音からのずれ (cent)。格子は A4=440Hz。 */
    function gridCents(frequency) {
      var semis = 69 + (12 * Math.log(frequency / 440)) / Math.LN2;
      return 100 * (semis - Math.round(semis));
    }

    /** ずれは ±50cent で一周するので、平均は角度で取る。 */
    function circularMeanCents(values, priorWeight) {
      var x = priorWeight;
      var y = 0;
      for (var i = 0; i < values.length; i += 1) {
        var angle = (2 * Math.PI * values[i]) / 100;
        x += Math.cos(angle);
        y += Math.sin(angle);
      }
      return (100 * Math.atan2(y, x)) / (2 * Math.PI);
    }

    function wrapCents(value) {
      var wrapped = ((value + 50) % 100 + 100) % 100 - 50;
      return wrapped;
    }

    function learnTuning(record) {
      if (!opts.pitchTuningAuto) return;
      var evidence = record.tuningEvidence;
      if (!evidence || evidence.length < TUNING_MIN_WINDOWS) return;
      var center = circularMeanCents(evidence, 0);
      for (var i = 0; i < evidence.length; i += 1) {
        if (Math.abs(wrapCents(evidence[i] - center)) > TUNING_MAX_SPREAD_CENTS) return;
      }
      tuningSamples.push(center);
      if (tuningSamples.length > TUNING_HISTORY) tuningSamples.shift();
      tuningAutoCents = circularMeanCents(tuningSamples, TUNING_PRIOR_WEIGHT);
    }

    function tuningReferenceCents() {
      return (opts.pitchTuningReferenceCents || 0) + (opts.pitchTuningAuto ? tuningAutoCents : 0);
    }

    function inTuneWithin(frequency, tolerance) {
      if (!(frequency > 0)) return false;
      return Math.abs(wrapCents(gridCents(frequency) - tuningReferenceCents())) <= tolerance;
    }

    /** 半音の格子（基準ピッチのずれ込み）から許容の内側にあるか。 */
    function inTune(frequency) {
      if (!(opts.pitchTuningToleranceCents > 0)) return true;
      if (!(frequency > 0)) return false;
      var deviation = wrapCents(gridCents(frequency) - tuningReferenceCents());
      return Math.abs(deviation) <= opts.pitchTuningToleranceCents;
    }

    /** a が b の整数倍（2 倍以上）の近くにあるか。 */
    function isHarmonicMultiple(a, b) {
      if (!(a > 0) || !(b > 0) || a <= b) return false;
      if (!(opts.pitchConsensusHarmonicCents > 0)) return false;
      var k = Math.round(a / b);
      return k >= 2 && Math.abs(centsBetween(a, b * k)) <= opts.pitchConsensusHarmonicCents;
    }

    /**
     * いま pitchBuf に入っている窓で、frequency の基音と奇数次倍音が発音の直前より立ち上がっているか。
     *
     * 合意による受理は窓ごとの候補差を見ないぶん、「この attack で鳴り始めた音か」を
     * 別に確かめる。離鍵の音や物音で attack が立つと、まだ鳴っている前の音が 5 窓続けて
     * 1 位になり、前の音名がもう一度答えとして出る。練習画面は既に次の音符へ進んでいるので、
     * それは次の音符への誤答になる。打鍵の直前の窓に既に同じ高さで立っていた成分は、
     * いま弾かれた音の証拠にしない。直前の窓が取れなかった場合は判定材料が無いので通す。
     */
    function roseSinceAttack(record, frequency) {
      if (!(opts.pitchNewEnergyMinRiseDb > 0)) return true;
      var before = record.baselineProfile;
      if (!before || !before.dataDb) return true;
      var now = spectrumAnalyzer.compute(pitchBuf);
      var bins = oddPartialBins(frequency, spectrumAnalyzer.binHz, now.length);
      if (!bins.length) return true;
      var nowDb = [];
      var beforeDb = [];
      for (var b = 0; b < bins.length; b += 1) {
        nowDb.push(now[bins[b]]);
        beforeDb.push(before.dataDb[bins[b]]);
      }
      return partialsRose(nowDb, beforeDb);
    }

    /**
     * frequency の基音と奇数次倍音が載るビン。部分音ごとに最寄りの 1 つだけを取る。
     *
     * 隣のビンまで含めて最大を取ってはならない。半音隣の音の山を拾って、新しい音が
     * 「直前から鳴っていた」ことになる（旋律ベンチのレガートで、新しい音の窓が通る割合は
     * ±1 ビンで 76%、最寄りのビンで 93%。鳴り続けている前の音が通る割合はどちらも 0%）。
     *
     * 見るのは基音と奇数次だけにする。偶数次は 1 オクターブ上の音と共有なので、
     * 「どのオクターブが新しく鳴ったか」の証拠にならない。偶数次まで数えると、
     * 前から鳴っている D4 の上で D5 を弾いたとき、D5 の成分が D4 の偶数次として
     * 立ち上がって見え、古い D4 を新しい音として通してしまう（ペダルの旋律で実測）。
     */
    function oddPartialBins(frequency, binHz, length) {
      var bins = [];
      for (var k = 1; k <= NEW_ENERGY_MAX_PARTIAL; k += 2) {
        var bin = Math.round((frequency * k) / binHz);
        if (frequency * k > HARMONIC_MAX_HZ || bin + 1 >= length) break;
        bins.push(bin);
      }
      return bins;
    }

    /**
     * 部分音（基音と 3 次倍音）ごとの「いま」と「直前」のレベル (dB) から、
     * その音が新しく鳴り始めたとみなせるかを決める。
     *
     * パワーの合計が pitchNewEnergyMinRiseDb 以上増えたかで決める。部分音を別々に判定して
     * 「どれか 1 つが増えた」で通してはならない。鳴り続けている音の上で 5 度上の音を
     * 弾くと、古い音の 3 次倍音（新しい音の 2 次倍音と同じ位置）が増えるので、
     * 古い音を新しい音として通す。合計で見れば、動かなかった基音が残る。
     */
    function partialsRose(nowDb, beforeDb) {
      var minRise = opts.pitchNewEnergyMinRiseDb > 0 ? opts.pitchNewEnergyMinRiseDb : 6;
      var nowPower = 0;
      var beforePower = 0;
      for (var i = 0; i < nowDb.length; i += 1) {
        nowPower += Math.pow(10, nowDb[i] / 10);
        beforePower += Math.pow(10, beforeDb[i] / 10);
      }
      if (!(beforePower > 0)) return true;
      return 10 * (Math.log(nowPower / beforePower) / Math.LN10) >= minRise;
    }

    function evaluatePendingWindow(record, endIndex) {
      record.windows += 1;
      copyWindow(endIndex, pitchBuf);
      var stats = computeFrameStats(pitchBuf);
      stats.clippingRatio = inputRailRatio(endIndex);
      // クリッピングした発音は音名の証拠にならない。ここで確定させて回答へ渡さない。
      if (record.clipping || stats.clippingRatio >= opts.clippingRatioWarn) {
        finishPending(record, "rejected", "clipped", endIndex, null, null, stats);
        return;
      }
      var pitch = tracker.evaluateWindow(pitchBuf, sampleRate, spectrumFor(pitchBuf), record.baselineProfile);
      var resolved = pitch ? tracker.resolveNote(pitch.frequency) : null;
      var trackerNow = tracker.getStatus();
      var startGate = trackerNow.startGate;
      // 雑音床に対して十分大きい打鍵は、安定の確認を待たずに受理してよい。
      var loudEnough = opts.pitchStabilityBypassRatio > 0 &&
        trackerNow.noiseFloor > 0 &&
        stats.rms >= trackerNow.noiseFloor * opts.pitchStabilityBypassRatio;
      if (traceWindow) {
        traceWindow({
          attack_id: record.attackId,
          source: record.source,
          tracked_midi: record.trackedMidi,
          rose: pitch ? roseSinceAttack(record, pitch.frequency) : null,
          grid_cents: pitch ? wrapCents(gridCents(pitch.frequency) - tuningReferenceCents()) : null,
          runner_up_frequency: pitch ? pitch.runnerUpFrequency : null,
          window: record.windows,
          sample_index: endIndex,
          rms: stats.rms,
          start_gate: startGate,
          noise_floor: trackerNow.noiseFloor,
          identity: pitch ? tracker.identityPasses(pitch, true) : false,
          frequency: pitch ? pitch.frequency : null,
          raw_midi: resolved ? resolved.rawMidi : null,
          clarity: pitch ? pitch.clarity : null,
          score: pitch ? pitch.score : null,
          margin: pitch ? pitch.margin : null,
          octave_margin: pitch ? pitch.octaveMargin : null,
          spectral_confidence: pitch ? pitch.spectralConfidence : null,
          has_spectrum: pitch ? !!pitch.hasSpectrum : false,
          ambiguous: pitch ? !!pitch.ambiguous : false
        });
      }
      var identified = !!(pitch && resolved && stats.rms >= startGate && tracker.identityPasses(pitch, true));
      if (identified && pitch.clarity >= TUNING_MIN_CLARITY &&
          trackerNow.noiseFloor > 0 && stats.rms >= trackerNow.noiseFloor * TUNING_MIN_SNR) {
        if (!record.tuningEvidence || record.tuningMidi !== resolved.rawMidi) {
          record.tuningEvidence = [];
          record.tuningMidi = resolved.rawMidi;
        }
        record.tuningEvidence.push(gridCents(pitch.frequency));
      }
      var inTuneNow = identified && inTune(pitch.frequency);

      // ---- 合意による受理 ----
      // 窓ごとの 1 位候補を票として残す。票は identity を満たさなくてよいが、
      // 格子の上・持続ゲート以上・持続条件以上の clarity であること。
      var vote = null;
      var sustainGate = Math.max(opts.rmsAbsoluteMin * 0.65, trackerNow.noiseFloor * opts.noiseFactorSustain);
      // 2 位の候補が 1 位の整数倍にいる窓は票にしない。
      //
      // NSDF は真の周期の整数倍にも山を作るので、真の音 f に対して f/3 や f/4 が候補に並ぶのは
      // いつものことで、そちらは疑わなくてよい。逆に 1 位の整数倍が 2 位に迫っているなら、
      // 1 位の方が幻（真の音は上）である疑いが残る。実測では、生活雑音の中の E4 の打鍵で
      // f/3 の A2 が 5 窓続けて 1 位になり、2 位はずっと E4 だった。ここで合意させると、
      // 本物の打鍵を音域外の A2 として確定させてしまう。
      if (opts.pitchConsensusWindows > 0 && pitch && resolved &&
          stats.rms >= sustainGate &&
          pitch.clarity >= opts.claritySustain &&
          inTuneWithin(pitch.frequency, opts.pitchConsensusTuningCents) &&
          !isHarmonicMultiple(pitch.runnerUpFrequency, pitch.frequency)) {
        vote = { midi: resolved.rawMidi, frequency: pitch.frequency };
      }
      record.votes = record.votes || [];
      record.votes.push(vote);
      // identity を満たした窓は音名つきで覚えておく。別の音がはっきり見えた直後は合意させない。
      record.identifiedWindows = record.identifiedWindows || [];
      if (inTuneNow) record.identifiedWindows.push({ midi: resolved.rawMidi, window: record.windows });
      var consensus = 0;
      if (vote) {
        for (var v = record.votes.length - 1; v >= 0; v -= 1) {
          var earlier = record.votes[v];
          if (!earlier || earlier.midi !== vote.midi ||
              Math.abs(centsBetween(earlier.frequency, vote.frequency)) > opts.pitchConsensusCents) break;
          consensus += 1;
        }
        var contradicted = false;
        for (var c = record.identifiedWindows.length - 1; c >= 0; c -= 1) {
          var seen = record.identifiedWindows[c];
          if (record.windows - seen.window >= CONSENSUS_CONTRA_WINDOWS) break;
          if (seen.midi !== vote.midi) { contradicted = true; break; }
        }
        if (consensus >= opts.pitchConsensusWindows && !contradicted &&
            (record.source !== "pitch_change" || resolved.effectiveInTargetRange) &&
            roseSinceAttack(record, pitch.frequency)) {
          finishPending(record, "resolved", null, endIndex, pitch, resolved, stats);
          return;
        }
      }

      if (!inTuneNow) {
        record.agreeMidi = null;
        record.agreeCount = 0;
        // 合意が延長のあいだに成立しうる打鍵だけ、締切の延長に値する。
        //
        // 票が 1 つ立っただけで延ばしてはならない。延長は既存の受理規則にも窓を足すので、
        // 雑音の attack が 2 窓ぶん余計に試され、その間にたまたま identity を満たして
        // 通ってしまう（実測: 生活雑音の録音で、延長された 10 窓目に D#4 が通った）。
        record.promising = consensus > 0 && consensus + consensusExtensionWindows >= opts.pitchConsensusWindows;
        return;
      }
      record.promising = true;
      // span ミリ秒前の推定と同じ高さに留まっているか。
      //
      // 基準を一つ決めて外れるたびに測り直す作りにすると、候補がオクターブ間で
      // 揺れるたびに区間が積み上がらず、安定している打鍵まで締切へ落ちる。
      // 途中の揺れは無視し、「いまの高さ」と「span 前の高さ」だけを比べる。
      record.history.push({ index: endIndex, frequency: pitch.frequency });
      var spanSamples = Math.round((opts.pitchStabilitySpanMs / 1000) * sampleRate);
      var heldLongEnough = false;
      for (var h = 0; h < record.history.length; h += 1) {
        var past = record.history[h];
        if (endIndex - past.index < spanSamples) break;
        if (Math.abs(centsBetween(pitch.frequency, past.frequency)) <= opts.pitchAgreementCents) {
          heldLongEnough = true;
          break;
        }
      }

      // 即時受理は 2 窓目以降にだけ許す。
      //
      // 1 窓目は attack から 85ms、まだ立ち上がりの過渡しか入っていない。実測では
      // ビブラフォンやオルガンで、この窓の候補に正解音がそもそも現れず、部屋の低域
      // (C3 付近) が大差で勝って確定していた。2 窓目以降では同じ take が正しく
      // G4 を選んでいる。ここで確定を急ぐと、あとの窓が持っている答えを捨てる。
      // 即時受理も、高さが保たれている区間を満たすまでは出さない。
      // ただし雑音床に対して十分大きい打鍵は、落とすべき雑音がいないので確認を省く。
      // 格子の真上で、連続する窓の推定がほとんど動かない打鍵。
      record.steady = record.steady || [];
      // 変わり目からの attack は、答えにする音がその発音で立ち上がったことを必ず確かめる。
      // 状態機械は減衰の途中で倍音や別の候補へ移ることがあり、それを新しい発音として
      // 答えにすると「鍵盤を押さえているだけで別の音名が出る」ことになる。
      // 前から鳴っていた成分は、新しい音の証拠にしない。
      // さらに、受理音域の外の音では確定させない。前の音と重なっているあいだ、混ざった音は
      // 2 音に共通の低い周期（C4 と G4 なら C3）を持ち、それが揃って見える。そこで確定すると
      // この attack は終わってしまい、重なりが解けた後の本当の音を答えられない。
      var newlySounded = record.source !== "pitch_change" ||
        (resolved.effectiveInTargetRange && roseSinceAttack(record, pitch.frequency));
      if (pitch.clarity >= opts.pitchSteadyClarity && inTuneWithin(pitch.frequency, opts.pitchSteadyTuningCents)) {
        record.steady.push({ midi: resolved.rawMidi, frequency: pitch.frequency, window: record.windows, rose: newlySounded });
      } else {
        record.steady = [];
      }
      var steady = false;
      if (opts.pitchSteadyWindows > 0 && record.steady.length >= opts.pitchSteadyWindows) {
        var recent = record.steady.slice(-opts.pitchSteadyWindows);
        steady = recent[recent.length - 1].window - recent[0].window === opts.pitchSteadyWindows - 1;
        for (var q = 0; steady && q < recent.length; q += 1) {
          // 立ち上がりは揃った窓の全部で確かめる。うなりで 1 窓だけ持ち上がった音を通さない。
          if (recent[q].midi !== resolved.rawMidi || !recent[q].rose ||
              Math.abs(centsBetween(recent[q].frequency, pitch.frequency)) > opts.pitchSteadyCents) steady = false;
        }
      }
      if (steady && newlySounded &&
          pitch.margin >= opts.candidateMarginStart && pitch.octaveMargin >= opts.octaveMarginStart) {
        finishPending(record, "resolved", null, endIndex, pitch, resolved, stats);
        return;
      }
      // 変わり目からの attack は、揃いの良い打鍵（上）と合意だけで受理する。
      // 大きさに頼る近道と 2 窓の一致は使わない。前の音が鳴り続けている混ざった音では、
      // 2 窓だけなら鳴っている別の音やオクターブ違いでも揃ってしまう
      // （ペダルを踏んだ旋律・間隔 300ms の実測で誤答 14 件 → 6 件。レガートの正答は変わらない）。
      var strictOnly = record.source === "pitch_change";
      if (!strictOnly && record.windows >= 2 && (heldLongEnough || loudEnough) && newlySounded &&
          pitch.margin >= opts.pitchFastAcceptMargin && pitch.octaveMargin >= opts.pitchFastAcceptOctaveMargin) {
        finishPending(record, "resolved", null, endIndex, pitch, resolved, stats);
        return;
      }
      if (record.agreeMidi === resolved.rawMidi) record.agreeCount += 1;
      else {
        record.agreeMidi = resolved.rawMidi;
        record.agreeCount = 1;
      }
      if (record.agreeCount >= opts.pitchAgreementWindows && !heldLongEnough && !loudEnough) return;
      if (!strictOnly && record.agreeCount >= opts.pitchAgreementWindows && newlySounded) {
        finishPending(record, "resolved", null, endIndex, pitch, resolved, stats);
      }
    }

    function advancePending(nowIndex) {
      if (!pending.length) return;
      var stillPending = [];
      for (var i = 0; i < pending.length; i += 1) {
        var record = pending[i];
        while (!record.resolved &&
               record.nextWindowEnd <= nowIndex &&
               record.nextWindowEnd <= record.deadlineIndex) {
          evaluatePendingWindow(record, record.nextWindowEnd);
          record.nextWindowEnd += pitchWindowHop;
        }
        // 締切を過ぎたら必ず 1 件確定させる。attack が terminal 無しで残ることはない。
        // 締切の時点で直前の窓が答えの条件を満たしていたら、一度だけ延ばす。
        // 何も見えていない打鍵は延ばさない。延ばすのは答えが出かけている打鍵だけである。
        if (!record.resolved && nowIndex >= record.deadlineIndex && !record.extended &&
            record.promising && opts.pitchDeadlineExtensionMs > 0) {
          record.extended = true;
          record.deadlineIndex += Math.round((opts.pitchDeadlineExtensionMs / 1000) * sampleRate);
          while (!record.resolved &&
                 record.nextWindowEnd <= nowIndex &&
                 record.nextWindowEnd <= record.deadlineIndex) {
            evaluatePendingWindow(record, record.nextWindowEnd);
            record.nextWindowEnd += pitchWindowHop;
          }
        }
        if (!record.resolved && nowIndex >= record.deadlineIndex) {
          finishPending(record, "timeout", "deadline", record.deadlineIndex, null, null, null);
        }
        if (!record.resolved) stillPending.push(record);
      }
      pending = stillPending;
    }

    // ---- 入力 ----

    /**
     * 連続 mono PCM を渡す。startSampleIndex を渡した場合は連続性を検査し、
     * 欠落・重複を黙って詰めずに例外にする。
     */
    function pushSamples(samples, startSampleIndex) {
      if (!samples || typeof samples.length !== "number") {
        throw new Error("samples must be array-like");
      }
      if (startSampleIndex !== undefined && startSampleIndex !== null) {
        if (startSampleIndex !== written) {
          throw new Error(
            (startSampleIndex > written ? "sample gap" : "sample overlap") +
            ": expected startSampleIndex " + written + " but got " + startSampleIndex
          );
        }
      }
      for (var i = 0; i < samples.length; i += 1) {
        var y = filter.processSample(samples[i]);
        var slot = written % historySize;
        history[slot] = y;
        if (atInputRail(samples[i])) railTotal = (railTotal + 1) >>> 0;
        railCounts[slot] = railTotal;
        written += 1;

        if (attackDetector) {
          var attack = attackDetector.pushSample(y, samples[i]);
          if (attack) startPending(attack);
          if (written % attackHop === 0) advancePending(written);
        }
        if (written % observationHop === 0 && written >= frameSize) {
          runObservation(written);
        }
      }
      return written;
    }

    /** 入力終端。締切前に PCM が尽きた attack を timeout で確定させる。 */
    function flush() {
      for (var i = 0; i < pending.length; i += 1) {
        var record = pending[i];
        if (record.resolved) continue;
        finishPending(record, "timeout", "input_ended", Math.min(record.deadlineIndex, written), null, null, null);
      }
      pending = [];
      return written;
    }

    function updateOptions(partial) {
      partial = partial || {};
      for (var key in partial) {
        if (Object.prototype.hasOwnProperty.call(partial, key) &&
            Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
          opts[key] = partial[key];
        }
      }
    }

    function getStatus() {
      var status = tracker.getStatus();
      status.sampleRate = sampleRate;
      status.samplesProcessed = written;
      status.twoStage = twoStage;
      status.pendingAttacks = pending.length;
      return status;
    }

    return {
      pushSamples: pushSamples,
      flush: flush,
      updateOptions: updateOptions,
      getStatus: getStatus,
      sampleRate: sampleRate,
      twoStage: twoStage,
      observationHopSamples: observationHop,
      attackHopSamples: attackHop,
      frameSize: frameSize
    };
  }

  function create(options) {
    options = options || {};
    var audioContext = options.audioContext;
    var opts = copyOptions(options, audioContext && audioContext.sampleRate);
    var source = options.source;
    var onEvent = typeof options.onEvent === "function" ? options.onEvent : function () {};
    if (!audioContext || !source) throw new Error("audioContext and source are required");

    var highpass1 = audioContext.createBiquadFilter();
    highpass1.type = "highpass";
    highpass1.frequency.value = opts.highpassHz;
    highpass1.Q.value = 0.71;

    var highpass2 = audioContext.createBiquadFilter();
    highpass2.type = "highpass";
    highpass2.frequency.value = opts.highpassHz;
    highpass2.Q.value = 0.71;

    var lowpass = audioContext.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = opts.lowpassHz;
    lowpass.Q.value = 0.71;

    var pitchAnalyser = audioContext.createAnalyser();
    pitchAnalyser.fftSize = opts.pitchFftSize;
    pitchAnalyser.smoothingTimeConstant = 0;

    var specAnalyser = audioContext.createAnalyser();
    specAnalyser.fftSize = opts.specFftSize;
    specAnalyser.smoothingTimeConstant = 0;
    specAnalyser.minDecibels = -100;
    specAnalyser.maxDecibels = -20;

    var vizAnalyser = audioContext.createAnalyser();
    vizAnalyser.fftSize = opts.vizFftSize;
    vizAnalyser.smoothingTimeConstant = 0.75;

    source.connect(highpass1);
    highpass1.connect(highpass2);
    highpass2.connect(lowpass);
    lowpass.connect(pitchAnalyser);
    lowpass.connect(specAnalyser);
    lowpass.connect(vizAnalyser);

    var timeBuf = new Float32Array(pitchAnalyser.fftSize);
    var byteTimeBuf = null;
    var vizData = new Uint8Array(vizAnalyser.frequencyBinCount);
    var specData = specAnalyser.getFloatFrequencyData
      ? new Float32Array(specAnalyser.frequencyBinCount)
      : new Uint8Array(specAnalyser.frequencyBinCount);
    var spectrumFormat = specData instanceof Float32Array ? "db" : "byte";
    var tracker = createTracker(opts, onEvent);

    function readTimeDomain() {
      if (pitchAnalyser.getFloatTimeDomainData) {
        pitchAnalyser.getFloatTimeDomainData(timeBuf);
      } else {
        if (!byteTimeBuf) byteTimeBuf = new Uint8Array(pitchAnalyser.fftSize);
        pitchAnalyser.getByteTimeDomainData(byteTimeBuf);
        for (var i = 0; i < byteTimeBuf.length; i += 1) timeBuf[i] = (byteTimeBuf[i] - 128) / 128;
      }
    }

    /**
     * 判定用スペクトル。候補が出たフレームだけ遅延読み取りする。
     * ライブ経路は時間波形と別々の AnalyserNode から順次読むので、
     * 同一 PCM 窓である保証はない。この窓ずれがない経路が createProcessor 側。
     */
    function readSpectrum() {
      if (spectrumFormat === "db") specAnalyser.getFloatFrequencyData(specData);
      else specAnalyser.getByteFrequencyData(specData);
      return {
        data: specData,
        binHz: (audioContext.sampleRate / 2) / specData.length,
        format: spectrumFormat
      };
    }

    function process(nowMs) {
      readTimeDomain();
      vizAnalyser.getByteFrequencyData(vizData);
      return tracker.processFrame({
        timeBuf: timeBuf,
        sampleRate: audioContext.sampleRate,
        nowMs: typeof nowMs === "number" ? nowMs : Date.now(),
        spectrum: readSpectrum
      });
    }

    function dispose() {
      try { source.disconnect(highpass1); } catch (e) { /* already disconnected */ }
      try { highpass1.disconnect(); } catch (e) { /* noop */ }
      try { highpass2.disconnect(); } catch (e) { /* noop */ }
      try { lowpass.disconnect(); } catch (e) { /* noop */ }
    }

    function updateOptions(partial) {
      partial = partial || {};
      for (var key in partial) {
        if (Object.prototype.hasOwnProperty.call(partial, key) &&
            Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
          opts[key] = partial[key];
        }
      }
    }

    return {
      process: process,
      dispose: dispose,
      getStatus: tracker.getStatus,
      updateOptions: updateOptions,
      vizAnalyser: vizAnalyser,
      vizData: vizData
    };
  }

  global.OnkanPitchEngine = {
    create: create,
    createProcessor: createProcessor,
    // 表示用 filter や worklet の設定を呼び出し側で組むための既定値。
    // 共有の DEFAULTS を書き換えられないよう、毎回コピーを返す。
    getDefaults: function (sampleRate) { return copyOptions({}, sampleRate); },
    midiToName: midiToName,
    frequencyToMidi: frequencyToMidi,
    __test: {
      defaults: DEFAULTS,
      createTracker: createTracker,
      createAttackDetector: createAttackDetector,
      atInputRail: atInputRail,
      createFilterChain: createFilterChain,
      createSpectrumAnalyzer: createSpectrumAnalyzer,
      computeFrameStats: computeFrameStats,
      collectKeyMaxima: collectKeyMaxima,
      detectPitchNsdf: detectPitchNsdf,
      makeSpectrumProfile: makeSpectrumProfile,
      spectralEvidence: spectralEvidence,
      refinePitchWithSpectrum: refinePitchWithSpectrum,
      analyzePitchFrame: analyzePitchFrameForTest,
      samePitchClassAcrossOctave: samePitchClassAcrossOctave
    }
  };
})(typeof window !== "undefined" ? window : this);
