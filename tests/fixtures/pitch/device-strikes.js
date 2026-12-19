"use strict";

/**
 * 実音の回帰フィクスチャ。
 *
 * 3 台の端末で同時収録した同じ演奏から、3 台が独立に同じ音名を出した打鍵だけを
 * 抜き出したものである。正解ラベルはその一致そのものであり、出題列にも
 * 打鍵ミスにも依存しない。合成音では出ない実マイク・実室内の性質を、
 * 係数を触ったときの退行検出へ持ち込むために置いてある。
 *
 * 生成は scripts/build_device_strike_fixture.js。生録音は repo へ入れない。
 */

module.exports = {
  "sample_rate": 48000,
  "pre_ms": 300,
  "post_ms": 420,
  "clip_samples": 34560,
  "devices": [
    {
      "label": "p20lite",
      "file": "device-strikes-p20lite.wav",
      "items": [
        {
          "note": "C4",
          "index": 0,
          "attack_offset_samples": 14400,
          "margin": 0.2922
        },
        {
          "note": "C#4",
          "index": 1,
          "attack_offset_samples": 14400,
          "margin": 0.4068
        },
        {
          "note": "D4",
          "index": 2,
          "attack_offset_samples": 14400,
          "margin": 0.4562
        },
        {
          "note": "D#4",
          "index": 3,
          "attack_offset_samples": 14400,
          "margin": 0.3875
        },
        {
          "note": "E4",
          "index": 4,
          "attack_offset_samples": 14400,
          "margin": 0.1158
        },
        {
          "note": "F4",
          "index": 5,
          "attack_offset_samples": 14400,
          "margin": 0.1064
        },
        {
          "note": "F#4",
          "index": 6,
          "attack_offset_samples": 14400,
          "margin": 0.104
        },
        {
          "note": "G4",
          "index": 7,
          "attack_offset_samples": 14400,
          "margin": 0.1114
        },
        {
          "note": "G#4",
          "index": 8,
          "attack_offset_samples": 14400,
          "margin": 0.0978
        },
        {
          "note": "A4",
          "index": 9,
          "attack_offset_samples": 14400,
          "margin": 0.1138
        },
        {
          "note": "A#4",
          "index": 10,
          "attack_offset_samples": 14400,
          "margin": 0.1159
        },
        {
          "note": "B4",
          "index": 11,
          "attack_offset_samples": 14400,
          "margin": 0.1237
        },
        {
          "note": "C5",
          "index": 12,
          "attack_offset_samples": 14400,
          "margin": 0.1412
        },
        {
          "note": "C#5",
          "index": 13,
          "attack_offset_samples": 14400,
          "margin": 0.1159
        },
        {
          "note": "D5",
          "index": 14,
          "attack_offset_samples": 14400,
          "margin": 0.1126
        },
        {
          "note": "D#5",
          "index": 15,
          "attack_offset_samples": 14400,
          "margin": 0.1686
        },
        {
          "note": "E5",
          "index": 16,
          "attack_offset_samples": 14400,
          "margin": 0.2239
        }
      ]
    },
    {
      "label": "R5G",
      "file": "device-strikes-R5G.wav",
      "items": [
        {
          "note": "C4",
          "index": 0,
          "attack_offset_samples": 14400,
          "margin": 0.259
        },
        {
          "note": "C#4",
          "index": 1,
          "attack_offset_samples": 14400,
          "margin": 0.425
        },
        {
          "note": "D4",
          "index": 2,
          "attack_offset_samples": 14400,
          "margin": 0.4538
        },
        {
          "note": "D#4",
          "index": 3,
          "attack_offset_samples": 14400,
          "margin": 0.2619
        },
        {
          "note": "E4",
          "index": 4,
          "attack_offset_samples": 14400,
          "margin": 0.1136
        },
        {
          "note": "F4",
          "index": 5,
          "attack_offset_samples": 14400,
          "margin": 0.1088
        },
        {
          "note": "F#4",
          "index": 6,
          "attack_offset_samples": 14400,
          "margin": 0.1124
        },
        {
          "note": "G4",
          "index": 7,
          "attack_offset_samples": 14400,
          "margin": 0.1048
        },
        {
          "note": "G#4",
          "index": 8,
          "attack_offset_samples": 14400,
          "margin": 0.1023
        },
        {
          "note": "A4",
          "index": 9,
          "attack_offset_samples": 14400,
          "margin": 0.1214
        },
        {
          "note": "A#4",
          "index": 10,
          "attack_offset_samples": 14400,
          "margin": 0.112
        },
        {
          "note": "B4",
          "index": 11,
          "attack_offset_samples": 14400,
          "margin": 0.116
        },
        {
          "note": "C5",
          "index": 12,
          "attack_offset_samples": 14400,
          "margin": 0.142
        },
        {
          "note": "C#5",
          "index": 13,
          "attack_offset_samples": 14400,
          "margin": 0.1114
        },
        {
          "note": "D5",
          "index": 14,
          "attack_offset_samples": 14400,
          "margin": 0.1822
        },
        {
          "note": "D#5",
          "index": 15,
          "attack_offset_samples": 14400,
          "margin": 0.1622
        },
        {
          "note": "E5",
          "index": 16,
          "attack_offset_samples": 14400,
          "margin": 0.1837
        }
      ]
    },
    {
      "label": "chromebook",
      "file": "device-strikes-chromebook.wav",
      "items": [
        {
          "note": "C4",
          "index": 0,
          "attack_offset_samples": 14400,
          "margin": 0.2617
        },
        {
          "note": "C#4",
          "index": 1,
          "attack_offset_samples": 14400,
          "margin": 0.3716
        },
        {
          "note": "D4",
          "index": 2,
          "attack_offset_samples": 14400,
          "margin": 0.4235
        },
        {
          "note": "D#4",
          "index": 3,
          "attack_offset_samples": 14400,
          "margin": 0.3465
        },
        {
          "note": "E4",
          "index": 4,
          "attack_offset_samples": 14400,
          "margin": 0.1073
        },
        {
          "note": "F4",
          "index": 5,
          "attack_offset_samples": 14400,
          "margin": 0.1009
        },
        {
          "note": "F#4",
          "index": 6,
          "attack_offset_samples": 14400,
          "margin": 0.1101
        },
        {
          "note": "G4",
          "index": 7,
          "attack_offset_samples": 14400,
          "margin": 0.1194
        },
        {
          "note": "G#4",
          "index": 8,
          "attack_offset_samples": 14400,
          "margin": 0.0998
        },
        {
          "note": "A4",
          "index": 9,
          "attack_offset_samples": 14400,
          "margin": 0.1093
        },
        {
          "note": "A#4",
          "index": 10,
          "attack_offset_samples": 14400,
          "margin": 0.1287
        },
        {
          "note": "B4",
          "index": 11,
          "attack_offset_samples": 14400,
          "margin": 0.1232
        },
        {
          "note": "C5",
          "index": 12,
          "attack_offset_samples": 14400,
          "margin": 0.1307
        },
        {
          "note": "C#5",
          "index": 13,
          "attack_offset_samples": 14400,
          "margin": 0.1388
        },
        {
          "note": "D5",
          "index": 14,
          "attack_offset_samples": 14400,
          "margin": 0.1731
        },
        {
          "note": "D#5",
          "index": 15,
          "attack_offset_samples": 14400,
          "margin": 0.1838
        },
        {
          "note": "E5",
          "index": 16,
          "attack_offset_samples": 14400,
          "margin": 0.1419
        }
      ]
    }
  ]
};
