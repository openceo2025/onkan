"use strict";

// 段階・曲・シールの ID と音名は、サーバーの手帳（notebooks.data）と練習結果（training_results）のキーとして
// 残る（AGENTS.md 10 章「手帳」、計画書 D5）。変えたり消したりすると、
//   - 端末の置き場に残っている、まだ一度も届いていない結果が検査で 400 になり、置き場から外れて消える
//     （保存済みの再送は検査より前に 200 で答えるが、届いていない結果は検査を通らない）。
//   - 手帳のキーが孤立し、いまのステップが後戻りして見える（WP-4a の確認で実測）。
// ここでは、2026-12-08 時点にある一覧の「全部がまだあること」を確かめる。足すのは自由（完全一致にはしない）。
// 確かめるのは、サーバーが実際に使う基準（server/notebook.js の loadRules。画面と同じ ui/ のモジュール）。

const test = require("node:test");
const assert = require("node:assert/strict");
const notebooks = require("../server/notebook");

const KEPT = Object.freeze({
  stepIds: ["doremi", "five", "lines", "spaces", "staff", "steps", "leaps", "sharps", "sight"],
  songIds: ["twinkle", "mary", "butterfly", "frogs", "joy", "london", "jacques", "jingle", "yankee", "goinghome", "elise"],
  stickerIds: [
    "gclef-gold", "quarter-rose", "eighth-sky", "beam-mint", "sharp-violet", "fermata-gold",
    "fclef-ink", "half-lemon", "whole-pearl", "segno-rose", "coda-sky", "repeat-mint"
  ],
  notes: ["C4", "C#4", "D4", "D#4", "E4", "F4", "F#4", "G4", "G#4", "A4", "A#4", "B4", "C5", "C#5", "D5", "D#5", "E5"]
});

const WHERE = {
  stepIds: "ui/curriculum.js の STEPS の id",
  songIds: "ui/songs.js の SONGS の id",
  stickerIds: "ui/marks.js の STICKERS の id",
  notes: "ui/curriculum.js の ALL_NOTES"
};

test("the step, song and sticker ids and the note names that notebooks and results use are all still there", async () => {
  const rules = await notebooks.loadRules();
  for (const [key, kept] of Object.entries(KEPT)) {
    const now = new Set(rules[key]);
    const missing = kept.filter((id) => !now.has(id));
    assert.deepEqual(missing, [],
      `${WHERE[key]} から ${missing.join(", ")} が無くなった。これは手帳と練習結果のキーなので、変えたり消したりすると、`
      + "置き場に残っている結果が 400 で失われ、手帳のキーが孤立する。変えるなら、server/db.js の MIGRATIONS に"
      + "移し替えのマイグレーション（手帳の notebooks.data と training_results の step_id・song_id・sticker_id・"
      + "音名を書き換えるもの）を書き、このテストの一覧も同じコミットで直すこと。");
  }
});

test("the kept lists are checked against what the server reads, not against a copy", async () => {
  // 一覧を書き写した値と比べているだけなら、ui/ を変えても落ちない。loadRules が ui/ を読んでいることを
  // 1 つだけ外した写しで確かめる（buildRules に渡す curriculum の STEPS から先頭を除く）。
  const curriculum = await import("../ui/curriculum.js");
  const songs = await import("../ui/songs.js");
  const marks = await import("../ui/marks.js");
  const trimmed = notebooks.buildRules({
    curriculum: { ...curriculum, STEPS: curriculum.STEPS.slice(1) },
    songs,
    marks
  });
  assert.ok(!trimmed.stepIds.includes(KEPT.stepIds[0]), "a removed step would be noticed");
});
