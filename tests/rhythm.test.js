"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const score = import("../ui/rhythm-score.js");
const audio = import("../ui/rhythm-audio.js");
const { buildRhythmPreview } = require("../scripts/build_rhythm_preview.js");

test("the original tracks have unique input keys, a one-beat call and a non-overlapping hit window", async () => {
  const { TRACKS, composeRound } = await score;
  for (const track of TRACKS.filter((t) => t.original)) for (const speed of [1, 0.8]) {
    const round = composeRound(track.id, speed);
    assert.equal(new Set(round.pitches.map((p) => p.code)).size, track.keys);
    assert.equal(round.bpm, Math.round(track.bpm * speed));
    assert.equal(round.chart.length, track.id === "dawn" ? 16 : 24);
    for (const [i, cue] of round.chart.entries()) {
      assert.equal(cue.index, i);
      assert.ok(round.pitches.some((p) => p.note === cue.note));
      assert.ok(Math.abs(cue.hit - cue.call - round.secondsPerBeat) < 1e-9);
      assert.ok(cue.call > 1 && cue.hit + 0.195 < round.duration);
      if (i > 0) assert.ok(cue.call > round.chart[i - 1].hit + 0.195);
    }
  }
  assert.throws(() => composeRound("unknown"), RangeError);
  assert.throws(() => composeRound("dawn", 2), RangeError);
});

test("timing is graded against the sound clock, with explicit early and late edges", async () => {
  const { composeRound, createJudge } = await score;
  const round = composeRound("dawn");
  for (const [dt, kind] of [[-0.196, null], [-0.195, "catch"], [-0.125, "great"], [-0.065, "perfect"], [0, "perfect"], [0.065, "perfect"], [0.125, "great"], [0.195, "catch"], [0.196, null]]) {
    const judge = createJudge(round);
    const cue = round.chart[0];
    const outcome = judge.strike(cue.note, cue.hit + dt);
    assert.equal(outcome.row?.kind || null, kind);
    assert.equal(judge.index, dt < -0.195 ? 0 : 1);
    assert.equal(outcome.elapsed.length, dt > 0.195 ? 1 : 0);
  }
});

test("the first strike consumes the cue, a wrong pitch differs from a skip, and a tab still has no grade until a round", async () => {
  const { composeRound, createJudge } = await score;
  const round = composeRound("dawn");
  const judge = createJudge(round);
  const [a, b, c, d] = round.chart;
  assert.equal(judge.summary().median, null);
  assert.equal(judge.strike("C#4", a.hit).row, null, "unknown input key");
  assert.equal(judge.strike(a.note, NaN).row, null, "invalid time");
  assert.equal(judge.strike(a.note, a.hit + 0.03).row.kind, "perfect");
  assert.equal(judge.strike(a.note, a.hit + 0.06).row, null, "pressing twice must not add a hit");
  assert.equal(judge.strike("C4", b.hit).row.kind, "wrong");
  assert.equal(judge.strike(b.note, b.hit + 0.17).row, null, "cannot correct a wrong guess in the same window");
  assert.equal(judge.advance(c.hit + .2)[0].kind, "skip");
  assert.equal(judge.strike(d.note, d.hit - .11).row.kind, "great");
  const summary = judge.summary();
  assert.deepEqual(summary.counts, { perfect: 1, great: 1, catch: 0, wrong: 1, skip: 1 });
  assert.equal(summary.bestCombo, 1);
  assert.equal(summary.matched, 2);
  assert.equal(summary.median, 70);
  assert.equal(summary.score, 11125);
});

test("full combo awards exactly 100000, while not touching anything leaves zero", async () => {
  const { composeRound, createJudge } = await score;
  for (const id of ["dawn", "orbit"]) {
    const round = composeRound(id);
    const judge = createJudge(round);
    round.chart.forEach((cue) => judge.strike(cue.note, cue.hit));
    assert.equal(judge.summary().score, 100000);
    assert.equal(judge.summary().combo, round.chart.length);
    assert.equal(judge.summary().grade, "S");
    const noHits = createJudge(round);
    noHits.advance(round.duration);
    assert.equal(noHits.summary().counts.skip, round.chart.length);
    assert.equal(noHits.summary().score, 0);
  }
});

test("the latency-aware clock maps the event timestamp without using animation frames", async () => {
  const { acousticClock } = await audio;
  const currentTime = 20;
  const ctx = { currentTime, getOutputTimestamp: () => ({ performanceTime: 750, contextTime: 10 }) };
  assert.equal(acousticClock(ctx, 795, 800), 10.045);
  assert.equal(acousticClock(ctx, 1716211000001, 800), 10.05);
  ctx.getOutputTimestamp = () => ({ performanceTime: 0, contextTime: 0 });
  assert.equal(acousticClock(ctx, 795, 800), 19.995);
  ctx.getOutputTimestamp = undefined;
  assert.equal(acousticClock(ctx, 800, 800), 20);
});

function fakeAudio() {
  const sources = [], gains = [];
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} });
  const base = () => ({ connect(next) { return next; }, disconnect() { this.disconnected = true; } });
  const source = () => {
    const item = { ...base(), frequency: param(), stopped: [],
      start(t) { item.when = t; }, stop(t) { item.stopped.push(t); } };
    sources.push(item);
    return item;
  };
  return {
    sources, gains, state: "suspended", currentTime: 3, sampleRate: 48000, destination: {},
    resume() { this.state = "running"; return Promise.resolve(); },
    createGain() { const g = { ...base(), gain: param() }; gains.push(g); return g; },
    createOscillator: source, createBufferSource: source,
    createBiquadFilter() { return { ...base(), frequency: param() }; },
    createBuffer(c, n) { return { getChannelData: () => new Float32Array(n) }; }
  };
}

test("Web Audio schedules count-in and calls one beat early, and abandoning a round cancels scheduled audio", async () => {
  const { composeRound, pitchFrequency, midiForPitch } = await score;
  const { createSoundboard, START_LEAD } = await audio;
  const ctx = fakeAudio();
  const sb = createSoundboard(() => ctx);
  assert.equal(ctx.sources.length, 0);
  await sb.wake();
  const round = composeRound("dawn");
  assert.throws(() => createSoundboard(() => null).start(round));
  const t0 = sb.start(round, 0);
  assert.equal(t0, 3 + START_LEAD);
  assert.equal(ctx.sources.length, 3 + round.chart.length * 3);
  assert.equal(ctx.sources[0].when, t0);
  for (const [i, cue] of round.chart.entries()) {
    const source = ctx.sources[3 + 3 * i];
    assert.equal(source.frequency.value, pitchFrequency(midiForPitch(cue.note)));
    assert.ok(Math.abs(source.when - t0 - cue.call) < 1e-10);
  }
  sb.answer("C4", "perfect");
  assert.equal(ctx.sources.filter((s) => s.when === 3.003).length, 4);
  sb.stop();
  assert.ok(ctx.gains[0].disconnected);
  assert.ok(ctx.sources.every((source) => source.stopped.length === 2));
  sb.stop();
  assert.ok(ctx.sources.every((source) => source.stopped.length === 2), "idempotent cleanup");
  ctx.currentTime = 8;
  assert.equal(sb.start(round, 1), 8 + START_LEAD, "new audio group");
  sb.listen("G4");
  assert.ok(ctx.sources.some((source) => source.when === 8.005));
  sb.stop();
});

test("offline preview is built from the actual arcade and has no dependency on the classroom service", () => {
  const html = buildRhythmPreview();
  assert.match(html, /lang="ja" data-portable/);
  assert.doesNotMatch(html, /\ssrc=|href=|\/api\/v1|https?:\/\//);
  assert.match(html, /default-src 'none'/);
  for (const first of ["朝焼けのパルス", "星をまわる夜", "function acousticClock", "function createJudge"]) assert.ok(html.includes(first));
  const script = /<script[^>]*>([\s\S]*?)<\/script>/.exec(html)[1];
  assert.doesNotThrow(() => new vm.Script(script));
});

test("all twenty historic phrases use real keys, keep their relative rhythm and can be played through", async () => {
  const { TRACKS, PITCHES, composeRound, createJudge } = await score;
  const { MELODIES, melodyParts } = await import("../ui/rhythm-library.js");
  assert.equal(TRACKS.length, 22);
  assert.equal(MELODIES.length, 20);
  assert.equal(new Set(TRACKS.map(t => t.id)).size, TRACKS.length);
  assert.equal(new Set(MELODIES.map(t => t.phrase)).size, MELODIES.length);
  const tally = {};
  for (const song of MELODIES) {
    tally[song.category] = (tally[song.category] || 0) + 1;
    assert.ok(song.published <= 1914 && song.published >= 1785);
    if (song.died !== null) assert.ok(song.died < 1942);
    const parsed = melodyParts(song.phrase);
    for (const speed of [1, 0.8]) {
      const r = composeRound(song.id, speed);
      const never = createJudge(r);
      const judge = createJudge(r);
      assert.ok(r.duration >= 12 && r.duration <= 75, song.id + " " + speed);
      assert.ok(r.pitches.length >= 3 && r.pitches.length <= 10);
      assert.equal(new Set(r.pitches.map(p => p.code)).size, r.pitches.length);
      assert.equal(r.chart.length, parsed.notes.length);
      const used = [...new Set(r.chart.map(c => c.note))].sort();
      assert.deepEqual(r.pitches.map(p => p.note).sort(), used);
      const gain = (r.chart[1].hit - r.chart[0].hit) / (parsed.notes[1].at - parsed.notes[0].at);
      for (const cue of r.chart) {
        const source = parsed.notes[cue.index];
        assert.equal(source.note, cue.note);
        assert.ok(PITCHES.some(p => p.note === cue.note));
        assert.ok(cue.length > 0 && cue.length < r.secondsPerBeat);
        assert.ok(Math.abs(cue.hit - r.chart[0].hit - (source.at - parsed.notes[0].at) * gain) < 1e-8, song.id);
        if (cue.index) {
          const prior = r.chart[cue.index - 1];
          assert.ok(cue.call > prior.hit + 0.195, song.id + " call overlaps previous hit");
          assert.ok(cue.hit - prior.hit > 0.39, song.id + " hit windows overlap");
        }
        assert.equal(judge.strike(cue.note, cue.hit).row.kind, "perfect", song.id);
      }
      assert.equal(judge.summary().score, 100000);
      assert.equal(judge.summary().bestCombo, r.chart.length);
      assert.equal(never.advance(r.duration).length, r.chart.length);
      assert.equal(never.summary().score, 0);
    }
  }
  assert.deepEqual(tally,{ classical:7, world:8, japan:5 });
  assert.throws(() => melodyParts("Z8b"), RangeError);
});

test("audition plays a real phrase, disappears on cancel and cannot overlap the round", async () => {
  const { composeRound, midiForPitch, pitchFrequency } = await score;
  const { createSoundboard } = await audio;
  const ctx = fakeAudio();
  const sb = createSoundboard(() => ctx);
  await sb.wake();
  const round = composeRound("furusato");
  const length = sb.listenPhrase(round);
  assert.ok(length > 5 && length < 12);
  const preview = ctx.sources.slice();
  assert.ok(preview.length >= 18);
  assert.equal(preview[0].frequency.value,pitchFrequency(midiForPitch(round.chart[0].note)));
  assert.ok(Math.abs(preview[3].when-preview[0].when-60/round.track.previewBpm) < 1e-8);
  sb.start(round);
  assert.ok(ctx.gains[0].disconnected);
  assert.ok(preview.every(s => s.stopped.length === 2));
  sb.stop();
});

test("every new melody has its own public-domain evidence record and follows the offline audio policy", async () => {
  const ledger = require("../docs/RHYTHM_LICENSE_LEDGER.json");
  const { MELODIES } = await import("../ui/rhythm-library.js");
  assert.equal(ledger.length, MELODIES.length);
  for (const melody of MELODIES) {
    const record = ledger.find(r => r.content_id === "arcade/" + melody.id);
    assert.ok(record, melody.id);
    assert.equal(record.title, melody.name);
    assert.equal(record.composer, melody.composer);
    assert.equal(record.license_type, "PUBLIC_DOMAIN");
    assert.ok(record.license_version);
    assert.match(record.source_url, /^https:\/\//);
    assert.deepEqual(Object.keys(record.license_url).sort(), ["JP", "US"]);
    assert.ok(record.license_proof.length >= 2);
    assert.ok(record.modification_notice && record.attribution_display_location);
    assert.equal(record.commercial_use_allowed, true);
    assert.equal(record.derivative_allowed, true);
    assert.equal(record.additional_restrictions_added, false);
    assert.equal(record.audio_source, "runtime synthesized; no imported recording");
  }
});
