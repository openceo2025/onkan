import { HISTORIC_ADDENDUM } from "./rhythm-catalog.js";

// 昔の刊本を照合し、旋律だけをこのゲーム用に採譜。歌詞・録音・現代の編曲は取り込まない。
// 書誌・採用箇所・移調・日米の保護期間の判断: docs/RHYTHM_PUBLIC_DOMAIN.md。
//
// q=四分、e=八分、s=十六分、h=二分、w=全。付点は末尾 "."、r は休符。
// 連符・タイなど定型でない長さは :分子/分母（四分音符が1）。
// 音名は等分平均律の鍵盤の表記。「|」はメモ用で、ゲームの進行には影響しない。
const LENGTHS = Object.freeze({ w: 4, h: 2, q: 1, e: 0.5, s: 0.25 });

export function melodyParts(text) {
  let at = 0;
  const notes = [];
  for (const token of text.split(/[\s|]+/).filter(Boolean)) {
    const m = /^(r|[A-G]#?[45])(?:([whqes])(\.?)|:([1-9]\d{0,2})\/([1-9]\d?))$/.exec(token);
    if (!m) throw new RangeError("unreadable rhythm event: " + token);
    const [, note, duration, dotted, numerator, denominator] = m;
    const length = duration ? LENGTHS[duration] * (dotted ? 1.5 : 1) : Number(numerator) / Number(denominator);
    if (length < 1 / 96 || length > 16) throw new RangeError("rhythm duration out of range: " + token);
    if (note !== "r") notes.push({ at, note, length });
    at += length;
  }
  if (notes.length < 2) throw new RangeError("a phrase needs notes");
  const shortestGap = Math.min(...notes.slice(1).map((n, i) => n.at - notes[i].at));
  return { notes, shortestGap, total: at };
}

function song(id, name, category, composer, died, published, bpm, previewBpm, section, aliases, phrase) {
  return Object.freeze({ id, name, category, composer, died, published, bpm, previewBpm, section, aliases, phrase });
}

export const MELODIES = Object.freeze([
  song("twinkle", "きらきら星", "classical", "フランス伝承曲／モーツァルト", 1791, 1785, 108, 108, "変奏曲の主題", "きらきらぼし Mozart Ah vous dirai-je maman K265",
    "C4q C4q G4q G4q A4q A4q G4h | F4q F4q E4q E4q D4q D4q C4h | G4q G4q F4q F4q E4q E4q D4h | G4q G4q F4q F4q E4q E4q D4h"),
  song("joy", "よろこびの歌", "classical", "ベートーヴェン", 1827, 1826, 120, 108, "交響曲第9番の主題", "喜びの歌 歓喜の歌 第九 Ode to Joy Beethoven",
    "E4q E4q F4q G4q | G4q F4q E4q D4q | C4q C4q D4q E4q | E4q. D4e D4h | E4q E4q F4q G4q | G4q F4q E4q D4q | C4q C4q D4q E4q | D4q. C4e C4h"),
  song("minuet", "メヌエット ト長調", "classical", "クリスティアン・ペツォールト", 1733, 1894, 118, 121, "BWV Anh.114 冒頭", "Pezold Petzold ペツォルト バッハ Minuet Bach",
    "A4q D4e E4e F#4e G4e | A4q D4q D4q | B4q G4e A4e B4e C#5e | D5q D4q D4q | G4q A4e G4e F#4e E4e | F#4q G4e F#4e E4e D4e | E4q F#4e E4e D4e C#4e | D4h"),
  song("elise", "エリーゼのために", "classical", "ベートーヴェン", 1827, 1867, 122, 72, "WoO 59 冒頭", "Beethoven Fur Für Elise エリーゼ",
    "E5s D#5s | E5s D#5s E5s B4s D5s C5s | A4e rs C4s E4s A4s | B4e rs E4s G#4s B4s | C5e rs E4s E5s D#5s | E5s D#5s E5s B4s D5s C5s | A4e"),
  song("largo", "家路（新世界より）", "classical", "ドヴォルザーク", 1904, 1894, 110, 58, "第2楽章ラルゴ 主題", "家路 いえじ 新世界から 新世界 Dvorak Dvořák Going Home Largo",
    "E4q. G4e G4h | E4q. D4e C4h | D4q. E4e G4q. E4e | D4w | E4q. G4e G4h | E4q. D4e C4h | D4q. E4e D4q. C4e | C4w"),
  song("morning", "朝（ペール・ギュント）", "classical", "グリーグ", 1907, 1888, 116, 112, "Op.46 第1曲 冒頭", "Morning Mood Grieg あさ ペールギュント",
    "G4e E4e D4e C4e D4e E4e | G4e E4e D4e C4e D4s E4s D4s E4s | G4e E4e G4e A4e E4e A4e | G4e E4e D4e C4q re"),

  song("lullaby", "ブラームスの子守歌", "classical", "ブラームス", 1897, 1868, 105, 82, "Op.49-4 歌唱旋律の冒頭", "こもりうた Brahms Wiegenlied Lullaby",
    "E4e E4e | G4q. E4e E4q | G4q rq E4e G4e | C5q B4q. A4e | A4q G4q E4e F4e | F4q E4q E4e F4e | F4q"),
  song("butterfly", "ちょうちょう", "world", "ドイツ伝承曲", null, 1881, 112, 102, "『小学唱歌集』第17曲", "蝶々 蝶ちょう Butterfly Hänschen Klein",
    "G4q E4q E4h | F4q D4q D4h | C4q D4q E4q F4q | G4q G4q G4h | G4q E4q E4h | F4q D4q D4h | C4q E4q G4q G4q | C4w"),
  song("hotaru", "蛍の光", "world", "スコットランド伝承曲", null, 1881, 106, 80, "『小学唱歌集』螢", "ほたるのひかり ほたるの光 Auld Lang Syne 蛍",
    "C4q | F4q. F4e F4q A4q | G4q. F4e G4q A4e G4e | F4q. F4e A4q C5q | D5h. D5q | C5q. A4e A4q F4q | G4q. F4e G4q A4e G4e | F4q. D4e D4q C4q | F4h."),
  song("susanna", "おおスザンナ", "world", "スティーブン・フォスター", 1864, 1848, 124, 114, "歌唱旋律の冒頭", "オースザンナ Oh Susanna Foster",
    "C4e | E4e G4e G4e. A4s G4e E4e C4e. D4s | E4e E4e D4e. C4s D4q re C4e | E4e G4e G4e. A4s G4e E4e re C4e | E4e E4e D4e. C4s D4q"),
  song("jingle", "ジングル・ベル", "world", "ジェームズ・ピアポント", 1893, 1857, 122, 118, "1857年の曲の冒頭", "ジングルベル Jingle Bells Pierpont クリスマス The One Horse Open Sleigh",
    "D4e | D4e B4e A4e G4e | D4q re D4e | D4e B4e A4e G4e | E4q. E4e | E4e C5e B4e A4e | F#4q. F#4e | D5e D5e C5e A4e | B4q."),

  song("dream", "夢路より", "world", "スティーブン・フォスター", 1864, 1864, 120, 105, "歌唱旋律の冒頭", "ゆめじより 夢見る人 Beautiful Dreamer フォスター Foster",
    "C5e B4e C5e G4q. E4q. | D4e C#4e D4e A4h. | G4e B4e A4e A4e G4e F4e F4e E4e D4e | E4h."),
  song("grace", "アメイジング・グレイス", "world", "米国伝承曲 New Britain", null, 1835, 108, 82, "歴史的な歌集の旋律", "アメージンググレイス Amazing Grace ニューブリテン New Britain",
    "C4q | F4h A4e F4e | A4h G4q | F4h D4q | C4h C4q | F4h A4e F4e | A4h G4e A4e | C5h."),
  song("mice", "3びきのねずみ", "world", "イギリス伝承曲", null, 1877, 116, 132, "『The Baby’s Opera』冒頭", "三びきのねずみ 3匹のねずみ Three Blind Mice",
    "E4q. D4q. | C4h re re | G4q. F4e E4e F4e | E4q. re re G4e | C5e C5e C5e B4e A4e B4e | C5q G4e G4q G4e"),
  song("mulberry", "桑の木のまわりで", "world", "イギリス伝承曲", null, 1877, 112, 132, "『The Baby’s Opera』冒頭", "くわの木 マルベリー Mulberry Bush Here We Go Round",
    "G4e G4e G4e G4q A4e | D5q B4e G4q G4e | A4q A4e A4q B4e | A4q G4e E4q."),

  song("harugakita", "春が来た", "japan", "岡野貞一", 1941, 1912, 122, 120, "第3学年用 冒頭", "春がきた はるがきた 岡野貞一 Haru ga kita",
    "G4q E4e F4e G4q A4q | G4q E4e F4e G4q C5q | A4q G4q E4q. C4e | D4h. rq | G4q A4e G4e E4q G4q | C5q D5e C5e A4q C5q | G4q E5q D5q. G4e | C5h."),
  song("ogawa", "春の小川", "japan", "岡野貞一", 1941, 1912, 110, 104, "第4学年用 冒頭", "はるのおがわ ハルノオガワ",
    "E4q G4q A4q G4q | E4q G4q C5q C5q | A4q A4q G4q E4q | C4q D4q E4q rq | E4q G4q A4q G4q | E4q G4q C5q C5q | A4q A4q G4q E4q | D4q E4q C4q"),
  song("oborozuki", "朧月夜", "japan", "岡野貞一", 1941, 1914, 112, 72, "第6学年用 冒頭", "おぼろづきよ おぼろ月夜 オボロツキヨ Oborozukiyo",
    "E4e E4e | C4q. D4e E4e G4e | G4e A4e G4q D4q | E4q. C4e D4e G4e | E4h"),
  song("furusato", "故郷", "japan", "岡野貞一", 1941, 1914, 112, 80, "第6学年用 冒頭", "ふるさと フルサト 古里 Furusato",
    "C4q C4q C4q | D4q. E4e D4q | E4q E4q F4q | G4h rq | E4q F4q G4q | E4q. F4e E4q | D4q D4q C4q | D4h"),
  song("momiji", "紅葉", "japan", "岡野貞一", 1941, 1911, 112, 92, "第2学年用 冒頭", "もみじ モミジ Momiji こうよう",
    "A4q G4e F4e G4q A4q | F4h C4q rq | F4q E4e F4e G4q C5q | A4q G4e F4e G4q rq | A4q G4e F4e G4q A4q | F4h C4q rq | F4q E4e F4e G4q C5q | A4q G4q F4q"),
  ...HISTORIC_ADDENDUM.map((args) => song(...args))
]);
