"use strict";

// 曲集（ui/songs.js）の検査。判定器が聴ける音域に収まっていること、小節の長さが拍子と
// 合っていること、ページ分けで音が抜けたり入れ替わったりしないことを固定する。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT = path.join(__dirname, "..");
const load = () => import(pathToFileURL(path.join(ROOT, "ui", "songs.js")).href);

const LETTER = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
function midiOf(note) {
  const m = /^([A-G])(#?)(\d)$/.exec(note);
  return (Number(m[3]) + 1) * 12 + LETTER[m[1]] + (m[2] ? 1 : 0);
}

test("曲は 10 曲以上あり、すべて判定器の受理音域（C4〜E5）に収まる", async () => {
  const { SONGS, songNotes } = await load();
  assert.ok(SONGS.length >= 10);
  assert.equal(new Set(SONGS.map((s) => s.id)).size, SONGS.length);
  for (const song of SONGS) {
    for (const note of songNotes(song)) {
      const m = midiOf(note);
      assert.ok(m >= 60 && m <= 76, `${song.id}: ${note} は C4〜E5 の外`);
    }
    assert.ok(song.title && song.origin && song.time && song.key && song.tempo > 0, song.id);
    assert.ok(!("lyrics" in song), `${song.id}: 歌詞は載せない`);
  }
});

test("小節の長さが拍子と合う（弱起と終わりの小節だけは短くてよい）", async () => {
  const { SONGS, parseScore, durationOf } = await load();
  for (const song of SONGS) {
    const [n, d] = song.time.split("/").map(Number);
    const full = (n * 4) / d;
    const bars = parseScore(song.score);
    bars.forEach((bar, i) => {
      const len = bar.reduce((a, it) => a + durationOf(it.dur), 0);
      if (i === 0 || i === bars.length - 1) assert.ok(len <= full + 1e-9, `${song.id} 小節${i + 1}: ${len}`);
      else assert.ok(Math.abs(len - full) < 1e-9, `${song.id} 小節${i + 1}: ${len} ≠ ${full}`);
    });
  }
});

test("ページ分けで音が抜けず、順番も変わらない", async () => {
  const { SONGS, songPages, songNotes } = await load();
  for (const song of SONGS) {
    for (const perPage of [1, 2]) {
      const pages = songPages(song, perPage);
      const flat = pages.flat(2).filter((i) => !i.rest).map((i) => i.note);
      assert.deepEqual(flat, songNotes(song), `${song.id} perPage=${perPage}`);
      assert.ok(pages.every((p) => p.length >= 1));
    }
  }
});

test("曲集のファイルは静的配信の allowlist に載っている", () => {
  const server = fs.readFileSync(path.join(ROOT, "server", "server.js"), "utf8");
  assert.match(server, /"\/ui\/songs\.js"/);
});
