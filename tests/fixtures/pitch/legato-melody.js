"use strict";

/**
 * 実録音の打鍵をレガートで並べ直した旋律（半合成）。
 * 生成は scripts/build_legato_fixture.js。notes は旋律ごとの発音時刻と音。
 */

module.exports = {
  "sample_rate": 48000,
  "mode": "legato",
  "ioi_ms": 300,
  "file": "legato-melody.wav",
  "items": [
    {
      "device": "R5G",
      "timbre": "electronic_piano_1",
      "offset_samples": 0,
      "length_samples": 388800,
      "notes": [
        {
          "onset_ms": 1600,
          "midi": 74
        },
        {
          "onset_ms": 1900,
          "midi": 61
        },
        {
          "onset_ms": 2200,
          "midi": 73
        },
        {
          "onset_ms": 2500,
          "midi": 72
        },
        {
          "onset_ms": 2800,
          "midi": 75
        },
        {
          "onset_ms": 3100,
          "midi": 74
        },
        {
          "onset_ms": 3400,
          "midi": 60
        },
        {
          "onset_ms": 3700,
          "midi": 62
        },
        {
          "onset_ms": 4000,
          "midi": 73
        },
        {
          "onset_ms": 4300,
          "midi": 63
        },
        {
          "onset_ms": 4600,
          "midi": 73
        },
        {
          "onset_ms": 4900,
          "midi": 72
        },
        {
          "onset_ms": 5200,
          "midi": 60
        },
        {
          "onset_ms": 5500,
          "midi": 62
        }
      ]
    },
    {
      "device": "chromebook",
      "timbre": "grand_piano_2",
      "offset_samples": 388800,
      "length_samples": 388800,
      "notes": [
        {
          "onset_ms": 1600,
          "midi": 72
        },
        {
          "onset_ms": 1900,
          "midi": 60
        },
        {
          "onset_ms": 2200,
          "midi": 72
        },
        {
          "onset_ms": 2500,
          "midi": 64
        },
        {
          "onset_ms": 2800,
          "midi": 73
        },
        {
          "onset_ms": 3100,
          "midi": 72
        },
        {
          "onset_ms": 3400,
          "midi": 60
        },
        {
          "onset_ms": 3700,
          "midi": 61
        },
        {
          "onset_ms": 4000,
          "midi": 64
        },
        {
          "onset_ms": 4300,
          "midi": 63
        },
        {
          "onset_ms": 4600,
          "midi": 64
        },
        {
          "onset_ms": 4900,
          "midi": 61
        },
        {
          "onset_ms": 5200,
          "midi": 60
        },
        {
          "onset_ms": 5500,
          "midi": 61
        }
      ]
    }
  ]
};
