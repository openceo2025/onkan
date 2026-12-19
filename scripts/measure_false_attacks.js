"use strict";

/**
 * 意図発音の無い録音の attack を数え、2台以上の同時録音なら内訳まで出す。
 *
 * PITCH_EVAL_PLAN 5章で実機の false attack に要求している出し方である。
 * 件数だけでは「部屋で鳴った音」と「端末側の現象」を区別できず、
 * 前者は仕様どおりの動作なので、合わせて出さないと数字が意味を持たない。
 *
 *   node scripts/measure_false_attacks.js <wav> [<wav> ...]
 *
 * 1本だけなら件数と毎分の率、2本以上なら1本目を軸に corroborated / device_only を出す。
 * 端末の録音開始はそろっていないので、ずれは一致数が最大になる位置から求める。
 */

const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("./run_pitch_corpus.js");

const T = OnkanPitchEngine.__test;
const MATCH_TOLERANCE_MS = 60;
const SEARCH_MS = 12000;
const SEARCH_STEP_MS = 5;

/**
 * attack だけを取り出す。第2段を通さないのは速さのためだけで、
 * createProcessor と同じ filter -> createAttackDetector の並びを再現している。
 */
function attackTimes(samples, sampleRate, overrides) {
  const opts = OnkanPitchEngine.getDefaults();
  Object.assign(opts, overrides || {});
  const filter = T.createFilterChain(opts, sampleRate);
  const detector = T.createAttackDetector(opts, sampleRate);
  const out = [];
  for (let i = 0; i < samples.length; i += 1) {
    const attack = detector.pushSample(filter.processSample(samples[i]), samples[i]);
    if (attack) out.push(attack.timeMs);
  }
  return out;
}

function matchCount(a, b, offsetMs) {
  let n = 0;
  for (const t of a) {
    if (b.some((u) => Math.abs(u - (t + offsetMs)) <= MATCH_TOLERANCE_MS)) n += 1;
  }
  return n;
}

/** 一致が最大になるずれと、そこから離れた位置での平均（偶然の水準）。 */
function bestOffset(a, b) {
  let best = { offsetMs: 0, matched: -1 };
  for (let offset = -SEARCH_MS; offset <= SEARCH_MS; offset += SEARCH_STEP_MS) {
    const n = matchCount(a, b, offset);
    if (n > best.matched) best = { offsetMs: offset, matched: n };
  }
  let sum = 0;
  let count = 0;
  for (let offset = -SEARCH_MS; offset <= SEARCH_MS; offset += SEARCH_STEP_MS) {
    if (Math.abs(offset - best.offsetMs) < 2000) continue;
    sum += matchCount(a, b, offset); count += 1;
  }
  return { ...best, chance: count ? sum / count : 0 };
}

function main(argv) {
  if (!argv.length) {
    process.stderr.write("usage: node scripts/measure_false_attacks.js <wav> [<wav> ...]\n");
    return 2;
  }

  const takes = argv.map((file) => {
    const decoded = decodeWav(fs.readFileSync(path.resolve(file)));
    const times = attackTimes(decoded.samples, decoded.sampleRate);
    return {
      label: path.basename(file),
      minutes: decoded.samples.length / decoded.sampleRate / 60,
      times
    };
  });

  for (const take of takes) {
    process.stdout.write(
      `${take.label}  ${take.times.length} 件 / ${take.minutes.toFixed(2)} 分 = ` +
      `${(take.times.length / take.minutes).toFixed(2)} 回/分\n`
    );
  }
  if (takes.length < 2) {
    process.stdout.write("同じ部屋の同時録音が2本以上あれば内訳が出せる。\n");
    return 0;
  }

  const witness = takes[0];
  process.stdout.write(`\n軸: ${witness.label}\n`);
  for (let i = 1; i < takes.length; i += 1) {
    const subject = takes[i];
    const offset = bestOffset(witness.times, subject.times);
    const shifted = witness.times.map((t) => t + offset.offsetMs);
    const corroborated = subject.times.filter(
      (u) => shifted.some((t) => Math.abs(t - u) <= MATCH_TOLERANCE_MS)).length;
    const deviceOnly = subject.times.length - corroborated;
    const credible = offset.matched >= offset.chance * 3;
    process.stdout.write(
      `  ${subject.label}\n` +
      `    ずれ ${offset.offsetMs}ms  軸の一致 ${offset.matched}/${witness.times.length}` +
      `  偶然の水準 ${offset.chance.toFixed(1)}${credible ? "" : "  ← 山が立っていない。同時録音ではない可能性"}\n` +
      `    corroborated ${corroborated} 件 (${(corroborated / subject.minutes).toFixed(2)} 回/分) = 部屋で鳴った音\n` +
      `    device_only  ${deviceOnly} 件 (${(deviceOnly / subject.minutes).toFixed(2)} 回/分) = この端末だけの現象\n`
    );
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { attackTimes, bestOffset, MATCH_TOLERANCE_MS };
