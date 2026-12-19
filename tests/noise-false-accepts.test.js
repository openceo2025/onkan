"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("../scripts/run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");
const fixture = require("./fixtures/pitch/noise-false-accepts.js");

const DIR = path.join(__dirname, "fixtures", "pitch");

const audio = new Map();
for (const device of fixture.devices) {
  audio.set(device.label, decodeWav(fs.readFileSync(path.join(DIR, device.file))));
}

/** 1 箇所ぶんを流し、受理音域の音名が付いた答えが出たかどうかを返す。 */
function answers(deviceLabel, item, options) {
  const decoded = audio.get(deviceLabel);
  const from = item.index * fixture.clip_samples;
  const clip = decoded.samples.subarray(from, from + fixture.clip_samples);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: decoded.sampleRate,
    twoStage: true,
    emitObservations: false,
    calibrationMs: 0,
    onEvent: (event) => events.push(event)
  });
  const chunk = 4096;
  for (let offset = 0; offset < clip.length; offset += chunk) {
    processor.pushSamples(clip.subarray(offset, Math.min(offset + chunk, clip.length)), offset);
  }
  processor.flush();
  return events.filter((e) => e.type === "pitch" && e.rawNote && !e.rejectReason)
    .filter((e) => {
      const midi = core.noteToMidi(e.rawNote);
      return midi >= core.TARGET_MIN_MIDI && midi <= core.TARGET_MAX_MIDI;
    });
}

function countAccepted(options) {
  let n = 0;
  for (const device of fixture.devices) {
    for (const item of device.items) n += answers(device.label, item, options).length ? 1 : 0;
  }
  return n;
}

test("household noise does not produce answers the student never played", () => {
  // 自宅の生活雑音 6.2 分 × 2 台を流したときの実測は、受理音域の答えが 5.92 回/分。
  // 何も弾いていないのだから正解は 0 である。KPI は 0.05 回/分（PITCH_EVAL_PLAN 7）。
  //
  // ここに集めてあるのは、受理条件を外すと必ず答えが出てしまう 24 箇所である。
  // 音高の安定を条件へ入れたことで、そのうち通るのは一部だけになった。
  const total = fixture.devices.reduce((sum, d) => sum + d.items.length, 0);
  const accepted = countAccepted();
  assert.ok(
    accepted <= 8,
    `noise must stay rejected: ${accepted} of ${total} clips produced an answer`
  );
});

test("the noise fixture still bites when the stability requirement is removed", () => {
  // 材料が易しくなっていないことの確認。条件を外せば必ず答えが出る箇所を
  // 集めてあるので、外したときに通る数は明確に増えなければならない。
  // ここが増えなくなったら、この材料はもう境界を突いていない。
  const guarded = countAccepted();
  const unguarded = countAccepted({ pitchStabilitySpanMs: 0 });
  assert.ok(
    unguarded > guarded,
    `the fixture must remain sensitive: guarded=${guarded} unguarded=${unguarded}`
  );
});
