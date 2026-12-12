// 曲集。誰もが知っている曲の旋律だけを、判定器の音域（C4〜E5）へ収めて載せる。
//
// 著作権: 作曲者の没後 70 年を過ぎた曲と、作者不詳の民謡・伝承曲だけを選んだ。
// 歌詞は載せない（日本語の訳詞には著作権が残っているものがある）。旋律の音高は
// 原曲どおりで、音域に収めるための移調だけをしている（移調した曲は key に書く）。
//
// 記法: "F#4q." = 音名 + 長さ。w 全 / h 二分 / q 四分 / e 八分 / s 十六分、末尾の "." は付点。
// 休符は "rq" "re" "rs" のように書く。小節は "|" で区切り、先頭の小節が短ければ弱起。

export const SONGS = [
  {
    id: "twinkle", title: "きらきら星", origin: "フランス民謡", level: 1, time: "4/4", key: "C", tempo: 96,
    note: "モーツァルトが変奏曲にしたことでも知られる旋律。同じ音が二つずつ続きます。",
    score: "C4q C4q G4q G4q | A4q A4q G4h | F4q F4q E4q E4q | D4q D4q C4h | G4q G4q F4q F4q | E4q E4q D4h | G4q G4q F4q F4q | E4q E4q D4h | C4q C4q G4q G4q | A4q A4q G4h | F4q F4q E4q E4q | D4q D4q C4h"
  },
  {
    id: "mary", title: "メリーさんのひつじ", origin: "アメリカ民謡", level: 1, time: "4/4", key: "C", tempo: 100,
    note: "ミ・レ・ドのとなり合う三つの音が中心。二分音符と全音符の長さにも気をつけて。",
    score: "E4q D4q C4q D4q | E4q E4q E4h | D4q D4q D4h | E4q G4q G4h | E4q D4q C4q D4q | E4q E4q E4q E4q | D4q D4q E4q D4q | C4w"
  },
  {
    id: "butterfly", title: "ちょうちょう", origin: "ドイツ民謡", level: 1, time: "4/4", key: "C", tempo: 104,
    note: "ソから始まって下へおりる形。三度（線から線）のとびが何度も出てきます。",
    score: "G4q E4q E4h | F4q D4q D4h | C4q D4q E4q F4q | G4q G4q G4h | G4q E4q E4h | F4q D4q D4h | C4q E4q G4q G4q | C4w"
  },
  {
    id: "frogs", title: "かえるの合唱", origin: "ドイツ民謡", level: 2, time: "4/4", key: "C", tempo: 100,
    note: "ドレミファミレド。休符のところは弾かずに待ちます。後半の八分音符は二つずつ連桁でつながっています。",
    score: "C4q D4q E4q F4q | E4q D4q C4h | E4q F4q G4q A4q | G4q F4q E4h | C4q rq C4q rq | C4q rq C4q rq | C4e C4e D4e D4e E4e E4e F4e F4e | E4q D4q C4h"
  },
  {
    id: "joy", title: "よろこびの歌", origin: "ベートーヴェン「交響曲第9番」より", level: 2, time: "4/4", key: "C", tempo: 100,
    note: "階段のように一つずつ動く旋律。付点四分音符と八分音符の組み合わせが出てきます。",
    score: "E4q E4q F4q G4q | G4q F4q E4q D4q | C4q C4q D4q E4q | E4q. D4e D4h | E4q E4q F4q G4q | G4q F4q E4q D4q | C4q C4q D4q E4q | D4q. C4e C4h"
  },
  {
    id: "london", title: "ロンドン橋", origin: "イギリス民謡", level: 2, time: "4/4", key: "C", tempo: 108,
    note: "ソラソファ ミファソ。付点のリズムで始まります。",
    score: "G4q. A4e G4q F4q | E4q F4q G4h | D4q E4q F4h | E4q F4q G4h | G4q. A4e G4q F4q | E4q F4q G4h | D4h G4h | E4q C4h."
  },
  {
    id: "jacques", title: "フレール・ジャック", origin: "フランス民謡（ト長調）", level: 3, time: "4/4", key: "G", tempo: 104,
    note: "ト長調。調号の ♯ はファにつきますが、この曲にファは出てきません。高いレ・ミまで上がります。",
    score: "G4q A4q B4q G4q | G4q A4q B4q G4q | B4q C5q D5h | B4q C5q D5h | D5e E5e D5e C5e B4q G4q | D5e E5e D5e C5e B4q G4q | G4q D4q G4h | G4q D4q G4h"
  },
  {
    id: "jingle", title: "ジングル・ベル", origin: "J. ピアポント", level: 3, time: "4/4", key: "C", tempo: 120,
    note: "ミが何度も続くので、数えながら読みましょう。付点四分と八分のリズムも出てきます。",
    score: "E4q E4q E4h | E4q E4q E4h | E4q G4q C4q. D4e | E4w | F4q F4q F4q. F4e | F4q E4q E4q E4e E4e | E4q D4q D4q E4q | D4h G4h | E4q E4q E4h | E4q E4q E4h | E4q G4q C4q. D4e | E4w | F4q F4q F4q F4q | F4q E4q E4q E4e E4e | G4q G4q F4q D4q | C4w"
  },
  {
    id: "yankee", title: "アルプス一万尺", origin: "アメリカ民謡（ト長調）", level: 4, time: "4/4", key: "G", tempo: 112,
    note: "ト長調。調号の ♯ があるので、ファはすべてファ♯（黒鍵）で弾きます。",
    score: "G4q G4q A4q B4q | G4q B4q A4q D4q | G4q G4q A4q B4q | G4h F#4h | G4q G4q A4q B4q | C5q B4q A4q G4q | F#4q D4q E4q F#4q | G4h G4h"
  },
  {
    id: "goinghome", title: "家路", origin: "ドヴォルザーク「新世界より」", level: 4, time: "4/4", key: "C", tempo: 60,
    note: "ゆっくりした旋律。付点のリズムと、全音符で長くのばす音に注意して。",
    score: "E4q. G4e G4h | E4q. D4e C4h | D4q. E4e G4q. E4e | D4w | E4q. G4e G4h | E4q. D4e C4h | D4q. E4e D4q. C4e | C4w"
  },
  {
    id: "elise", title: "エリーゼのために（冒頭）", origin: "ベートーヴェン", level: 5, time: "3/8", key: "C", tempo: 72,
    note: "十六分音符が連桁でつながります。レ♯ のあとのレには ♮（ナチュラル）がついて、元の高さへ戻ります。",
    score: "E5s D#5s | E5s D#5s E5s B4s D5s C5s | A4e rs C4s E4s A4s | B4e rs E4s G#4s B4s | C5e rs E4s E5s D#5s | E5s D#5s E5s B4s D5s C5s | A4e rs C4s E4s A4s | B4e rs E4s C5s B4s | A4q."
  }
];

const DUR = { w: 4, "h.": 3, h: 2, "q.": 1.5, q: 1, "e.": 0.75, e: 0.5, s: 0.25 };

export function durationOf(code) {
  return DUR[code] || 1;
}

/** 楽譜の文字列を小節の配列にする。 */
export function parseScore(text) {
  return text.split("|").map((bar) => bar.trim().split(/\s+/).filter(Boolean).map((tok) => {
    const rest = /^r(w|h\.?|q\.?|e\.?|s)$/.exec(tok);
    if (rest) return { rest: true, dur: rest[1] };
    const m = /^([A-G]#?\d)(w|h\.?|q\.?|e\.?|s)$/.exec(tok);
    if (!m) throw new Error(`bad token ${tok}`);
    return { note: m[1], dur: m[2] };
  }));
}

export function songById(id) {
  return SONGS.find((s) => s.id === id) || null;
}

export function songNotes(song) {
  return parseScore(song.score).flat().filter((i) => !i.rest).map((i) => i.note);
}

/** 1 ページに載せる小節。弱起の小節は次の小節と同じページに載せる。 */
export function songPages(song, perPage = 2) {
  const bars = parseScore(song.score);
  const [num, den] = song.time.split("/").map(Number);
  const full = (num * 4) / den;
  const pages = [];
  let i = 0;
  if (bars.length && bars[0].reduce((a, it) => a + durationOf(it.dur), 0) < full - 1e-9) {
    pages.push(bars.slice(0, perPage + 1));
    i = perPage + 1;
  }
  for (; i < bars.length; i += perPage) pages.push(bars.slice(i, i + perPage));
  return pages;
}
