"use strict";

/*
 * T-607: 雑音・減衰・連打シーンの採点。
 *
 * tests/noise.test.js と scripts/generate_pitch_eval_report.js が同じ数え方を使うための共有実装。
 * 期待音は createProcessor へ渡さない。ここで PCM を流し終えたあとに突き合わせるだけである。
 *
 * 数え方は完成計画 第9章に合わせる。
 *  - false attack   : 意図発音が無いのに出た attack。分あたりで数える。
 *  - false accepted : 意図発音が無いのに回答へ渡りうる pitch。分あたりで数える。
 *  - no-output      : 意図発音のうち terminal が resolved にならなかったもの。
 *  - duplicate      : 1 つの意図発音に 2 件目以降の accepted が付いたもの。
 */

const { OnkanPitchEngine } = require("../../pitch-engine.js");
const { renderScene, listScenes } = require("../fixtures/pitch/noise-cases.js");

// 打鍵位置に対する attack の対応窓。前側は attack が onset より早く出ることはない前提で狭く、
// 後側は terminal 確定ではなく attack 検出そのものの遅れだけを許す。
const MATCH_BEFORE_MS = 25;
const MATCH_AFTER_MS = 90;

/**
 * 回答へ渡りうる pitch かどうか。detector.js の isAnswerable と同じ条件を PCM 側で見る。
 * クリッピング、受理音域外、未確定はここで落ちる。
 */
function isAnswerablePitch(event) {
  return event.status === "resolved" &&
    !!event.effectiveInTargetRange &&
    !event.clipping;
}

function runScene(sceneId, sampleRate, engineOptions) {
  const scene = renderScene(sceneId, sampleRate);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate,
    twoStage: true,
    // 観測フレームは状態機械と noise floor を進めるために必要だが、
    // ここで数えるのは canonical な attack / pitch だけなので配信はしない。
    emitObservations: false,
    onEvent: (event) => events.push(event),
    ...(engineOptions || {})
  });
  processor.pushSamples(scene.pcm, 0);
  processor.flush();

  const attacks = events.filter((event) => event.type === "attack");
  const terminals = events.filter((event) => event.type === "pitch");
  const calibrations = events.filter((event) => event.type === "calibration");
  const terminalByAttack = new Map(terminals.map((event) => [event.attack_id, event]));

  // 各 attack を、対応窓に入る意図発音のうち最も近いものへ割り当てる。
  const assigned = scene.intended.map(() => []);
  const unmatched = [];
  for (const attack of attacks) {
    let best = -1;
    let bestDistance = Infinity;
    for (let i = 0; i < scene.intended.length; i += 1) {
      const delta = attack.timestamp_ms - scene.intended[i].startMs;
      if (delta < -MATCH_BEFORE_MS || delta > MATCH_AFTER_MS) continue;
      if (Math.abs(delta) < bestDistance) {
        bestDistance = Math.abs(delta);
        best = i;
      }
    }
    if (best < 0) unmatched.push(attack);
    else assigned[best].push(attack);
  }

  const notes = scene.intended.map((intended, index) => {
    const list = assigned[index];
    const accepted = list
      .map((attack) => terminalByAttack.get(attack.attack_id))
      .filter((terminal) => terminal && isAnswerablePitch(terminal));
    const first = accepted[0] || null;
    return {
      intended,
      attacks: list.length,
      attackErrorMs: list.length ? list[0].timestamp_ms - intended.startMs : null,
      accepted: accepted.length,
      duplicate: Math.max(0, accepted.length - 1),
      detected: !!first,
      exact: !!first && first.rawMidi === intended.midi,
      octaveError: !!first && first.rawMidi !== intended.midi &&
        Math.abs(first.rawMidi - intended.midi) % 12 === 0,
      otherError: !!first && first.rawMidi !== intended.midi &&
        Math.abs(first.rawMidi - intended.midi) % 12 !== 0,
      latencyMs: first ? first.latencyMs : null
    };
  });

  const falseAttacks = unmatched.length;
  const falseAccepted = unmatched
    .map((attack) => terminalByAttack.get(attack.attack_id))
    .filter((terminal) => terminal && isAnswerablePitch(terminal)).length;
  const falseResolvedAnyRange = unmatched
    .map((attack) => terminalByAttack.get(attack.attack_id))
    .filter((terminal) => terminal && terminal.status === "resolved").length;

  const minutes = scene.durationMs / 60000;
  const attackErrors = notes
    .filter((note) => note.attackErrorMs !== null)
    .map((note) => Math.abs(note.attackErrorMs));

  return {
    id: scene.id,
    label: scene.label,
    kind: scene.kind,
    gatesFalseAttack: scene.gatesFalseAttack,
    surgeAtMs: scene.surgeAtMs,
    sampleRate,
    durationMs: scene.durationMs,
    minutes,
    intended: scene.intended.length,
    attacks: attacks.length,
    terminals: terminals.length,
    orphanedAttacks: attacks.filter((attack) => !terminalByAttack.has(attack.attack_id)).length,
    detected: notes.filter((note) => note.detected).length,
    exact: notes.filter((note) => note.exact).length,
    octaveErrors: notes.filter((note) => note.octaveError).length,
    otherErrors: notes.filter((note) => note.otherError).length,
    noOutput: notes.filter((note) => !note.detected).length,
    duplicates: notes.reduce((sum, note) => sum + note.duplicate, 0),
    missedAttacks: notes.filter((note) => note.attacks === 0).length,
    maxAttackErrorMs: attackErrors.length ? Math.max(...attackErrors) : null,
    falseAttacks,
    falseAccepted,
    falseResolvedAnyRange,
    falseAttacksPerMinute: falseAttacks / minutes,
    falseAcceptedPerMinute: falseAccepted / minutes,
    calibrations,
    notes,
    events
  };
}

/**
 * 各打鍵が、その直前に鳴っている残響に対して何 dB 上に出ているかを測る。
 *
 * これは検出器の性能ではなく fixture の性質である。連打が取れないときに
 * 閾値ではなく fixture を緩めて通す、という逃げ道を塞ぐために測る。
 * 使う窓長・hop・filter は attack 段と同じものにそろえる。
 */
function measureStrikeContrastDb(sceneId, sampleRate) {
  const scene = renderScene(sceneId, sampleRate);
  const opts = OnkanPitchEngine.getDefaults();
  const filter = OnkanPitchEngine.__test.createFilterChain(opts, sampleRate);
  const windowSamples = opts.attackWindowSamples;
  const hop = opts.attackHopSamples;
  const ring = new Float32Array(windowSamples);
  const levels = [];
  let writeIndex = 0;
  let filled = 0;
  for (let i = 0; i < scene.pcm.length; i += 1) {
    ring[writeIndex] = filter.processSample(scene.pcm[i]);
    writeIndex = (writeIndex + 1) % windowSamples;
    if (filled < windowSamples) filled += 1;
    if ((i + 1) % hop !== 0) continue;
    let sum = 0;
    for (let k = 0; k < filled; k += 1) sum += ring[k] * ring[k];
    const rms = Math.sqrt(sum / filled);
    levels.push({
      ms: ((i + 1) / sampleRate) * 1000,
      db: rms > 1e-7 ? 20 * Math.log10(rms) : -140
    });
  }
  // 最初の打鍵より前の定常レベル。シーンの環境音そのもの。
  const firstStrikeMs = scene.intended.length ? scene.intended[0].startMs : Infinity;
  const ambientLevels = levels.filter((level) => level.ms > 200 && level.ms < firstStrikeMs - 100);
  const ambientDb = ambientLevels.length
    ? ambientLevels.reduce((sum, level) => sum + level.db, 0) / ambientLevels.length
    : -140;

  return scene.intended.map((intended) => {
    let before = -140;
    let peak = -140;
    for (const level of levels) {
      if (level.ms <= intended.startMs) before = level.db;
      // 打鍵から 45ms 以内のピーク。attack 確認窓 (30ms) を含む範囲。
      if (level.ms > intended.startMs && level.ms <= intended.startMs + 45) {
        peak = Math.max(peak, level.db);
      }
    }
    return {
      startMs: intended.startMs,
      ambientDb,
      beforeDb: before,
      peakDb: peak,
      contrastDb: peak - before,
      // 直前の残響が環境音より何 dB 上に残っているか。連打の難しさはここで決まる。
      tailAboveAmbientDb: before - ambientDb
    };
  });
}

/** 同じシーンを 44.1k と 48k の両方で流す。 */
function runSceneBothRates(sceneId, engineOptions) {
  return [44100, 48000].map((rate) => runScene(sceneId, rate, engineOptions));
}

/** kind ごとにシーン ID を取り出す。 */
function sceneIds(kind) {
  return listScenes()
    .filter((scene) => (kind ? scene.kind === kind : true))
    .map((scene) => scene.id);
}

module.exports = {
  runScene,
  runSceneBothRates,
  sceneIds,
  isAnswerablePitch,
  measureStrikeContrastDb,
  MATCH_BEFORE_MS,
  MATCH_AFTER_MS
};
