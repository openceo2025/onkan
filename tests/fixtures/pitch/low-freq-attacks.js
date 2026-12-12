"use strict";

/**
 * 静かな部屋の無音を 2 台同時に録った素材。
 * corroborated はもう 1 台にも同じ時刻で出た＝部屋で実際に鳴った音、
 * device_only は片方にしか出ない＝端末側の低域うなりである。
 * 生成は scripts/build_low_freq_fixture.js。
 */

module.exports = {
  "sample_rate": 48000,
  "pre_ms": 400,
  "post_ms": 500,
  "clip_samples": 43200,
  "offset_ms": -1570,
  "matched": 22,
  "witness_attacks": 24,
  "chance_level": 3.31,
  "file": "low-freq-attacks-chromebook.wav",
  "items": [
    {
      "index": 0,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 1,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 2,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 3,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 4,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 5,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 6,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 7,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 8,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 9,
      "kind": "corroborated",
      "attack_offset_samples": 19200
    },
    {
      "index": 10,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 11,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 12,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 13,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 14,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 15,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 16,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 17,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 18,
      "kind": "device_only",
      "attack_offset_samples": 19200
    },
    {
      "index": 19,
      "kind": "device_only",
      "attack_offset_samples": 19200
    }
  ]
};
