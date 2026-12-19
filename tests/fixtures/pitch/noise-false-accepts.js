"use strict";

/**
 * 生活雑音のうち、受理条件を外した状態では音名付きの答えが出てしまう箇所。
 * 何も弾いていないので正解は常に「検出しない」である。
 * 生成は scripts/build_noise_fixture.js。
 */

module.exports = {
  "sample_rate": 48000,
  "pre_ms": 300,
  "post_ms": 420,
  "clip_samples": 34560,
  "devices": [
    {
      "label": "R5G",
      "file": "noise-false-accepts-R5G.wav",
      "items": [
        {
          "index": 0,
          "attack_offset_samples": 14400,
          "heard_as": "C4"
        },
        {
          "index": 1,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 2,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 3,
          "attack_offset_samples": 14400,
          "heard_as": "D#5"
        },
        {
          "index": 4,
          "attack_offset_samples": 14400,
          "heard_as": "A4"
        },
        {
          "index": 5,
          "attack_offset_samples": 14400,
          "heard_as": "C#5"
        },
        {
          "index": 6,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 7,
          "attack_offset_samples": 14400,
          "heard_as": "A#4"
        },
        {
          "index": 8,
          "attack_offset_samples": 14400,
          "heard_as": "E4"
        },
        {
          "index": 9,
          "attack_offset_samples": 14400,
          "heard_as": "F#4"
        },
        {
          "index": 10,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 11,
          "attack_offset_samples": 14400,
          "heard_as": "C4"
        }
      ]
    },
    {
      "label": "chromebook",
      "file": "noise-false-accepts-chromebook.wav",
      "items": [
        {
          "index": 0,
          "attack_offset_samples": 14400,
          "heard_as": "C#4"
        },
        {
          "index": 1,
          "attack_offset_samples": 14400,
          "heard_as": "C#4"
        },
        {
          "index": 2,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 3,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 4,
          "attack_offset_samples": 14400,
          "heard_as": "A#4"
        },
        {
          "index": 5,
          "attack_offset_samples": 14400,
          "heard_as": "G#4"
        },
        {
          "index": 6,
          "attack_offset_samples": 14400,
          "heard_as": "C#5"
        },
        {
          "index": 7,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 8,
          "attack_offset_samples": 14400,
          "heard_as": "F#4"
        },
        {
          "index": 9,
          "attack_offset_samples": 14400,
          "heard_as": "D#4"
        },
        {
          "index": 10,
          "attack_offset_samples": 14400,
          "heard_as": "C4"
        },
        {
          "index": 11,
          "attack_offset_samples": 14400,
          "heard_as": "F4"
        }
      ]
    }
  ]
};
