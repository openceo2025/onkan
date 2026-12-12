"use strict";

// T-606 手順1: オクターブ誤検出を再現する決定的 fixture。
//
// この module の役割は「失敗を固定すること」だけである。判定ロジックは持たない。
// ここに置くのは音の作り方（倍音構成とマイク応答）と、その音を鳴らした事実だけ。
// expectedNote は描画パラメータそのものであり、検出器の出力から作らない。
//
// ---- なぜ合成音源なのか ----
//
// T-606 手順1は「合成でしか再現しない場合はその事実を記録する」と定めている。
// 現時点で許諾済みの外部コーパス runner は未実装 (T-604 の残作業) なので、
// この corpus は 100% 合成である。実音源での再現確認は T-604 の runner 到着後、
// ユーザー実機での確認は T-609 で行う。合成で通ったことを実機の合格として扱わない。
//
// ---- 再現した機構 ----
//
// 誤検出の引き金は「基音が弱いこと」そのものではない。
// strings_weak_f0 は基音が -10dB でも正しく検出される。奇数次倍音が強いからである。
// 落ちるのは【偶数次に対して奇数次倍音が弱い】音色であり、
// このとき真の f0 が spectralEvidence() の evenOnlyPenalty で減点され、
// 2f0 側が「素直な倍音列」に見えて勝つ。
//
// ---- 意図的に corpus へ入れなかったもの ----
//
// 4' ランク単独のオルガン登録 (2f0 の倍音列しか持たない音) は除外した。
// これは実際に 1 オクターブ上が鳴っている音であり、f0 を正解と主張すると
// 実在しない失敗を捏造することになる。手順1の禁止事項に該当する。

const { noteToFrequency, renderNotes, SAMPLE_RATE } = require("../../helpers/tone.js");

// pitch-lab の上行シーケンスと同じ音域 (C4-E5)。語彙を分けると比較できなくなる。
const TARGET_NOTES = [
  "C4", "C#4", "D4", "D#4", "E4", "F4", "F#4", "G4",
  "G#4", "A4", "A#4", "B4", "C5", "C#5", "D5", "D#5", "E5"
];

/**
 * 8' (f0) と 4' (2f0) のドローバーを加算してオルガンの倍音列を作る。
 * 各ランクは 1/n の倍音列を持つので、8' が鳴っていれば奇数次も必ず存在する。
 * 「基音が弱いだけ」と「奇数次が無い」を分離するために、手打ちの係数ではなく
 * ランク合成で作る。
 */
function drawbars(eightFt, fourFt, partials = 8) {
  const amps = new Array(partials).fill(0);
  for (let n = 1; n <= partials; n += 1) {
    amps[n - 1] += eightFt / n;
    if (2 * n <= partials) amps[2 * n - 1] += fourFt / n;
  }
  const peak = Math.max.apply(Math, amps);
  return amps.map((a) => a / peak);
}

/**
 * 1次ハイパスの縦続。小型スピーカと端末マイクの低域落ちを模す。
 * 電子ピアノをスマホで録るとき、基音は音源側ではなく経路側でも痩せる。
 */
function applyLowEndRolloff(pcm, cutoffHz, stages = 2, sampleRate = SAMPLE_RATE) {
  let out = pcm;
  for (let stage = 0; stage < stages; stage += 1) {
    const rc = 1 / (2 * Math.PI * cutoffHz);
    const dt = 1 / sampleRate;
    const a = rc / (rc + dt);
    const next = new Float32Array(out.length);
    let prevIn = 0;
    let prevOut = 0;
    for (let i = 0; i < out.length; i += 1) {
      const x = out[i];
      const y = a * (prevOut + x - prevIn);
      next[i] = y;
      prevIn = x;
      prevOut = y;
    }
    out = next;
  }
  return out;
}

// 各音色は「電子ピアノで選べる音色」に対応させる。名前を実機の音色名に寄せておくと、
// T-609 で落ちた音色をそのまま corpus へ足せる。
const TIMBRES = [
  {
    id: "acoustic_piano",
    label: "アコースティックピアノ (対照群)",
    harmonics: [1, 0.55, 0.32, 0.20, 0.12],
    rolloffHz: 0,
    // 基音が最強。ここが落ちたら T-606 以前の退行である。
    control: true
  },
  {
    id: "strings_weak_f0",
    label: "ストリングス: 基音 -10dB だが奇数次が強い (対照群)",
    harmonics: [0.30, 1.0, 0.85, 0.60, 0.45, 0.32, 0.24],
    rolloffHz: 0,
    // 「基音が弱いと落ちる」という素朴な仮説の反証。現状でも正解する。
    control: true
  },
  {
    id: "organ_8ft_4ft_balanced",
    label: "オルガン: 8'=1.0 / 4'=0.6 (対照群)",
    harmonics: drawbars(1.0, 0.6),
    rolloffHz: 0,
    control: true
  },
  {
    id: "organ_4ft_dominant",
    label: "オルガン: 8'=0.5 / 4'=1.0",
    harmonics: drawbars(0.5, 1.0),
    rolloffHz: 0,
    control: false
  },
  {
    id: "epiano_weak_f0",
    label: "エレピ: 基音 -14dB / 奇数次も弱い",
    harmonics: [0.20, 1.0, 0.30, 0.18, 0.10],
    rolloffHz: 0,
    control: false
  },
  {
    id: "epiano_weak_f0_mic_rolloff",
    label: "エレピ: 基音 -14dB + マイク低域落ち 500Hz",
    harmonics: [0.20, 1.0, 0.30, 0.18, 0.10],
    rolloffHz: 500,
    control: false
  }
];

// 打鍵条件は全ケース共通で固定する。ここを case ごとに変えると、
// 誤検出が音色由来なのか長さ・減衰由来なのか切り分けられなくなる。
const STRIKE = {
  startMs: 300,
  durationMs: 800,
  decayMs: 1200,
  amplitude: 0.22
};

/** 1 ケース分の PCM を作る。決定的であり、呼ぶたびに同じ配列になる。 */
function renderCase(timbre, note, sampleRate = SAMPLE_RATE) {
  const pcm = renderNotes(
    [{
      startMs: STRIKE.startMs,
      durationMs: STRIKE.durationMs,
      decayMs: STRIKE.decayMs,
      amplitude: STRIKE.amplitude,
      frequency: noteToFrequency(note),
      harmonics: timbre.harmonics
    }],
    { sampleRate }
  );
  return timbre.rolloffHz
    ? applyLowEndRolloff(pcm, timbre.rolloffHz, 2, sampleRate)
    : pcm;
}

/** corpus 全件。timbre x note の直積で、順序も固定。 */
function listCases() {
  const cases = [];
  for (const timbre of TIMBRES) {
    for (const note of TARGET_NOTES) {
      cases.push({
        id: `${timbre.id}/${note}`,
        timbreId: timbre.id,
        label: timbre.label,
        control: timbre.control,
        note: note,
        timbre: timbre
      });
    }
  }
  return cases;
}

module.exports = {
  TARGET_NOTES,
  TIMBRES,
  STRIKE,
  drawbars,
  applyLowEndRolloff,
  renderCase,
  listCases
};
