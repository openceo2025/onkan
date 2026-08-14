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
    rmsAbsoluteMin: 0.0015,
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
    // 1窓目でも明らかに差が付いている場合だけ即時受理する。
    // 通常の identity gate より厳しいので、受理範囲は広がらず確定時刻だけ早くなる。
    pitchFastAcceptMargin: 0.12,
    pitchFastAcceptOctaveMargin: 0.18,

    // --- T-608: timbre profile が動かしてよい唯一の候補採点パラメータ ---
    // 倍音を探す幅の倍率。1 は従来と完全に同じで、profile を当てない限り変わらない。
    // 許容範囲は docs/PITCH_CALIBRATION_SPEC.md 8 章の 0.85〜1.25。
    // 倍音の位置・音名・受理音域はここでも動かさない。
    harmonicToleranceScale: 1.0,

    // 診断用の候補内訳を frame へ載せる。lab 用であり、判定結果は変えない。
    diagnostics: false
  };

  var PARTIALS = [1, 2, 3, 4, 5, 6, 7];
  var PARTIAL_WEIGHTS = [1.0, 0.82, 0.68, 0.48, 0.40, 0.30, 0.24];
  var SPECTRUM_MIN_HZ = 80;
  var SPECTRUM_MAX_HZ = 3200;
  var HARMONIC_MAX_HZ = 3000;
  var BYTE_MIN_DB = -100;
  var BYTE_MAX_DB = -30;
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

  function copyOptions(options) {
    var result = {};
    var key;
    for (key in DEFAULTS) {
      if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) result[key] = DEFAULTS[key];
    }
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
    var snapshot = pool.slice();
    for (i = 0; i < snapshot.length; i += 1) {
      var down = snapshot[i].frequency / 2;
      var up = snapshot[i].frequency * 2;
      if (down >= opts.minFrequencyHz) {
        addCandidate(pool, down, nsdfSupportAtFrequency(nsdfPitch, down), false, "octave-probe");
      }
      if (up <= opts.maxFrequencyHz) {
        addCandidate(pool, up, nsdfSupportAtFrequency(nsdfPitch, up), false, "octave-probe");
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

  function refinePitchWithSpectrum(nsdfPitch, specData, specBinHz, options, spectrumFormat) {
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
    function evaluateWindow(timeBuf, sampleRate, spectrum) {
      var pitch = detectPitchNsdf(timeBuf, sampleRate, opts.minFrequencyHz, opts.maxFrequencyHz, opts, analysisScratch);
      if (!pitch) return null;
      var spec = typeof spectrum === "function" ? spectrum() : null;
      return spec
        ? refinePitchWithSpectrum(pitch, spec.data, spec.binHz, opts, spec.format)
        : refinePitchWithSpectrum(pitch, null, 0, opts, null);
    }

    function processFrame(input) {
      var timeBuf = input.timeBuf;
      var sampleRate = input.sampleRate;
      var nowMs = typeof input.nowMs === "number" ? input.nowMs : Date.now();
      if (!sm.calibrationStartMs) sm.calibrationStartMs = nowMs;
      var stats = computeFrameStats(timeBuf);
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
      for (var i = 0; i < count; i += 1) {
        var v = ring[i];
        sum += v * v;
        var a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        if (a >= 0.985) clipped += 1;
      }
      var rms = count ? Math.sqrt(sum / count) : 0;
      return {
        rms: rms,
        peak: peak,
        clippingRatio: count ? clipped / count : 0,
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
    function pushSample(value) {
      ring[writeIndex] = isFinite(value) ? value : 0;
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
          level.rms >= opts.rmsAbsoluteMin) {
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
            fluxDb: fluxDb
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
    var opts = copyOptions(options);
    var sampleRate = options.sampleRate;
    if (!(sampleRate > 0) || !isFinite(sampleRate)) {
      throw new Error("sampleRate must be a positive number");
    }
    var emit = typeof options.onEvent === "function" ? options.onEvent : function () {};
    var twoStage = !!options.twoStage;
    var emitObservations = options.emitObservations !== false;

    var frameSize = opts.pitchFftSize | 0;
    var observationHop = Math.max(1, opts.processorHopSamples | 0);
    var pitchWindowHop = Math.max(1, opts.pitchWindowHopSamples | 0);
    var deadlineSamples = Math.max(1, Math.ceil(sampleRate * (opts.pitchDecisionDeadlineMs / 1000)));

    var filter = createFilterChain(opts, sampleRate);
    var spectrumAnalyzer = createSpectrumAnalyzer(frameSize, sampleRate);
    var attackDetector = twoStage ? createAttackDetector(opts, sampleRate) : null;
    var attackHop = attackDetector ? attackDetector.hopSamples : observationHop;

    var historySize = frameSize + deadlineSamples + 2 * observationHop + 2 * attackHop;
    var history = new Float32Array(historySize);
    var written = 0;
    var observationBuf = new Float32Array(frameSize);
    var pitchBuf = new Float32Array(frameSize);

    var pending = [];
    var nextAttackId = 1;
    var lastObservationIndex = 0;
    // canonical pitch から legacy noteon / retrigger を一度だけ派生させるための保持音。
    var canonicalHeldRawMidi = null;

    function msAt(sampleIndex) {
      return (sampleIndex / sampleRate) * 1000;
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
    }

    var tracker = createTracker(opts, handleLegacyEvent);

    function runObservation(endIndex) {
      lastObservationIndex = endIndex;
      copyWindow(endIndex, observationBuf);
      var frame = tracker.processFrame({
        timeBuf: observationBuf,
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
      var record = {
        attackId: nextAttackId,
        sampleIndex: attack.sampleIndex,
        timeMs: attack.timeMs,
        clipping: attack.clippingRatio >= opts.clippingRatioWarn,
        deadlineIndex: attack.sampleIndex + deadlineSamples,
        nextWindowEnd: attack.sampleIndex + frameSize,
        agreeMidi: null,
        agreeCount: 0,
        windows: 0,
        resolved: false
      };
      nextAttackId += 1;
      pending.push(record);
      emit({
        type: "attack",
        attack_id: record.attackId,
        sample_index: attack.sampleIndex,
        timestamp_ms: attack.timeMs,
        rms: attack.rms,
        peak: attack.peak,
        levelDb: attack.levelDb,
        baselineDb: attack.baselineDb,
        riseDb: attack.riseDb,
        fluxDb: attack.fluxDb,
        clipping: record.clipping,
        clippingRatio: attack.clippingRatio,
        pitchDeadlineMs: opts.pitchDecisionDeadlineMs
      });
    }

    function finishPending(record, status, rejectReason, endIndex, pitch, resolved, stats) {
      record.resolved = true;
      var timestampMs = msAt(endIndex);
      var trackerStatus = tracker.getStatus();
      var legacyType = null;
      if (status === "resolved" && resolved) {
        legacyType = canonicalHeldRawMidi === resolved.rawMidi ? "retrigger" : "noteon";
        canonicalHeldRawMidi = resolved.rawMidi;
      }
      emit({
        type: "pitch",
        attack_id: record.attackId,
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

    function evaluatePendingWindow(record, endIndex) {
      record.windows += 1;
      copyWindow(endIndex, pitchBuf);
      var stats = computeFrameStats(pitchBuf);
      // クリッピングした発音は音名の証拠にならない。ここで確定させて回答へ渡さない。
      if (record.clipping || stats.clippingRatio >= opts.clippingRatioWarn) {
        finishPending(record, "rejected", "clipped", endIndex, null, null, stats);
        return;
      }
      var pitch = tracker.evaluateWindow(pitchBuf, sampleRate, spectrumFor(pitchBuf));
      var resolved = pitch ? tracker.resolveNote(pitch.frequency) : null;
      var startGate = tracker.getStatus().startGate;
      if (!pitch || !resolved || stats.rms < startGate || !tracker.identityPasses(pitch, true)) {
        record.agreeMidi = null;
        record.agreeCount = 0;
        return;
      }
      // 1 窓目でも明らかに差が付いているときだけ即時受理する。
      // 受理条件は通常の identity gate より厳しいので、受理範囲は広がらず確定時刻だけ早くなる。
      if (pitch.margin >= opts.pitchFastAcceptMargin && pitch.octaveMargin >= opts.pitchFastAcceptOctaveMargin) {
        finishPending(record, "resolved", null, endIndex, pitch, resolved, stats);
        return;
      }
      if (record.agreeMidi === resolved.rawMidi) record.agreeCount += 1;
      else {
        record.agreeMidi = resolved.rawMidi;
        record.agreeCount = 1;
      }
      if (record.agreeCount >= opts.pitchAgreementWindows) {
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
        history[written % historySize] = y;
        written += 1;

        if (attackDetector) {
          var attack = attackDetector.pushSample(y);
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
    var opts = copyOptions(options);
    options = options || {};
    var audioContext = options.audioContext;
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
    getDefaults: function () { return copyOptions({}); },
    midiToName: midiToName,
    frequencyToMidi: frequencyToMidi,
    __test: {
      defaults: DEFAULTS,
      createTracker: createTracker,
      createAttackDetector: createAttackDetector,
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
