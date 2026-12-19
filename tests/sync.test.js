"use strict";

// 手帳の同期の判定（ui/sync.js と ui/store.js。計画書 D5、WP-4b）を Node から直接呼んで確かめる。
// app.js がこれを正しい場所で使っていることは tests/app-guards.test.js。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const notebooks = require("../server/notebook");

const ROOT = path.join(__dirname, "..");
const load = (file) => import(pathToFileURL(path.join(ROOT, "ui", file)).href);
const TECHNICAL = /[A-Za-z]{4,}|セッション|トークン|エラーコード|サーバー|HTTP|\d{3}\b/;
const SERVER_NOW = new Date("2026-12-09T03:00:00.000Z");
const STUDENT_CREATED = "2026-11-01T00:00:00.000Z";

/** localStorage の代わり（ui/store.js は呼ばれた時に globalThis.localStorage を読む）。 */
function fakeStorage({ failWrites = false } = {}) {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      if (failWrites) throw new Error("QuotaExceededError");
      map.set(k, String(v));
    },
    removeItem: (k) => {
      if (failWrites) throw new Error("QuotaExceededError");
      map.delete(k);
    }
  };
}

function withStorage(storage, fn) {
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete globalThis.localStorage;
  }
}

function practice(overrides = {}) {
  return {
    config: { kind: "step", stepId: "doremi" },
    total: 12,
    correct: 11,
    averageMs: 900,
    misses: ["E4"],
    noteStats: { C4: { n: 4, ok: 4, ms: 3600 }, D4: { n: 4, ok: 4, ms: 3000 }, E4: { n: 5, ok: 3, ms: 4000 } },
    stickerId: "eighth-sky",
    clientResultId: "c-0000000001",
    localDay: "2026-12-09",
    inputCounts: { mic: 2, screen: 8, computer: 3 },
    micStats: { mode: "full", attacks: 4, resolved: 2, unresolved: 1, clipped: 1 },
    screen: { width: 1280, height: 800 },
    durationMs: 61234.7,
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// 送る本文
// ---------------------------------------------------------------------------

test("buildResultBody makes a D5 body the server accepts, for every kind", async () => {
  const { buildResultBody } = await load("sync.js");
  const rules = await notebooks.loadRules();
  const kinds = [
    [{ kind: "step", stepId: "lines" }, {}],
    [{ kind: "song", songId: "twinkle" }, { song: { id: "twinkle" }, measure: true }],
    [{ kind: "assignment", assignmentId: "asg_1" }, {}],
    [{ kind: "weak" }, {}]
  ];
  for (const [config, extra] of kinds) {
    const body = buildResultBody(practice({ config, ...extra }));
    const checked = notebooks.validateResult(rules, body, SERVER_NOW, STUDENT_CREATED);
    assert.equal(checked.kind, config.kind);
    assert.equal(checked.step_id, config.kind === "step" ? config.stepId : null);
    assert.equal(checked.song_id, config.kind === "song" ? config.songId : null);
    assert.equal(checked.assignment_id, config.kind === "assignment" ? "asg_1" : "");
    assert.equal(checked.local_day, "2026-12-09");
    assert.equal(checked.client_result_id, "c-0000000001");
  }
  const body = buildResultBody(practice());
  assert.equal(body.mode, "single_notes");
  assert.equal(body.accuracy, 0.917);
  assert.deepEqual(body.weak_notes, ["E4"]);
  assert.deepEqual(body.input_counts, { mic: 2, screen: 8, computer: 3 });
  assert.deepEqual(body.mic_stats, { mode: "full", attacks: 4, resolved: 2, unresolved: 1, clipped: 1 });
  assert.equal(body.duration_ms, 61235);
  assert.equal(buildResultBody(practice({ config: { kind: "song", songId: "joy" }, song: { id: "joy" } })).mode, "song_reading:joy");
  assert.equal(buildResultBody(practice({ measure: true })).mode, "measure_reading");
});

test("buildResultBody sends nothing that identifies the device and keeps values inside the server's limits", async () => {
  const { buildResultBody } = await load("sync.js");
  const rules = await notebooks.loadRules();
  const body = buildResultBody(practice());
  assert.deepEqual(Object.keys(body).sort(), [
    "accuracy", "assignment_id", "average_reaction_ms", "client_result_id", "correct_count", "duration_ms",
    "input_counts", "kind", "local_day", "mic_stats", "missed_notes", "mode", "note_stats", "screen", "song_id",
    "step_id", "sticker_id", "total_questions", "weak_notes"
  ]);
  assert.deepEqual(Object.keys(body.screen), ["width", "height"]);
  assert.doesNotMatch(JSON.stringify(body), /agent|Mozilla|device|uuid|platform/i);
  // 子どもが長く席を外した・窓が隠れていた、のような値でも 400 にしない（400 は置き場に残さず、練習が消える）。
  const extreme = buildResultBody(practice({
    averageMs: 9e9,
    durationMs: 9e9,
    screen: { width: 0, height: 99999 },
    inputCounts: { mic: 1e9, screen: -4, computer: 2.6 },
    micStats: { mode: "something-new", attacks: 1e12, resolved: -1, unresolved: NaN, clipped: 3 },
    noteStats: { C4: { n: 3, ok: 2, ms: 1e9 }, D4: { n: 0, ok: 0, ms: 0 } }
  }));
  const checked = notebooks.validateResult(rules, extreme, SERVER_NOW, STUDENT_CREATED);
  assert.equal(checked.average_reaction_ms, 600000);
  assert.equal(checked.duration_ms, 6 * 60 * 60 * 1000);
  assert.deepEqual(checked.screen, { width: 1, height: 20000 });
  assert.deepEqual(checked.input_counts, { mic: 10000, screen: 0, computer: 3 });
  assert.equal(checked.mic_stats.mode, "unknown");
  assert.deepEqual(Object.keys(checked.note_stats), ["C4"], "notes that were never asked are not sent");
  // マイクを使わなかった練習は mic_stats を送らない。
  assert.equal(buildResultBody(practice({ micStats: null })).mic_stats, null);
});

test("newClientResultId fits the server's client_result_id, with or without randomUUID", async () => {
  const { newClientResultId } = await load("sync.js");
  const crypto = require("node:crypto");
  const ids = new Set();
  for (let i = 0; i < 50; i += 1) {
    const withUuid = newClientResultId({ randomUUID: () => crypto.randomUUID() });
    // http の LAN（安全でないコンテキスト）では randomUUID が無い。
    const withoutUuid = newClientResultId({ getRandomValues: (a) => crypto.getRandomValues(a) });
    for (const id of [withUuid, withoutUuid]) {
      assert.ok(notebooks.isClientResultId(id), id);
      ids.add(id);
    }
  }
  assert.equal(ids.size, 100);
  assert.throws(() => newClientResultId({}));
});

test("only a student's practice is sent", async () => {
  const { shouldSendResult } = await load("sync.js");
  assert.equal(shouldSendResult({ account_id: "stu_a", role: "student" }), true);
  assert.equal(shouldSendResult({ account_id: "tch_a", role: "teacher" }), false);
  assert.equal(shouldSendResult({ account_id: "", role: "student" }), false);
  assert.equal(shouldSendResult(null), false);
});

// ---------------------------------------------------------------------------
// 端末で数える手帳はサーバーと同じ
// ---------------------------------------------------------------------------

test("applyResult on the device gives the same notebook and outcome as the server, result after result", async () => {
  const { applyResult, buildResultBody } = await load("sync.js");
  const rules = await notebooks.loadRules();
  let seed = 7;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  let device = null;
  let server = null;
  // 最初の 8 回は、スタンプの境目（ちょうど 85% と、そのすぐ下）を同じ段階で踏む。
  const edges = [[17, 20], [16, 20], [34, 40], [33, 40], [85, 100], [84, 100], [17, 20], [17, 20]];
  for (let i = 0; i < 400; i += 1) {
    const kind = i < edges.length ? "step" : pick(["step", "step", "step", "song", "assignment", "weak"]);
    const total = i < edges.length ? edges[i][1] : 1 + Math.floor(rand() * 20);
    const correct = i < edges.length ? edges[i][0] : Math.floor(rand() * (total + 1));
    const note = pick(rules.notes);
    const body = buildResultBody(practice({
      config: kind === "step" ? { kind, stepId: i < edges.length ? "doremi" : pick(rules.stepIds) }
        : kind === "song" ? { kind, songId: pick(rules.songIds) }
          : kind === "assignment" ? { kind, assignmentId: "asg_x" } : { kind },
      total,
      correct,
      clientResultId: `c-${String(i).padStart(10, "0")}`,
      localDay: `2026-${String(1 + Math.floor(i / 28) % 12).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
      noteStats: { [note]: { n: 2, ok: 1, ms: 700 } },
      stickerId: pick(rules.stickerIds)
    }));
    const checked = notebooks.validateResult(rules, body, new Date("2026-12-31T00:00:00Z"), "2025-01-01T00:00:00Z");
    const onServer = notebooks.applyResult(rules, server, { ...checked, created_at: "2026-12-31T00:00:00.000Z" });
    const onDevice = applyResult(device, body);
    assert.deepEqual(onDevice.outcome, onServer.outcome, `result ${i}`);
    assert.deepEqual(onDevice.notebook, onServer.notebook, `result ${i}`);
    device = onDevice.notebook;
    server = onServer.notebook;
  }
  assert.ok(Object.keys(server.steps).length > 0 && Object.values(server.steps).some((s) => s.stamps >= 3));
});

test("applyResult does not change the notebook it is given; applyToCopy and replaceCopy keep the settings", async () => {
  const { applyResult, applyToCopy, replaceCopy, ownedStickers } = await load("sync.js");
  const copy = {
    version: 1, steps: { doremi: { stamps: 2, best: 0.9, sessions: 2 } }, songs: {}, note_stats: {}, stickers: { "quarter-rose": 2 }, days: {},
    settings: { keyLabels: "abc", names: "abc", sound: false, micPreferred: true }
  };
  const before = JSON.stringify(copy);
  const body = { kind: "step", step_id: "doremi", total_questions: 10, correct_count: 9, local_day: "2026-12-09", note_stats: {}, sticker_id: "eighth-sky" };
  const { outcome } = applyResult(copy, body);
  assert.equal(JSON.stringify(copy), before, "the copy is untouched");
  assert.deepEqual(outcome, { stamp_earned: true, step_cleared: true, next_step_id: "five", song_best: false, sticker_new: true });

  const counted = applyToCopy(copy, body);
  assert.deepEqual(counted, outcome);
  assert.equal(copy.steps.doremi.stamps, 3);
  assert.deepEqual(copy.settings, { keyLabels: "abc", names: "abc", sound: false, micPreferred: true });
  assert.deepEqual(ownedStickers(copy).sort(), ["eighth-sky", "quarter-rose"]);

  const server = { version: 1, steps: { five: { stamps: 1, best: 1, sessions: 1 } }, songs: {}, note_stats: { C4: { n: 1, ok: 1, ms: 5 } }, stickers: {}, days: { "2026-12-08": 1 } };
  const same = replaceCopy(copy, server);
  assert.equal(same, copy, "the same object (app.progress) is renewed in place");
  assert.deepEqual(copy.steps, server.steps);
  assert.deepEqual(copy.stickers, {});
  assert.equal(copy.settings.keyLabels, "abc", "the device's settings stay");
  server.steps.five.stamps = 99;
  assert.equal(copy.steps.five.stamps, 1, "a copy, not the server's object");
  replaceCopy(copy, null);
  assert.deepEqual(copy.steps, {});
});

// ---------------------------------------------------------------------------
// 計測
// ---------------------------------------------------------------------------

test("input counts: the microphone, the screen keyboard and the computer keys are counted apart", async () => {
  const { emptyInputCounts, countInput } = await load("sync.js");
  const counts = emptyInputCounts();
  for (const source of ["mic", "screen", "screen", "computer", "key", "", undefined, "__proto__"]) countInput(counts, source);
  assert.deepEqual(counts, { mic: 1, screen: 2, computer: 1 });
});

test("mic counts: attacks from energy only, and an unresolved note-change attack is not counted", async () => {
  const { emptyMicStats, countMicAttack, countMicPitch, micMode } = await load("sync.js");
  const stats = emptyMicStats();
  countMicAttack(stats, { attack_id: 1, source: "energy" });
  countMicAttack(stats, { attack_id: 2, source: "energy", clipping: true });
  countMicAttack(stats, { attack_id: 3, source: "pitch_change" });
  countMicAttack(stats, { attack_id: 4 });
  countMicPitch(stats, { status: "resolved", attack_source: "energy" });
  countMicPitch(stats, { status: "resolved", attack_source: "pitch_change" });
  countMicPitch(stats, { status: "timeout", attack_source: "energy" });
  countMicPitch(stats, { status: "rejected", reject_reason: "ambiguous", attack_source: "energy" });
  countMicPitch(stats, { status: "timeout", attack_source: "pitch_change" });
  countMicPitch(stats, { status: "timeout", reject_reason: "superseded", attack_source: "pitch_change" });
  countMicPitch(stats, { status: "rejected", reject_reason: "clipped", attack_source: "energy" });
  assert.deepEqual(stats, { attacks: 3, resolved: 2, unresolved: 2, clipped: 1 });
  // 決め事（2026-12-09）: 音の変わり目から立てた attack でも、音が大きすぎた答えは clipped に数える。
  // 大きすぎるのは入力の大きさの問題で、打鍵かどうかに依らない。unresolved には入れない。
  countMicPitch(stats, { status: "rejected", reject_reason: "clipped", attack_source: "pitch_change" });
  assert.deepEqual(stats, { attacks: 3, resolved: 2, unresolved: 2, clipped: 2 });
  countMicAttack(null, { source: "energy" });
  countMicPitch(null, { status: "resolved" });
  assert.equal(micMode({ mode: "full" }), "full");
  assert.equal(micMode({ mode: "legacy_pitch_only", reason: "x" }), "legacy_pitch_only");
  assert.equal(micMode(null), "unknown");
  assert.equal(micMode({ mode: "two_stage_v1" }), "unknown");
});

// ---------------------------------------------------------------------------
// 送り直し
// ---------------------------------------------------------------------------

function queueOf(entries) {
  const list = entries.slice();
  return {
    list,
    sent: [],
    queue(send, { removeWorks = true } = {}) {
      return {
        list: () => list.slice(),
        remove: (entry) => {
          if (!removeWorks) return false;
          const i = list.indexOf(entry);
          if (i >= 0) list.splice(i, 1);
          return true;
        },
        send
      };
    }
  };
}

test("flushUnsent sends the oldest first, one at a time, drops what can never pass, and stops when it cannot reach", async () => {
  const { ApiError } = await load("session.js");
  const { flushUnsent } = await load("sync.js");
  const entries = ["a", "b", "c", "d"].map((id) => ({ at: id, body: { client_result_id: `c-${id}-0000000` } }));

  // 全部送れる。1 本ずつ（前の送信が終わる前に次を送らない）。
  const all = queueOf(entries);
  let inFlight = 0;
  let maxInFlight = 0;
  const ok = await flushUnsent(all.queue(async (body) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 2));
    all.sent.push(body.client_result_id);
    inFlight -= 1;
  }));
  assert.deepEqual(ok, { ok: true, sent: 4, dropped: 0, error: null });
  assert.deepEqual(all.sent, ["c-a-0000000", "c-b-0000000", "c-c-0000000", "c-d-0000000"]);
  assert.equal(maxInFlight, 1);
  assert.equal(all.list.length, 0);

  // 400（送り直しても通らない）は外して次へ。403 も同じ。
  const invalid = queueOf(entries);
  const res = await flushUnsent(invalid.queue(async (body) => {
    invalid.sent.push(body.client_result_id);
    if (body.client_result_id === "c-b-0000000") throw new ApiError({ status: 400, code: "INVALID_REQUEST" });
    if (body.client_result_id === "c-c-0000000") throw new ApiError({ status: 403, code: "FORBIDDEN" });
  }));
  assert.equal(res.ok, true);
  assert.equal(res.dropped, 2);
  assert.equal(invalid.list.length, 0);

  // つながらない・401・429・5xx では止めて、残りは置いたまま（順番も崩さない）。
  for (const failure of [new TypeError("Failed to fetch"), new ApiError({ status: 401 }), new ApiError({ status: 429 }), new ApiError({ status: 503 })]) {
    const stop = queueOf(entries);
    const r = await flushUnsent(stop.queue(async (body) => {
      stop.sent.push(body.client_result_id);
      if (body.client_result_id === "c-b-0000000") throw failure;
    }));
    assert.equal(r.ok, false);
    assert.equal(r.error, failure);
    assert.deepEqual(stop.sent, ["c-a-0000000", "c-b-0000000"], "nothing after the failure is sent");
    assert.deepEqual(stop.list.map((e) => e.at), ["b", "c", "d"]);
  }

  // 端末に書けず外せないときは、同じ結果を送り続けずに止める。送れた結果でも、通らない（400）結果でも。
  const stuck = queueOf(entries);
  const r = await flushUnsent(stuck.queue(async (body) => stuck.sent.push(body), { removeWorks: false }));
  assert.equal(r.ok, false);
  assert.equal(stuck.sent.length, 1);
  const stuckInvalid = queueOf(entries);
  const r2 = await flushUnsent(stuckInvalid.queue(async (body) => {
    stuckInvalid.sent.push(body);
    throw new ApiError({ status: 400, code: "INVALID_REQUEST" });
  }, { removeWorks: false }));
  assert.equal(r2.ok, false);
  assert.equal(stuckInvalid.sent.length, 1, "a 400 that cannot be removed is sent once, not 200 times");
  assert.equal(r2.dropped, 0);

  // 時間切れ（AbortError）は、つながらないときと同じに止める。400 と取り違えて外さない。
  const timedOut = queueOf(entries);
  const r3 = await flushUnsent(timedOut.queue(async () => { throw new DOMException("This operation was aborted", "AbortError"); }));
  assert.equal(r3.ok, false);
  assert.equal(timedOut.list.length, 4, "nothing is dropped");

  // 空なら何も送らない。
  const empty = queueOf([]);
  assert.deepEqual(await flushUnsent(empty.queue(async () => { throw new Error("must not send"); })), { ok: true, sent: 0, dropped: 0, error: null });
});

test("submitResult sends the queue first, then this result; otherwise it keeps this result at the end", async () => {
  const { ApiError } = await load("session.js");
  const { submitResult } = await load("sync.js");
  const body = { client_result_id: "c-now-000000" };
  const run = async ({ flushed, sendError = null, keepWorks = true }) => {
    const order = [];
    const kept = [];
    const settled = await submitResult({
      body,
      flush: async () => { order.push("flush"); return flushed; },
      send: async (b) => {
        order.push(`send:${b.client_result_id}`);
        if (sendError) throw sendError;
        return { outcome: { stamp_earned: true } };
      },
      keep: (b) => { kept.push(b); return keepWorks; }
    });
    return { settled, order, kept };
  };
  const sent = await run({ flushed: { ok: true } });
  assert.deepEqual(sent.order, ["flush", "send:c-now-000000"], "the queue goes first");
  assert.equal(sent.settled.status, "sent");
  assert.deepEqual(sent.settled.response, { outcome: { stamp_earned: true } });
  assert.deepEqual(sent.kept, []);

  // 置き場が空にならなかった: この結果は送らずに後ろへ置く（順番が保たれる）。
  const blocked = await run({ flushed: { ok: false, error: new TypeError("Failed to fetch") } });
  assert.deepEqual(blocked.order, ["flush"]);
  assert.equal(blocked.settled.status, "kept");
  assert.deepEqual(blocked.kept, [body]);
  const blocked401 = await run({ flushed: { ok: false, error: new ApiError({ status: 401 }) } });
  assert.equal(blocked401.settled.status, "kept");
  assert.equal(blocked401.settled.toWelcome, true);

  for (const [error, status, toWelcome] of [
    [new TypeError("Failed to fetch"), "kept", false],
    [new ApiError({ status: 503 }), "kept", false],
    [new ApiError({ status: 429 }), "kept", false],
    [new ApiError({ status: 401 }), "kept", true],
    [new ApiError({ status: 400 }), "rejected", false],
    [new ApiError({ status: 403 }), "rejected", false]
  ]) {
    const r = await run({ flushed: { ok: true }, sendError: error });
    assert.equal(r.settled.status, status, String(error.status || error.message));
    assert.equal(r.settled.toWelcome, toWelcome);
    assert.equal(r.kept.length, status === "kept" ? 1 : 0, "a rejected result is not kept");
  }
  const lost = await run({ flushed: { ok: true }, sendError: new TypeError("Failed to fetch"), keepWorks: false });
  assert.equal(lost.settled.status, "lost");
});

test("a timed-out send (AbortError, TimeoutError) is kept, like an unreachable server", async () => {
  const { shouldKeepUnsent, sendFailurePlan } = await load("session.js");
  const { submitResult } = await load("sync.js");
  for (const name of ["AbortError", "TimeoutError"]) {
    const err = new DOMException("stopped", name);
    assert.equal(shouldKeepUnsent(err), true, name);
    assert.deepEqual(sendFailurePlan(err), { keep: true, toWelcome: false, switched: false });
  }
  const kept = [];
  const r = await submitResult({
    body: { client_result_id: "c-this-0000001" },
    flush: async () => ({ ok: true }),
    send: async () => { throw new DOMException("This operation was aborted", "AbortError"); },
    keep: (b) => { kept.push(b); return true; }
  });
  assert.equal(r.status, "kept");
  assert.equal(r.toWelcome, false);
  assert.equal(kept.length, 1);
});

test("settleCopy: what the copy (re-read from the device) becomes after sending, keeping or failing", async () => {
  const { settleCopy, applyResult, emptyNotebook } = await load("sync.js");
  const body = { kind: "step", step_id: "doremi", total_questions: 10, correct_count: 9, local_day: "2026-12-09", note_stats: { C4: { n: 1, ok: 1, ms: 500 } }, sticker_id: "quarter-rose" };
  const base = () => ({ ...emptyNotebook(), steps: { doremi: { stamps: 1, best: 1, sessions: 1 } }, settings: { keyLabels: "abc" } });
  const serverNotebook = { ...emptyNotebook(), steps: { doremi: { stamps: 5, best: 1, sessions: 5 } } };
  const serverOutcome = { stamp_earned: true, step_cleared: false, next_step_id: null, song_best: false, sticker_new: false };
  const sent = { status: "sent", response: { notebook: serverNotebook, outcome: serverOutcome } };

  let copy = base();
  let r = settleCopy(copy, sent, body, 0);
  assert.deepEqual(r, { outcome: serverOutcome, save: true });
  assert.equal(copy.steps.doremi.stamps, 5, "replaced by the server's notebook when the place is empty");
  assert.equal(copy.settings.keyLabels, "abc");

  copy = base();
  r = settleCopy(copy, sent, body, 1);
  assert.equal(r.outcome, serverOutcome);
  assert.equal(copy.steps.doremi.stamps, 2, "counted on the device while results remain");

  copy = base();
  r = settleCopy(copy, { status: "sent", response: { result: {} } }, body, 0);
  assert.equal(copy.steps.doremi.stamps, 2, "an older server's answer is counted on the device, not emptied");
  assert.deepEqual(r.outcome, applyResult(base(), body).outcome);
  assert.equal(r.save, true);

  copy = base();
  r = settleCopy(copy, { status: "kept" }, body, 1);
  assert.equal(copy.steps.doremi.stamps, 2);
  assert.equal(r.outcome.stamp_earned, true);
  assert.equal(r.save, true);

  for (const status of ["lost", "rejected"]) {
    copy = base();
    r = settleCopy(copy, { status }, body, 0);
    assert.deepEqual(r, { outcome: null, save: false }, status);
    assert.deepEqual(copy, base(), `${status}: not counted`);
  }
});

test("timeLeft: what is left of one deadline, never 0 (0 would mean no limit in api())", async () => {
  const { timeLeft, SEND_TIMEOUT_MS } = await load("sync.js");
  assert.equal(timeLeft(10000, 0), 10000);
  assert.equal(timeLeft(10000, 9999.2), 1, "rounded up");
  assert.equal(timeLeft(10000, 10000), 1, "at the deadline: cut off at once, not left open");
  assert.equal(timeLeft(10000, 25000), 1, "past the deadline");
  const now = Date.now();
  const left = timeLeft(now + SEND_TIMEOUT_MS);
  assert.ok(left > SEND_TIMEOUT_MS - 1000 && left <= SEND_TIMEOUT_MS, "Date.now() by default");
});

test("the step line of the result screen: nothing when the result was not recorded", async () => {
  const { stepResultText } = await load("sync.js");
  const none = { stamp_earned: false, step_cleared: false, next_step_id: null };
  assert.equal(stepResultText(null), "", "lost or rejected: no word about the 85% stamp");
  assert.equal(stepResultText(none), "正解率 85% でスタンプがもらえます。");
  assert.equal(stepResultText({ ...none, stamp_earned: true }), "スタンプをひとつ押しました。");
  assert.equal(stepResultText({ ...none, stamp_earned: true, step_cleared: true }, { nextTitle: "ドからソまで" }), "ステップクリア！次は「ドからソまで」です。");
  assert.equal(stepResultText({ ...none, stamp_earned: true, step_cleared: true }), "ステップクリア！読譜の道をすべて歩きました。");
});

test("withOwner always puts the owner's student_id on what is sent, even over one already in the body", async () => {
  // C2: 置き場は持ち主のもの。本文に別の student_id が入っていても、持ち主の ID が勝つ。置き場の本文は変えない。
  const { withOwner } = await load("sync.js");
  const body = { client_result_id: "c-owner-000001", student_id: "stu_b", accuracy: 1 };
  assert.deepEqual(withOwner(body, "stu_a"), { client_result_id: "c-owner-000001", student_id: "stu_a", accuracy: 1 });
  assert.equal(body.student_id, "stu_b", "the queued body itself is not rewritten");
  assert.equal(withOwner({ accuracy: 1 }, "stu_a").student_id, "stu_a");
});

test("createExclusive runs one sync at a time, and keeps going after one fails", async () => {
  const { createExclusive } = await load("sync.js");
  const exclusive = createExclusive(null);
  const log = [];
  const job = (name, ms, fail = false) => exclusive(async () => {
    log.push(`start ${name}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    log.push(`end ${name}`);
    if (fail) throw new Error(name);
    return name;
  });
  const results = await Promise.allSettled([job("a", 15), job("b", 1, true), job("c", 1)]);
  assert.deepEqual(log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
  assert.deepEqual(results.map((r) => r.status), ["fulfilled", "rejected", "fulfilled"]);
  // navigator.locks があれば、同じ名前のロックの中で走る（同じ端末の別のタブとも順番になる）。
  const requested = [];
  const withLocks = createExclusive({ request: (name, fn) => { requested.push(name); return fn(); } });
  assert.equal(await withLocks(async () => 42), 42);
  assert.deepEqual(requested, ["onkan-notebook-sync"]);
});

test("createExclusive with a deadline gives up waiting for its turn (TimeoutError, kept), but never cuts off a sync that started", async () => {
  // O6: 別のタブが止まった送信で順番を持っていると、手帳が出るまで 19 秒かかった。手帳を開くときは順番待ちも
  // 共有の締め切りで区切る。
  const { createExclusive } = await load("sync.js");
  const { shouldKeepUnsent } = await load("session.js");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 締め切りが効いていないと順番が永久に来ないので、テスト自身が 2 秒で見切る。
  const within = (promise) => Promise.race([promise.catch((e) => e), sleep(2000).then(() => ({ name: "NOT_CUT_OFF" }))]);

  // このタブの中の順番待ち。
  const exclusive = createExclusive(null);
  let release;
  const holder = exclusive(() => new Promise((resolve) => { release = resolve; }));
  let ran = false;
  const startedAt = Date.now();
  const waited = await within(exclusive(async () => { ran = true; }, { deadline: Date.now() + 40 }));
  assert.equal(waited.name, "TimeoutError");
  assert.ok(Date.now() - startedAt < 1000, "it gives up at the deadline");
  assert.equal(shouldKeepUnsent(waited), true, "a timeout is kept, never dropped like a 400");
  release("held");
  assert.equal(await holder, "held");
  await sleep(5);
  assert.equal(ran, false, "the timed-out job never runs, even after the turn comes");
  assert.equal(await exclusive(async () => "next"), "next", "the order goes on");

  // 順番が来て走り始めたら、締め切りを過ぎても断らない（中の送信にはそれぞれ時間の上限がある）。
  const slow = await exclusive(async () => { await sleep(60); return "finished"; }, { deadline: Date.now() + 20 });
  assert.equal(slow, "finished");

  // navigator.locks の待ちも signal でやめる。
  let lockHolder = null;
  const pending = [];
  const locks = {
    request(name, options, cb) {
      const fn = typeof options === "function" ? options : cb;
      const signal = typeof options === "function" ? null : options.signal;
      if (!lockHolder) {
        lockHolder = fn;
        return Promise.resolve(fn()).finally(() => { lockHolder = null; });
      }
      return new Promise((resolve, reject) => {
        pending.push({ signal });
        if (signal) signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
  };
  const tabs = createExclusive(locks);
  let otherRelease;
  const otherTab = createExclusive(locks);
  otherTab(() => new Promise((resolve) => { otherRelease = resolve; }));
  const fromHere = await within(tabs(async () => "never", { deadline: Date.now() + 40 }));
  assert.equal(fromHere.name, "TimeoutError");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].signal.aborted, true, "the wait for the lock is called off");
  otherRelease();
});

test("the result screen's words are plain", async () => {
  const { resultNotice } = await load("sync.js");
  assert.equal(resultNotice("sent"), "");
  assert.match(resultNotice("kept"), /あとで 先生に とどきます/);
  assert.doesNotMatch(resultNotice("rejected"), /とどきます/);
  assert.doesNotMatch(resultNotice("lost"), /とどきます/);
  assert.doesNotMatch(resultNotice("trial"), /とどきます/, "a teacher's trial never says it will reach the teacher");
  for (const status of ["kept", "lost", "rejected", "trial"]) assert.doesNotMatch(resultNotice(status), TECHNICAL);
});

// ---------------------------------------------------------------------------
// 端末の置き場と写し（ui/store.js）
// ---------------------------------------------------------------------------

test("an old copy becomes the notebook's shape: noteStats is renamed and stickers become counts", async () => {
  const { migrateProgress, loadProgress, saveProgress } = await load("store.js");
  const old = {
    steps: { doremi: { stamps: 2, best: 1, sessions: 3 } },
    stickers: [{ id: "quarter-rose", at: "x" }, { id: "quarter-rose", at: "y" }, { id: "eighth-sky", at: "z" }, { at: "broken" }],
    noteStats: { C4: { n: 3, ok: 2, ms: 1500 } },
    settings: { keyLabels: "abc", sound: false },
    days: { "2026-12-01": 2 },
    songs: { twinkle: { best: 0.8, plays: 1 } }
  };
  const migrated = migrateProgress(old);
  assert.deepEqual(migrated.stickers, { "quarter-rose": 2, "eighth-sky": 1 });
  assert.deepEqual(migrated.note_stats, { C4: { n: 3, ok: 2, ms: 1500 } });
  assert.equal(migrated.noteStats, undefined);
  assert.deepEqual(migrated.settings, { keyLabels: "abc", names: "doremi", sound: false, micPreferred: false });
  assert.deepEqual(migrated.steps, old.steps);
  assert.deepEqual(migrated.songs, old.songs);
  assert.deepEqual(migrated.days, { "2026-12-01": 2 }, "the days stay (otherwise the streak drops to 0 until the copy is replaced)");
  const storage = fakeStorage();
  withStorage(storage, () => {
    storage.setItem("onkan.v2.stu_a", JSON.stringify(old));
    const loaded = loadProgress("stu_a");
    assert.deepEqual(loaded, migrated);
    saveProgress("stu_a", loaded);
    assert.ok(!storage.getItem("onkan.v2.stu_a").includes("\"at\""), "stickers no longer grow with every practice");
    storage.setItem("onkan.v2.stu_b", "{broken");
    assert.deepEqual(loadProgress("stu_b").stickers, {});
  });
});

test("the unsent place: one entry per client_result_id, removing one entry leaves the others, and owners are apart", async () => {
  const { keepUnsentResult, unsentResults, removeUnsentResult } = await load("store.js");
  const storage = fakeStorage();
  withStorage(storage, () => {
    const a = { client_result_id: "c-a-0000000", kind: "step" };
    const b = { client_result_id: "c-b-0000000", kind: "step" };
    const legacy = { accuracy: 0.5, mode: "single_notes" };
    assert.equal(keepUnsentResult("stu_a", legacy, "2026-12-08T00:00:00.000Z"), true);
    assert.equal(keepUnsentResult("stu_a", a, "2026-12-08T00:00:01.000Z"), true);
    assert.equal(keepUnsentResult("stu_a", a, "2026-12-08T00:00:02.000Z"), true, "the same result is not kept twice");
    assert.equal(keepUnsentResult("stu_a", b, "2026-12-08T00:00:03.000Z"), true);
    assert.equal(keepUnsentResult("stu_b", { client_result_id: "c-a-0000000" }, "2026-12-08T00:00:04.000Z"), true, "another owner may use the same id");
    assert.deepEqual(unsentResults("stu_a").map((e) => e.body), [legacy, a, b]);
    assert.equal(unsentResults("stu_b").length, 1);

    const [first, second] = unsentResults("stu_a");
    assert.equal(removeUnsentResult("stu_a", second), true);
    assert.deepEqual(unsentResults("stu_a").map((e) => e.body), [legacy, b]);
    assert.equal(removeUnsentResult("stu_a", second), true, "already gone counts as removed");
    removeUnsentResult("stu_a", first);
    removeUnsentResult("stu_a", unsentResults("stu_a")[0]);
    assert.equal(storage.getItem("onkan.unsent.stu_a"), null, "an empty place is removed");
    assert.equal(unsentResults("stu_b").length, 1, "the other owner's place is untouched");
  });
  // 書けない端末では false（送り直しは止まる）。
  withStorage(fakeStorage({ failWrites: true }), () => {
    assert.equal(keepUnsentResult("stu_a", { client_result_id: "c-x-0000000" }), false);
    assert.equal(removeUnsentResult("stu_a", { at: "x", body: {} }), true, "nothing to remove");
  });
});
