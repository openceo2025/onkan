"use strict";

// 実際の関数を、小さな DOM と制御できる検出器に接続する。実際の入力音声は使わない。
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const { extractFunction } = require("./helpers/js-source");
const appSource = fs.readFileSync(path.join(__dirname, "..", "app.js"), "utf8");
const curriculum = import("../ui/curriculum.js");

function bind(ctx, ...names) {
  vm.createContext(ctx);
  for (const name of names) vm.runInContext(extractFunction(appSource, name), ctx);
  return ctx;
}

test("every key pair has a staff cue, with distinct semitone and octave guidance", async () => {
  const { ALL_NOTES, readingCue } = await curriculum;
  for (const expected of ALL_NOTES) for (const played of ALL_NOTES) {
    if (expected === played) continue;
    const { hint, position } = readingCue(expected, played);
    assert.ok(hint && position && !position.includes("undefined"));
    assert.equal(position.includes("♯"), expected.includes("#"));
  }
  assert.match(readingCue("D4", "D#4").hint, /左となりの白鍵/);
  assert.match(readingCue("F#4", "F4").hint, /右となりの黒鍵/);
  assert.match(readingCue("E5", "E4").hint, /オクターブ高い/);
  assert.match(readingCue("C4", "C5").hint, /オクターブ低い/);
  assert.match(readingCue("E4", "D4").position, /いちばん下の線/);
});

test("a single-key assignment can be read in measures, including with sharps selected", async () => {
  const { buildSession, notesForRange, NATURALS } = await curriculum;
  for (const note of NATURALS) for (const sharps of [false, true]) {
    const notes = notesForRange(`${note}-${note}`, sharps);
    const pages = buildSession({ notes, mode: "measure", motion: "mixed", sharpBias: sharps ? 0.2 : 0 }, {});
    assert.equal(pages.length, 4);
    assert.deepEqual(pages.flat(), Array(16).fill(note));
  }
});

function control() {
  return {
    open: false, disabled: false, style: {}, classList: { toggle() {}, add() {}, remove() {} },
    showModal() { this.open = true; }, close() { this.open = false; },
    setAttribute(name, value) { this[name] = value; }, replaceChildren() {}, querySelector() { return {}; }
  };
}

async function micHarness(mode = "full") {
  const sync = await import("../ui/sync.js");
  const session = await import("../ui/session.js");
  const subs = {};
  let stopped = 0;
  const det = {
    init: async () => true, resume: async () => true, stop: () => { stopped++; },
    getCapability: () => ({ mode })
  };
  for (const name of ["Attack", "Pitch", "Detection"]) {
    det[`on${name}`] = (fn) => { subs[name] = fn; return () => { delete subs[name]; }; };
  }
  const answers = [];
  const fields = {};
  const practice = { startedAt: 20, mic: sync.emptyMicStats(), micUsed: false, paused: false };
  const ctx = {
    ...sync, ...session, ...await curriculum,
    window: { onkanPitchDetector: det }, console: { warn() {} },
    app: { practice, mic: { on: false, subs: [], log: [] }, progress: { settings: {} } },
    now: 70, performance: { now: () => ctx.now },
    $: (name) => fields[name] ??= control(),
    saveLocal() {}, renderStrikeLog() {}, logStrike() {}, logPitch() {}, setFeedback() {}, labelStyle: () => "doremi",
    answer: (note, method) => answers.push([note, method])
  };
  bind(ctx, "openMic", "startMic", "stopMic", "releaseMic", "stopMicSubs", "cancelMicCheck", "closeMicCheck",
    "heardAttack", "heardPitch", "showHeard", "updateMicChip", "updateMicPanel");
  const attack = (id) => subs.Attack({ attack_id: id, source: "energy" });
  const pitch = (id) => {
    subs.Pitch({ attack_id: id, status: "resolved", attack_source: "energy" });
    subs.Detection({ note: "E4" });
  };
  return { ctx, det, fields, answers, practice, attack, pitch, subs, stopped: () => stopped };
}

test("checking a microphone is opt-in and ungraded, including a pitch resolved after closing", async () => {
  const h = await micHarness();
  h.ctx.openMic();
  assert.equal(h.practice.paused, true);
  await h.ctx.startMic();
  h.attack(1);
  h.pitch(1);
  h.attack(2);
  assert.equal(h.practice.micUsed, false);
  h.ctx.now = 2570;
  await h.ctx.startMic();
  assert.equal(h.practice.startedAt, 2520);
  assert.equal(h.practice.paused, false);
  assert.equal(h.practice.micUsed, true);
  h.pitch(2);
  assert.deepEqual(h.answers, []);
  h.attack(3);
  h.pitch(3);
  assert.deepEqual(h.answers, [["E4", "mic"]]);
  assert.deepEqual(h.practice.mic, { attacks: 1, resolved: 1, unresolved: 0, clipped: 0 });
  h.ctx.openMic();
  h.ctx.cancelMicCheck();
  assert.equal(h.stopped(), 0, "returning to an already active mic");
  h.ctx.openMic();
  h.ctx.stopMic();
  assert.equal(h.stopped(), 1);
  assert.equal(h.ctx.app.mic.on, false);
  assert.equal(h.practice.paused, false);
  assert.deepEqual(Object.keys(h.subs), []);
});

test("a cancelled start cannot turn on a microphone or alter the next check", async () => {
  const h = await micHarness();
  let ready;
  h.det.init = () => new Promise((resolve) => { ready = resolve; });
  h.ctx.openMic();
  const first = h.ctx.startMic();
  h.ctx.cancelMicCheck();
  assert.equal(h.stopped(), 1);
  h.ctx.openMic();
  ready(true);
  await first;
  assert.equal(h.ctx.app.mic.on, false);
  assert.equal(h.practice.micUsed, false);
  assert.equal(h.fields["mic-sheet"].open, true);
  assert.deepEqual(Object.keys(h.subs), []);
  h.ctx.cancelMicCheck();
});

test("legacy detections show the note without scoring a check; leaving discards the display", async () => {
  const h = await micHarness("legacy_pitch_only");
  h.ctx.openMic();
  await h.ctx.startMic();
  h.subs.Detection({ note: "D4" });
  assert.equal(h.fields["heard-note"].textContent, "レ");
  assert.deepEqual(h.answers, []);
  h.ctx.stopMic();
  assert.equal(h.fields["heard-note"].textContent, "");
  assert.equal(h.practice.micUsed, false);
});

test("preloading or playing a comparison can be cancelled without leaking any notes", async () => {
  let ready;
  let releases = 0;
  const pending = new Set();
  const played = [];
  const ctx = {
    app: {}, audioContext: () => ({ state: "running" }),
    preloadSamples: () => new Promise((resolve) => { ready = resolve; }),
    setTimeout(fn) { pending.add(fn); return fn; },
    clearTimeout(fn) { pending.delete(fn); },
    playNote(note) { played.push(note); return () => { releases++; }; }
  };
  bind(ctx, "replayNotes");
  const button = control();
  const pair = ["C#4", "C4"].map((note, i) => ({ note, node: control(), at: i * 950 }));
  const first = ctx.replayNotes(button, pair, 1900);
  ctx.app.replay.stop();
  ready();
  await first;
  assert.equal(pending.size, 0);
  const second = ctx.replayNotes(button, pair, 1900);
  ready();
  await second;
  assert.equal(pending.size, 3);
  [...pending][0]();
  ctx.app.replay.stop();
  assert.equal(releases, 1);
  assert.deepEqual(played, ["C#4"]);
  assert.equal(pending.size, 0);
});

test("the teacher's first note anchors either direction, with the same keyboard and menu choices", async () => {
  const fields = {};
  const heads = {};
  const ctx = bind({
    ...await curriculum, labelStyle: () => "doremi",
    h: (_, attrs = {}) => {
      const node = { ...attrs };
      fields[attrs?.["aria-label"] || attrs?.name || attrs?.class] = node;
      return node;
    },
    engraveInto: (_, notes) => ({
      svg: control(),
      notes: notes.map(({ note }) => {
        const g = control();
        g.addEventListener = (event, fn) => { g[event] = fn; };
        heads[note] = g;
        return { note, g };
      })
    })
  }, "assignmentForm");
  ctx.assignmentForm({}, []);
  const low = fields["いちばん低い音"];
  const high = fields["いちばん高い音"];
  const range = () => [low.value, high.value];
  assert.deepEqual(range(), ["C4", "G4"]);
  heads.C5.click();
  heads.E5.keydown({ key: "Enter", preventDefault() {} });
  assert.deepEqual(range(), ["C5", "E5"]);
  assert.equal(heads.G4["aria-pressed"], "false");
  assert.match(fields["range-summary"].textContent, /3 音/);
  heads.D5.keydown({ key: " ", preventDefault() {} });
  heads.A4.click();
  fields.sharps.checked = true;
  fields.sharps.onChange();
  assert.deepEqual(range(), ["A4", "D5"]);
  assert.match(fields["range-summary"].textContent, /6 音/);
  high.value = "D4";
  high.onChange();
  assert.deepEqual(range(), ["D4", "D4"]);
  low.value = "E4";
  low.onChange();
  assert.deepEqual(range(), ["E4", "E4"]);
});

const pianoSource = fs.readFileSync(path.join(__dirname, "..", "ui", "piano.js"), "utf8")
  .replace(/^export function /gm, "function ");

test("pointerdown plays once, right click is ignored, and keyboard activation is accepted", async () => {
  const presses = [];
  const keys = {};
  const ctx = vm.createContext({
    ...await curriculum, ...await import("../ui/piano.js"),
    document: { createElement: () => ({
      ...control(), dataset: {}, style: { setProperty() {} }, append() {}, appendChild() {},
      addEventListener(event, fn) { this[event] = fn; keys[this.dataset.note] = this; }
    }) },
    setTimeout() {}
  });
  vm.runInContext(extractFunction(pianoSource, "createKeyboard"), ctx);
  ctx.createKeyboard(control(), { onPress: (note) => presses.push(note) });
  for (const { note, hint } of ctx.KEYS) {
    const key = keys[note];
    assert.equal(key["aria-keyshortcuts"], hint);
    key.pointerdown({ button: 2 });
    key.pointerdown({ button: 0, preventDefault() {} });
    key.click({ detail: 1 });
    key.click({ detail: 0 });
  }
  assert.deepEqual(presses, ctx.KEYS.flatMap(({ note }) => [note, note]));
});

test("retry after a missing sample fetches only that key and reuses in-flight work", async () => {
  const calls = [];
  const ctx = vm.createContext({
    ...await import("../ui/piano.js"), loading: null, buffers: new Map(),
    audioContext: () => ({ decodeAudioData: (data) => Promise.resolve(data) }),
    fetch: async (url) => {
      calls.push(url);
      if (url.endsWith("041.wav") && calls.length < 17) throw new Error("offline");
      return { arrayBuffer: () => Promise.resolve(url) };
    }
  });
  vm.runInContext(extractFunction(pianoSource, "preloadSamples"), ctx);
  const initial = ctx.preloadSamples();
  assert.equal(initial, ctx.preloadSamples());
  await initial;
  assert.equal(ctx.buffers.size, 16);
  await ctx.preloadSamples();
  assert.equal(ctx.buffers.size, 17);
  await ctx.preloadSamples();
  assert.deepEqual(calls.slice(17), ["./wav/041.wav"]);
});
