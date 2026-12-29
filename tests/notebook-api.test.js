"use strict";

// 手帳の経路（計画書 D5、WP-4a）をサーバーを起動して確かめる。判定の細部は tests/notebook.test.js。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHttpSession } = require("./helpers/http-session");
const { startOnkanServer, runAdmin, setupTokenFrom } = require("./helpers/onkan-server");
const { MIGRATIONS, openDatabase } = require("../server/db");

const PORTS = { main: 18300, upgraded: 18301 };
// テスト用の値。本物のパスワードではない。
const PASSWORD = "onkan-notebook-test-1";

let tmpDir;
let server;
let teacher;
let otherTeacher;
let alice;
let bob;
let aliceId;
let bobId;
const servers = [];

function utcDay(offsetDays = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

let idCounter = 0;
function clientId() {
  idCounter += 1;
  return `test-${process.pid}-${String(idCounter).padStart(4, "0")}`;
}

// D5 の項目を全部持った結果（WP-4b の画面が送る形）。
function d5(overrides = {}) {
  return {
    client_result_id: clientId(),
    kind: "step",
    step_id: "doremi",
    assignment_id: "",
    mode: "single_notes",
    total_questions: 12,
    correct_count: 12,
    accuracy: 1,
    average_reaction_ms: 900,
    missed_notes: [],
    weak_notes: [],
    local_day: utcDay(),
    note_stats: { C4: { n: 4, ok: 4, ms: 3600 }, D4: { n: 4, ok: 4, ms: 3600 }, E4: { n: 4, ok: 4, ms: 3600 } },
    sticker_id: "eighth-sky",
    input_counts: { mic: 0, screen: 12, computer: 0 },
    mic_stats: { mode: "full", attacks: 0, resolved: 0, unresolved: 0, clipped: 0 },
    screen: { width: 1280, height: 800 },
    duration_ms: 60000,
    ...overrides
  };
}

// いまの画面（app.js の finishPractice）が送る形。D5 の項目が無い。
function legacyBody(overrides = {}) {
  return {
    assignment_id: "",
    mode: "single_notes",
    total_questions: 12,
    correct_count: 9,
    accuracy: 0.75,
    average_reaction_ms: 1400,
    missed_notes: ["E4", "E4", "F4"],
    weak_notes: ["E4", "F4"],
    ...overrides
  };
}

async function admin(target, args) {
  const result = await runAdmin(args, { ONKAN_ENV: "development", ONKAN_DB_PATH: target.env.ONKAN_DB_PATH, PORT: target.env.PORT });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

async function signedInTeacher(target, email) {
  const token = setupTokenFrom(await admin(target, ["create-teacher", "--email", email, "--name", "手帳の先生"]));
  const session = createHttpSession(target.base);
  const response = await session.post("/api/v1/auth/setup", { token, password: PASSWORD });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return session;
}

async function joinedStudent(target, code) {
  const session = createHttpSession(target.base);
  const response = await session.post("/api/v1/auth/join", { code });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return session;
}

async function addStudent(session, name) {
  const response = await session.post("/api/v1/students", { name });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.student;
}

async function results(session) {
  const response = await session.get("/api/v1/training-results");
  assert.equal(response.status, 200);
  return response.body.results;
}

test.before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onkan-notebook-api-"));
  server = await startOnkanServer({ port: PORTS.main, dbFile: path.join(tmpDir, "main.sqlite"), runtimeFile: path.join(tmpDir, "state.json") });
  servers.push(server);
  teacher = await signedInTeacher(server, "notebook-teacher@example.test");
  // free（3 人まで）では足りないので beta（30 人まで）にする（運営者の道具で。計画書 D4）。
  await admin(server, ["set-plan", "--email", "notebook-teacher@example.test", "--plan", "beta"]);
  otherTeacher = await signedInTeacher(server, "notebook-other@example.test");
  const a = await addStudent(teacher, "アリス");
  const b = await addStudent(teacher, "ボブ");
  aliceId = a.student_id;
  bobId = b.student_id;
  alice = await joinedStudent(server, a.join_code);
  bob = await joinedStudent(server, b.join_code);
});

test.after(async () => {
  for (const item of servers) await item.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("the same client_result_id sent twice, or ten times at once, is one result and one stamp", async () => {
  const first = d5();
  const created = await alice.post("/api/v1/training-results", first);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.duplicate, false);
  assert.equal(created.body.result.client_result_id, first.client_result_id);
  assert.equal(created.body.result.student_id, aliceId);
  assert.equal(created.body.outcome.stamp_earned, true);
  assert.equal(created.body.notebook.steps.doremi.stamps, 1);
  assert.equal(created.body.summary.current_step_id, "doremi");

  const again = await alice.post("/api/v1/training-results", { ...first, correct_count: 0, accuracy: 0 });
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(again.body.result.training_result_id, created.body.result.training_result_id);
  assert.deepEqual(again.body.outcome, created.body.outcome, "the outcome of the first send");
  assert.equal(again.body.notebook.steps.doremi.stamps, 1, "not counted twice");

  const burst = d5();
  const responses = await Promise.all(Array.from({ length: 10 }, () => alice.post("/api/v1/training-results", burst)));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(responses.map((r) => r.body.result.training_result_id)).size, 1);
  const mine = await results(alice);
  assert.equal(mine.filter((r) => r.client_result_id === burst.client_result_id).length, 1);
  assert.equal(mine.filter((r) => r.client_result_id === first.client_result_id).length, 1);
  const notebook = await alice.get("/api/v1/notebook");
  assert.equal(notebook.body.notebook.steps.doremi.stamps, 2);
  assert.equal(notebook.body.notebook.steps.doremi.sessions, 2);
});

test("another student sending the same client_result_id gets their own new result and only their own notebook", async () => {
  const used = d5({ step_id: "five" });
  const aliceSaved = await alice.post("/api/v1/training-results", used);
  assert.equal(aliceSaved.status, 201);
  const before = (await alice.get("/api/v1/notebook")).body.notebook;

  const bobSaved = await bob.post("/api/v1/training-results", { ...used, correct_count: 6, accuracy: 0.5 });
  assert.equal(bobSaved.status, 201, "a new result, not a duplicate");
  assert.equal(bobSaved.body.duplicate, false);
  assert.equal(bobSaved.body.result.student_id, bobId);
  assert.notEqual(bobSaved.body.result.training_result_id, aliceSaved.body.result.training_result_id);
  assert.equal(bobSaved.body.notebook.steps.five.stamps, 0, "Bob's own notebook");
  assert.equal(bobSaved.body.notebook.steps.doremi, undefined, "nothing of Alice's notebook");
  assert.ok(!bobSaved.text.includes(aliceSaved.body.result.training_result_id));
  assert.ok(!bobSaved.text.includes(aliceId));

  // 先生が Bob の分として同じ ID を送っても、D5 の結果は生徒本人のセッションからだけなので 409（WP-4b の F3）。
  // 何も返さない。
  const byTeacher = await teacher.post("/api/v1/training-results", { ...used, student_id: bobId });
  assert.equal(byTeacher.status, 409);
  assert.equal(byTeacher.body.error.code, "ACCOUNT_MISMATCH");
  assert.ok(!byTeacher.text.includes(bobSaved.body.result.training_result_id));
  assert.ok(!byTeacher.text.includes(aliceSaved.body.result.training_result_id));

  assert.deepEqual((await alice.get("/api/v1/notebook")).body.notebook, before, "Alice's notebook is unchanged");
});

test("a student session asking to read another student's records is turned down with 409 and gets nothing (F4)", async () => {
  // 先生のノートを開いたまま別のタブで生徒として入ると、先生のタブのクッキーは生徒のものになる。以前は指定を
  // 読まずに本人の分を返したので、入った生徒の記録が先生のタブで別の生徒の名前の下に出た。
  await alice.post("/api/v1/training-results", d5());
  for (const route of ["/api/v1/progress", "/api/v1/training-results"]) {
    const other = await bob.get(`${route}?student_id=${encodeURIComponent(aliceId)}`);
    assert.equal(other.status, 409, `${route}: ${other.text}`);
    assert.equal(other.body.error.code, "ACCOUNT_MISMATCH");
    assert.deepEqual(Object.keys(other.body), ["error"], `${route}: nothing but the error`);
    const fromAlice = await alice.get(`${route}?student_id=${encodeURIComponent(bobId)}`);
    assert.equal(fromAlice.status, 409);
    assert.ok(!fromAlice.text.includes(aliceId), `${route}: none of Alice's own records either`);
    // 本人を指す指定と、指定の無いときは今までどおり本人の分。
    const own = await bob.get(`${route}?student_id=${encodeURIComponent(bobId)}`);
    assert.equal(own.status, 200);
    assert.equal((await bob.get(route)).status, 200);
    assert.equal((await bob.get(`${route}?student_id=`)).status, 200);
  }
  // 先生は今までどおり、自分の生徒を指定して読める。
  assert.equal((await teacher.get(`/api/v1/progress?student_id=${encodeURIComponent(aliceId)}`)).status, 200);
  assert.equal((await teacher.get(`/api/v1/training-results?student_id=${encodeURIComponent(aliceId)}`)).status, 200);
});

test("a student who writes another student's student_id is turned down with 409; nothing is saved or returned", async () => {
  // 結果を送っている間にクッキーが別の生徒に替わると（同じタブの参加リンク、別のタブでの参加）、A の練習が
  // B の分として保存されていた（WP-4b の F2）。画面は練習した生徒の student_id を載せ、サーバーはセッションの
  // 生徒と違えば、再送の照会より前に 409 で断る。D5 と従来の形のどちらでも。
  const aliceResult = d5({ kind: "weak", step_id: null, note_stats: { E4: { n: 2, ok: 2, ms: 1800 } } });
  const aliceSaved = await alice.post("/api/v1/training-results", { ...aliceResult, student_id: aliceId });
  assert.equal(aliceSaved.status, 201, aliceSaved.text);
  assert.equal(aliceSaved.body.result.student_id, aliceId, "her own student_id is accepted");
  const aliceNotebook = (await alice.get("/api/v1/notebook")).body.notebook;
  const bobBefore = (await bob.get("/api/v1/training-results")).body.results.length;
  const bobNotebook = (await bob.get("/api/v1/notebook")).body.notebook;

  for (const body of [
    { ...aliceResult, student_id: aliceId },
    d5({ kind: "weak", step_id: null, student_id: aliceId }),
    legacyBody({ student_id: aliceId }),
    { ...legacyBody(), student_id: "" }
  ]) {
    const answer = await bob.post("/api/v1/training-results", body);
    assert.equal(answer.status, 409, answer.text);
    assert.equal(answer.body.error.code, "ACCOUNT_MISMATCH");
    assert.equal(answer.body.result, undefined, "nothing saved is returned");
    assert.equal(answer.body.notebook, undefined, "no notebook is returned");
    assert.ok(!answer.text.includes(aliceSaved.body.result.training_result_id), "Alice's result id is not returned");
  }
  assert.equal((await bob.get("/api/v1/training-results")).body.results.length, bobBefore, "nothing saved for Bob");
  assert.deepEqual((await bob.get("/api/v1/notebook")).body.notebook, bobNotebook, "Bob's notebook is unchanged");
  assert.deepEqual((await alice.get("/api/v1/notebook")).body.notebook, aliceNotebook, "Alice's notebook is unchanged");
});

test("a student who sends another student's saved client_result_id without a student_id gets their own new result", async () => {
  // 再送の照会（store.findSavedResult）は、ログインしている生徒で絞る（WP-4a の確認の判断 1）。本文の
  // student_id が違えば上の 409 で先に断るので、照会の絞り方を試せるのは student_id を書かない送り方だけ。
  // 苦手な音の練習（段階にも曲にも数えない）にして、ほかのテストの Alice のスタンプを動かさない。
  const aliceResult = d5({ kind: "weak", step_id: null, note_stats: { E4: { n: 2, ok: 2, ms: 1800 } } });
  const aliceSaved = await alice.post("/api/v1/training-results", aliceResult);
  assert.equal(aliceSaved.status, 201, aliceSaved.text);
  const aliceNotebook = (await alice.get("/api/v1/notebook")).body.notebook;

  const forged = await bob.post("/api/v1/training-results", aliceResult);
  assert.equal(forged.status, 201, "Bob's new result, not a resend of Alice's");
  assert.equal(forged.body.duplicate, false);
  assert.equal(forged.body.result.student_id, bobId);
  assert.notEqual(forged.body.result.training_result_id, aliceSaved.body.result.training_result_id);
  assert.ok(!forged.text.includes(aliceSaved.body.result.training_result_id), "Alice's result id is not returned");
  assert.ok(!forged.text.includes(aliceId), "nothing of Alice is returned");
  assert.notDeepEqual(forged.body.notebook, aliceNotebook, "Bob's notebook, not Alice's");
  assert.deepEqual((await alice.get("/api/v1/notebook")).body.notebook, aliceNotebook, "Alice's notebook is unchanged");
});

test("a notebook (D5) result is accepted only from the student; a teacher may still send the current screen's form", async () => {
  // 先生が送った D5 の結果は生徒の練習と見分けられず、βの数字へ生徒の練習として入るので断る（WP-4a の確認の判断 3）。
  // 断り方は 409 ACCOUNT_MISMATCH（WP-4b の F3）。先生のセッションに D5 が届くのは、同じブラウザで先生が入って
  // 生徒のタブのクッキーが替わったときだけで、403 だと生徒の画面がその結果を置き場から捨てた。
  const student = await addStudent(teacher, "せんせいのため");
  const before = (await teacher.get(`/api/v1/students/${student.student_id}/notebook`)).body;
  const forbidden = [
    d5({ student_id: student.student_id }),
    { client_result_id: clientId(), student_id: student.student_id },
    // ID が無くても、D5 の項目があれば（生徒なら 400 になる本文でも）先生には 409。
    legacyBody({ student_id: student.student_id, kind: "step" }),
    legacyBody({ student_id: student.student_id, local_day: utcDay() }),
    legacyBody({ student_id: student.student_id, input_counts: { mic: 1, screen: 0, computer: 0 } })
  ];
  for (const body of forbidden) {
    const response = await teacher.post("/api/v1/training-results", body);
    assert.equal(response.status, 409, `${JSON.stringify(body).slice(0, 80)}: ${response.text}`);
    assert.equal(response.body.error.code, "ACCOUNT_MISMATCH");
    assert.equal(response.body.result, undefined);
    assert.equal(response.body.notebook, undefined);
  }
  // ほかの先生の生徒でも同じ 409（何も漏れない）。
  const other = await otherTeacher.post("/api/v1/training-results", d5({ student_id: student.student_id }));
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, "ACCOUNT_MISMATCH");
  const after = (await teacher.get(`/api/v1/students/${student.student_id}/notebook`)).body;
  assert.deepEqual(after, before, "the notebook is untouched");
  assert.equal(after.updated_at, null);

  // いまの画面の形の結果は、先生も今までどおり送れる（手帳は触らない）。
  const legacy = await teacher.post("/api/v1/training-results", legacyBody({ student_id: student.student_id }));
  assert.equal(legacy.status, 201, legacy.text);
  assert.deepEqual(Object.keys(legacy.body), ["result"]);
  assert.equal(legacy.body.result.student_id, student.student_id);
  assert.equal((await teacher.get(`/api/v1/students/${student.student_id}/notebook`)).body.updated_at, null);

  // 生徒本人なら、同じ形の D5 の結果は通る。
  const session = await joinedStudent(server, student.join_code);
  const own = await session.post("/api/v1/training-results", d5());
  assert.equal(own.status, 201, own.text);
});

test("a result in the current screen's form still needs an accuracy from 0 to 1", async () => {
  // WP-4a の確認の M22（HEAD からの穴）。いまの画面の形の結果には、accuracy の検査しか掛かっていない。
  const student = await addStudent(otherTeacher, "せいかくさ");
  const session = await joinedStudent(server, student.join_code);
  const broken = [
    legacyBody({ accuracy: undefined }),
    legacyBody({ accuracy: null }),
    legacyBody({ accuracy: "0.5" }),
    legacyBody({ accuracy: -0.01 }),
    legacyBody({ accuracy: 1.01 }),
    legacyBody({ accuracy: 1e309 })
  ];
  for (const body of broken) {
    const response = await session.post("/api/v1/training-results", body);
    assert.equal(response.status, 400, `${JSON.stringify(body.accuracy)}: ${response.text}`);
    assert.equal(response.body.error.code, "INVALID_REQUEST");
  }
  // 先生が自分の生徒の分として送っても同じ。
  const byTeacher = await otherTeacher.post("/api/v1/training-results", legacyBody({ student_id: student.student_id, accuracy: 2 }));
  assert.equal(byTeacher.status, 400);
  assert.equal((await results(session)).length, 0, "nothing was saved");
  for (const accuracy of [0, 1]) {
    const ok = await session.post("/api/v1/training-results", legacyBody({ accuracy }));
    assert.equal(ok.status, 201, ok.text);
  }
});

test("GET /api/v1/progress carries the notebook summary for the teacher's note", async () => {
  const student = await addStudent(teacher, "すすみぐあい");
  const empty = await teacher.get(`/api/v1/progress?student_id=${student.student_id}`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.summary, { current_step_id: "doremi", current_step_stamps: 0, stamps_to_clear: 3, cleared_steps: 0 });
  assert.equal(empty.body.notebook_updated_at, null);

  const session = await joinedStudent(server, student.join_code);
  for (let i = 0; i < 4; i += 1) {
    const response = await session.post("/api/v1/training-results", d5({ step_id: i < 3 ? "doremi" : "five" }));
    assert.equal(response.status, 201, response.text);
  }
  const progress = await teacher.get(`/api/v1/progress?student_id=${student.student_id}`);
  assert.deepEqual(progress.body.summary, { current_step_id: "five", current_step_stamps: 1, stamps_to_clear: 3, cleared_steps: 1 });
  assert.equal(typeof progress.body.notebook_updated_at, "string");
  assert.equal(progress.body.progress.sessions, 4);
  // 生徒本人も自分の分は読める。ほかの先生は 403。
  assert.deepEqual((await session.get("/api/v1/progress")).body.summary, progress.body.summary);
  assert.equal((await otherTeacher.get(`/api/v1/progress?student_id=${student.student_id}`)).status, 403);
});

test("below 85% there is no stamp, and the third stamp opens the next step", async () => {
  const step = "lines";
  const low = await alice.post("/api/v1/training-results", d5({ step_id: step, correct_count: 10, accuracy: 0.833 }));
  assert.equal(low.status, 201);
  assert.equal(low.body.outcome.stamp_earned, false);
  assert.equal(low.body.notebook.steps[step].stamps, 0);
  let last;
  for (let i = 0; i < 3; i += 1) {
    last = await alice.post("/api/v1/training-results", d5({ step_id: step, total_questions: 20, correct_count: 17, accuracy: 0.85 }));
    assert.equal(last.body.outcome.stamp_earned, true, "85% earns a stamp");
  }
  assert.equal(last.body.outcome.step_cleared, true);
  assert.equal(last.body.outcome.next_step_id, "spaces");
  assert.equal(last.body.notebook.steps[step].stamps, 3);

  // doremi と five を終えれば、いまのステップは lines の次になる。
  for (const id of ["doremi", "five"]) {
    for (let i = 0; i < 3; i += 1) await alice.post("/api/v1/training-results", d5({ step_id: id }));
  }
  const summary = (await alice.get("/api/v1/notebook")).body.summary;
  assert.equal(summary.current_step_id, "spaces");
  assert.equal(summary.cleared_steps, 3);
});

test("an unknown step, song or note name is 400 and saves nothing", async () => {
  const before = await results(bob);
  const notebookBefore = (await bob.get("/api/v1/notebook")).body.notebook;
  const cases = [
    ["step_id", { step_id: "nope" }],
    ["song_id", { kind: "song", step_id: null, song_id: "nope" }],
    ["missed_notes", { missed_notes: ["H4"] }],
    ["weak_notes", { weak_notes: ["C6"] }],
    ["note_stats", { note_stats: { B3: { n: 1, ok: 1, ms: 100 } } }],
    ["sticker_id", { sticker_id: "unicorn" }],
    ["local_day", { local_day: "2026-02-30" }],
    ["local_day", { local_day: "2026/12/08" }],
    ["local_day", { local_day: undefined }],
    ["accuracy", { accuracy: 0.2 }],
    ["kind", { kind: "free" }]
  ];
  for (const [field, overrides] of cases) {
    const response = await bob.post("/api/v1/training-results", d5(overrides));
    assert.equal(response.status, 400, `${field}: ${response.text}`);
    assert.equal(response.body.error.code, "INVALID_REQUEST");
    assert.equal(response.body.error.details.field, field);
  }
  // D5 の項目があるのに client_result_id が無いものも、黙って手帳を飛ばさずに断る。
  const withoutId = await bob.post("/api/v1/training-results", { ...legacyBody(), kind: "step", step_id: "doremi" });
  assert.equal(withoutId.status, 400);
  assert.equal(withoutId.body.error.details.field, "client_result_id");

  assert.equal((await results(bob)).length, before.length, "no result was saved");
  assert.deepEqual((await bob.get("/api/v1/notebook")).body.notebook, notebookBefore);
});

// 生徒を作った時刻を過去にした生徒を、動いているサーバーと同じ DB へ足し、参加して入る。
// （画面からは作った時刻を選べない。DB は複数のプロセスで同時に開いてよい。AGENTS.md 10 章）
async function studentMadeDaysAgo(name, daysAgo) {
  const me = await teacher.get("/api/v1/me");
  const store = openDatabase(server.env.ONKAN_DB_PATH);
  let student;
  try {
    student = store.insertStudent({
      student_id: `stu_old_${process.pid}_${daysAgo}`,
      teacher_id: me.body.account.account_id,
      name,
      level: "初級",
      created_at: new Date(Date.now() - daysAgo * 86400000).toISOString()
    });
  } finally {
    store.close();
  }
  return { student, session: await joinedStudent(server, student.join_code) };
}

test("local_day is kept from the day before the student was made up to tomorrow (UTC); a well-formed day outside is saved as null", async () => {
  // 日付をまたぐ瞬間に走らせると日付の意味が変わるので、ずれたら細かい照合を飛ばす。
  const day = utcDay();
  const { student, session } = await studentMadeDaysAgo("ちはる", 40);
  const sent = new Map();
  // 遅れて届いた送り直し（3 日前・20 日前）と、生徒を作った日の前日まで、そのまま残る。
  for (const offset of [-41, -20, -3, -1, 0, 1]) {
    const response = await session.post("/api/v1/training-results", d5({ local_day: utcDay(offset) }));
    assert.equal(response.status, 201, `local_day ${offset}: ${response.text}`);
    if (utcDay() === day) assert.equal(response.body.result.local_day, utcDay(offset), `local_day ${offset} is kept`);
    sent.set(offset, response.body.result.training_result_id);
  }
  // 翌々日・ずっと先（未来）と、生徒を作る前（時計を戻した端末）は、断らずに local_day を null にする。
  for (const offset of [2, 30, -42, -400]) {
    const response = await session.post("/api/v1/training-results", d5({ local_day: utcDay(offset) }));
    assert.equal(response.status, 201, `local_day ${offset}: ${response.text}`);
    if (utcDay() === day) assert.equal(response.body.result.local_day, null, `local_day ${offset} is null`);
    assert.equal(response.body.outcome.stamp_earned, true, `local_day ${offset}: the stamp is counted`);
  }
  const saved = await results(session);
  assert.equal(saved.length, 10, "every result was saved");
  const notebook = (await teacher.get(`/api/v1/students/${student.student_id}/notebook`)).body.notebook;
  assert.equal(notebook.steps.doremi.stamps, 10, "stamps are counted for every result");
  assert.equal(notebook.note_stats.C4.n, 40, "note records are counted for every result");
  if (utcDay() === day) {
    // 幅の外の 4 件は、受け取った日（サーバーの UTC の日付）に数える。
    assert.deepEqual(notebook.days, {
      [utcDay(-41)]: 1, [utcDay(-20)]: 1, [utcDay(-3)]: 1, [utcDay(-1)]: 1, [utcDay(0)]: 5, [utcDay(1)]: 1
    });
    const progress = await teacher.get(`/api/v1/progress?student_id=${student.student_id}`);
    assert.equal(progress.status, 200);
    assert.equal(progress.body.progress.streak_days, 3, "yesterday, today and the device's tomorrow; the future days do not take over");
  }

  // 作ったばかりの生徒では、2 日前は生徒を作る前（null）、前日は残る。
  const fresh = await addStudent(teacher, "なつ");
  const natsu = await joinedStudent(server, fresh.join_code);
  const twoDaysAgo = await natsu.post("/api/v1/training-results", d5({ local_day: utcDay(-2) }));
  assert.equal(twoDaysAgo.status, 201, twoDaysAgo.text);
  if (utcDay() === day) assert.equal(twoDaysAgo.body.result.local_day, null);
  const yesterday = await natsu.post("/api/v1/training-results", d5({ local_day: utcDay(-1) }));
  assert.equal(yesterday.status, 201);
  if (utcDay() === day) assert.equal(yesterday.body.result.local_day, utcDay(-1));

  // 形の違う日付・実在しない日付・無い日付は、いままでどおり 400 で何も残さない。
  for (const value of ["2026-02-30", "2026-12-8", "12/08/2026", "", 20261208]) {
    const response = await session.post("/api/v1/training-results", d5({ local_day: value }));
    assert.equal(response.status, 400, `local_day ${JSON.stringify(value)}`);
    assert.equal(response.body.error.details.field, "local_day");
  }
  const missing = d5();
  delete missing.local_day;
  assert.equal((await session.post("/api/v1/training-results", missing)).status, 400);
  assert.equal((await results(session)).length, 10);
});

test("a resend of a saved client_result_id is answered before the body is checked, even if the body is no longer valid", async () => {
  const student = await addStudent(teacher, "はる");
  const haru = await joinedStudent(server, student.join_code);
  const first = d5();
  const created = await haru.post("/api/v1/training-results", first);
  assert.equal(created.status, 201, created.text);
  const savedId = created.body.result.training_result_id;
  const bobsHomework = await teacher.post("/api/v1/assignments", { student_id: bobId, title: "ボブの宿題", note_range: "C4-D4" });
  assert.equal(bobsHomework.status, 201);

  // 段階・曲・音名の一覧が変わった後や、いまは不正な本文で届いても、保存済みの結果を 200 で返す。
  const resends = [
    { ...first, step_id: "a-step-that-was-renamed" },
    { ...first, kind: "song", step_id: null, song_id: "a-song-that-was-removed" },
    { ...first, missed_notes: ["H9"], note_stats: { X1: { n: 1, ok: 1, ms: 1 } }, sticker_id: "gone" },
    { ...first, local_day: "not a day", accuracy: 0.123 },
    { ...first, kind: "assignment", step_id: null, assignment_id: bobsHomework.body.assignment.assignment_id },
    { ...first, assignment_id: 0 },
    { client_result_id: first.client_result_id }
  ];
  for (const resend of resends) {
    const response = await haru.post("/api/v1/training-results", resend);
    assert.equal(response.status, 200, `${JSON.stringify(resend).slice(0, 80)}: ${response.text}`);
    assert.equal(response.body.duplicate, true);
    assert.equal(response.body.result.training_result_id, savedId, "the saved result, not a new one");
    assert.equal(response.body.result.step_id, "doremi");
    assert.deepEqual(response.body.outcome, created.body.outcome);
    assert.equal(response.body.notebook.steps.doremi.stamps, 1);
  }
  // 先生は D5 の結果を送れない（WP-4b。F3 から 409）ので、自分の生徒の再送でも 409 で、保存済みの結果を返さない。
  // ほかの先生も、再送でも先に 409。
  const byTeacher = await teacher.post("/api/v1/training-results", { client_result_id: first.client_result_id, student_id: student.student_id });
  assert.equal(byTeacher.status, 409, byTeacher.text);
  assert.doesNotMatch(byTeacher.text, new RegExp(savedId));
  const byOtherTeacher = await otherTeacher.post("/api/v1/training-results", { client_result_id: first.client_result_id, student_id: student.student_id });
  assert.equal(byOtherTeacher.status, 409);
  assert.doesNotMatch(byOtherTeacher.text, new RegExp(savedId));
  // 別の生徒には再送ではないので、本文を検査する。
  const otherStudent = await bob.post("/api/v1/training-results", { ...first, step_id: "a-step-that-was-renamed" });
  assert.equal(otherStudent.status, 400);
  assert.equal(otherStudent.body.error.details.field, "step_id");
  assert.equal((await results(haru)).length, 1, "nothing new was saved");
});

test("assignment_id in a D5 result must be a non-empty string or empty", async () => {
  const student = await addStudent(teacher, "あき");
  const aki = await joinedStudent(server, student.join_code);
  for (const value of [0, false, true, 5, {}, ["asn_x"]]) {
    for (const kind of ["step", "assignment"]) {
      const response = await aki.post("/api/v1/training-results", d5({ kind, step_id: kind === "step" ? "doremi" : null, assignment_id: value }));
      assert.equal(response.status, 400, `${kind} ${JSON.stringify(value)}: ${response.text}`);
      assert.equal(response.body.error.details.field, "assignment_id");
    }
  }
  assert.equal((await results(aki)).length, 0, "nothing was saved");
  for (const value of ["", null]) {
    const response = await aki.post("/api/v1/training-results", d5({ assignment_id: value }));
    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.result.assignment_id, "");
  }
});

test("students read only their own notebook, and teachers only their students' notebooks", async () => {
  const own = await alice.get("/api/v1/notebook");
  assert.equal(own.status, 200);
  assert.equal(own.body.student_id, aliceId);
  assert.ok(own.body.updated_at);

  const byTeacher = await teacher.get(`/api/v1/students/${aliceId}/notebook`);
  assert.equal(byTeacher.status, 200);
  assert.deepEqual(byTeacher.body.notebook, own.body.notebook);
  assert.deepEqual(byTeacher.body.summary, own.body.summary);

  const refusals = [
    [otherTeacher, `/api/v1/students/${aliceId}/notebook`, 403, "another teacher"],
    [bob, `/api/v1/students/${aliceId}/notebook`, 403, "another student"],
    [alice, `/api/v1/students/${aliceId}/notebook`, 403, "the student through the teacher's route"],
    [teacher, "/api/v1/notebook", 403, "a teacher has no notebook of their own"],
    [teacher, "/api/v1/students/stu_nobody/notebook", 403, "an unknown student"],
    [createHttpSession(server.base), "/api/v1/notebook", 401, "not signed in"],
    [createHttpSession(server.base), `/api/v1/students/${aliceId}/notebook`, 401, "not signed in"]
  ];
  for (const [session, route, status, note] of refusals) {
    const response = await session.get(route);
    assert.equal(response.status, status, note);
    assert.ok(!response.text.includes("\"steps\""), `${note}: no notebook in the answer`);
  }

  // まだ練習していない生徒の手帳は空。
  const fresh = await addStudent(otherTeacher, "新しい生徒");
  const empty = await otherTeacher.get(`/api/v1/students/${fresh.student_id}/notebook`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.notebook, { version: 1, steps: {}, songs: {}, note_stats: {}, stickers: {}, days: {} });
  assert.equal(empty.body.summary.current_step_id, "doremi");
  assert.equal(empty.body.updated_at, null);

  // 別の生徒の分として結果を送ることもできない（D5 は先生からは 409、従来の形はほかの先生の生徒なので 403）。
  const forged = await otherTeacher.post("/api/v1/training-results", { ...d5(), student_id: aliceId });
  assert.equal(forged.status, 409);
  const forgedLegacy = await otherTeacher.post("/api/v1/training-results", legacyBody({ student_id: aliceId }));
  assert.equal(forgedLegacy.status, 403);
});

test("a result in the current screen's form is saved as before and leaves the notebook alone", async () => {
  const student = await addStudent(otherTeacher, "いまの画面");
  const session = await joinedStudent(server, student.join_code);
  const response = await session.post("/api/v1/training-results", legacyBody());
  assert.equal(response.status, 201, response.text);
  const saved = response.body.result;
  assert.equal(saved.student_id, student.student_id);
  assert.equal(saved.accuracy, 0.75);
  assert.deepEqual(saved.missed_notes, ["E4", "E4", "F4"]);
  assert.equal(saved.client_result_id, null);
  assert.equal(saved.local_day, null);
  assert.equal(response.body.notebook, undefined, "the answer is { result } as before");
  assert.deepEqual(Object.keys(response.body), ["result"]);
  const listed = await results(session);
  assert.deepEqual(listed, [saved], "the answer and the saved result are the same");
  // いまの画面の形には、音名の検査も掛けない（今までどおり）。
  const old = await session.post("/api/v1/training-results", legacyBody({ weak_notes: [{ note: "F5", count: 1 }], mode: "random_notes" }));
  assert.equal(old.status, 201);
  const notebook = await otherTeacher.get(`/api/v1/students/${student.student_id}/notebook`);
  assert.equal(notebook.body.updated_at, null, "the notebook is not touched");
  const progress = await otherTeacher.get(`/api/v1/progress?student_id=${student.student_id}`);
  assert.equal(progress.body.progress.sessions, 2);
  assert.equal(progress.body.progress.streak_days, 1);
});

test("a homework result needs the student's own homework", async () => {
  const assignment = await teacher.post("/api/v1/assignments", { student_id: aliceId, title: "ドとレ", note_range: "C4-D4" });
  assert.equal(assignment.status, 201);
  const id = assignment.body.assignment.assignment_id;
  const ok = await alice.post("/api/v1/training-results", d5({ kind: "assignment", step_id: null, assignment_id: id }));
  assert.equal(ok.status, 201, ok.text);
  assert.equal(ok.body.result.assignment_id, id);
  assert.equal(ok.body.outcome.stamp_earned, false, "homework is not a step");
  const other = await bob.post("/api/v1/training-results", d5({ kind: "assignment", step_id: null, assignment_id: id }));
  assert.equal(other.status, 403);
});

// マイグレーション 2 番まで（WP-3 の形）を当てた DB を作る。適用済みのマイグレーションは書き換えない決まり
// なので、いまの MIGRATIONS の 1 番と 2 番は WP-3 のものと同じである。
function createWp3Database(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  const at = "2026-12-08T00:00:00.000Z";
  db.exec(MIGRATIONS[0].sql);
  db.prepare("INSERT INTO schema_migrations VALUES (1, 'initial', ?)").run(at);
  db.prepare("INSERT INTO teachers (id, email, name, created_at) VALUES ('teacher_demo', 'teacher@example.com', 'デモ先生', ?)").run(at);
  db.prepare("INSERT INTO students (id, teacher_id, name, level, created_at) VALUES ('student_demo', 'teacher_demo', 'デモ生徒', '初級', ?)").run(at);
  db.exec(MIGRATIONS[1].sql);
  MIGRATIONS[1].up(db);
  db.prepare("INSERT INTO schema_migrations VALUES (2, 'auth', ?)").run(at);
  db.prepare(`INSERT INTO training_results (id, student_id, assignment_id, mode, total_questions, correct_count, accuracy, average_reaction_ms, weak_notes, missed_notes, created_at)
    VALUES ('trn_wp3', 'student_demo', NULL, 'single_notes', 12, 11, 0.917, 1300, '["C4"]', '["C4"]', '2026-12-07T10:00:00.000Z')`).run();
  db.close();
}

test("a WP-3 database (migrations 1 and 2, with results) gets the notebook table and keeps its records", async () => {
  const dbFile = path.join(tmpDir, "wp3.sqlite");
  createWp3Database(dbFile);
  const upgraded = await startOnkanServer({ port: PORTS.upgraded, dbFile, runtimeFile: path.join(tmpDir, "wp3-state.json") });
  servers.push(upgraded);
  const student = createHttpSession(upgraded.base);
  assert.equal((await student.post("/api/v1/auth/demo-login", { role: "student" })).status, 200);

  const kept = await results(student);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].training_result_id, "trn_wp3");
  assert.equal(kept[0].accuracy, 0.917);
  assert.deepEqual(kept[0].missed_notes, ["C4"]);
  assert.equal(kept[0].client_result_id, null);
  assert.equal(kept[0].kind, null);

  const empty = await student.get("/api/v1/notebook");
  assert.equal(empty.status, 200);
  assert.equal(empty.body.updated_at, null);
  const saved = await student.post("/api/v1/training-results", d5());
  assert.equal(saved.status, 201, saved.text);
  assert.equal(saved.body.notebook.steps.doremi.stamps, 1);
  const legacy = await student.post("/api/v1/training-results", legacyBody());
  assert.equal(legacy.status, 201);
  assert.equal((await results(student)).length, 3);

  await upgraded.stop();
  const db = new DatabaseSync(dbFile);
  try {
    const versions = db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((r) => r.version);
    assert.deepEqual(versions, [1, 2, 3, 4, 5]);
    const columns = db.prepare("PRAGMA table_info(training_results)").all().map((r) => r.name);
    for (const column of ["client_result_id", "kind", "step_id", "song_id", "local_day", "note_stats", "sticker_id", "input_counts", "mic_stats", "screen", "duration_ms", "outcome"]) {
      assert.ok(columns.includes(column), column);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notebooks").get().n, 1);
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'training_results_by_client_id'").get();
    assert.match(index.sql, /UNIQUE INDEX/);
  } finally {
    db.close();
  }
});
