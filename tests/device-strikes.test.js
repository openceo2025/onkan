"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const { decodeWav } = require("../scripts/run_pitch_corpus.js");
const core = require("../pitch-lab/core.js");
const fixture = require("./fixtures/pitch/device-strikes.js");

const DIR = path.join(__dirname, "fixtures", "pitch");

// 端末ごとの連結 WAV を 1 度だけ読み、切り出しは index から行う。
const audio = new Map();
for (const device of fixture.devices) {
  audio.set(device.label, decodeWav(fs.readFileSync(path.join(DIR, device.file))));
}

/**
 * 1 打鍵ぶんを二段階の processor へ流し、terminal pitch を返す。
 *
 * calibrationMs を 0 にするのは、この抜粋が「すでに動いているセッションの途中の
 * 一打鍵」だからである。静音校正はマイク開始時に一度済んでいる前提で、
 * 基準レベルは抜粋自身が持つ実際の前置き 300ms から取らせる。
 * 外部コーパスのように合成雑音を継ぐと、実室内雑音との段差で attack が誤発火する。
 */
function detect(deviceLabel, item) {
  const decoded = audio.get(deviceLabel);
  const from = item.index * fixture.clip_samples;
  const clip = decoded.samples.subarray(from, from + fixture.clip_samples);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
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

  // 抜粋の先頭では、切り出しの段差で attack がもう一つ立つことがある。
  // 単純に最初の pitch を採ると、その空振りのタイムアウトを読んでしまう。
  // 実際の打鍵位置はマニフェストが持っているので、そこに最も近いものを選ぶ。
  const wantMs = (item.attack_offset_samples / decoded.sampleRate) * 1000;
  const pitches = events.filter((e) => e.type === "pitch");
  let best = null;
  let bestDelta = Infinity;
  for (const pitch of pitches) {
    const delta = Math.abs(pitch.attack_timestamp_ms - wantMs);
    if (delta < bestDelta) {
      bestDelta = delta;
      best = pitch;
    }
  }
  return bestDelta <= 120 ? best : null;
}

test("the fixture carries every semitone of the lesson range on all three devices", () => {
  // 一部の音や一部の端末しか無いフィクスチャは、退行を見逃す穴になる。
  assert.equal(fixture.devices.length, 3);
  const expected = Array.from({ length: 17 }, (_, i) => OnkanPitchEngine.midiToName(60 + i));
  for (const device of fixture.devices) {
    assert.deepEqual(device.items.map((x) => x.note), expected, device.label);
  }
});

test("real recorded strikes resolve to the note all three devices heard", () => {
  // ラベルは「3 台が独立に同じ音名を出した」という事実そのもので、
  // 出題列にも打鍵ミスにも依存しない。
  //
  // このテストが守る範囲を実測してあるので、過信しないこと。
  // 収録は 1m・椅子・grand piano 1 という素直な条件で、判定はどれも余裕をもって
  // 当たっている。わざと壊して確かめた結果は次のとおり。
  //
  //   捕まえた: 判定の締切を 250→90ms、解析下限を 400Hz へ
  //   素通り:   オクターブ証拠の無効化、1 窓目の即時受理の復活、
  //             周期プローブの縮小、倍音下方の許容の緩和、ハイパス 90→300Hz、
  //             窓の一致要求 2→6
  //
  // つまりこれは「配管・音域・時間枠が壊れていないか」の実音での目視確認であって、
  // 係数の退行を守るものではない。係数を触るときの守りには、境界に近い実音、
  // すなわち難しい条件 (0.5m/2m、弱音・強音、生活音あり) で同時収録した材料が要る。
  const failures = [];
  const octaveErrors = [];
  for (const device of fixture.devices) {
    for (const item of device.items) {
      const pitch = detect(device.label, item);
      const note = pitch ? pitch.rawNote : null;
      if (note === item.note) continue;
      const entry = `${device.label}/${item.note} -> ${note || "no_output"}`;
      failures.push(entry);
      if (note && core.classifyDetection(item.note, { raw_note: note, raw_midi: core.noteToMidi(note), raw_in_target_range: true }) === "octave_error") {
        octaveErrors.push(entry);
      }
    }
  }
  assert.deepEqual(octaveErrors, [], "octave errors on real recordings must stay at zero");

  // 既知の取りこぼし。音高の安定を受理条件へ入れた結果、この 1 件だけが
  // 締切まで確証を得られず「判らない」へ倒れるようになった。意図した取引である。
  //
  //   生活雑音 6.2 分 × 2 台での誤受理  5.92 回/分 → 0.97 回/分
  //   オクターブ往復 295 打鍵の正答     34.58% → 34.24%（ほぼ無傷）
  //   同 オクターブ誤り                94 件 → 89 件
  //
  // 減ったのは誤答であって正答ではない。当てずっぽうを出すより「判らない」を
  // 返す方が、読譜の練習では正しい。ここへ 2 件目が増えたら取引が割に合って
  // いないので、そのときは受理条件を見直すこと。
  const known = ["R5G/D#4 -> no_output"];
  assert.deepEqual(failures, known, "only the known casualty may fail to resolve");
});
