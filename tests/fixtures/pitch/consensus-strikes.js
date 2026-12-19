"use strict";

/**
 * 「合意による受理」の回帰フィクスチャ。
 *   strike  : 合意を切ると締切までに答えが出ない、実録音の確かめられた初打。
 *   phantom : 整数分の 1 の幻が 1 位に居続ける打鍵。幻で確定してはならない。
 *   tail    : 鳴り続けている前の音が 1 位に居続ける箇所。答えを出してはならない。
 * 生成は scripts/build_consensus_fixture.js。
 */

module.exports = {
  "sample_rate": 48000,
  "pre_ms": 900,
  "post_ms": 450,
  "clip_samples": 64800,
  "file": "consensus-strikes.wav",
  "items": [
    {
      "index": 0,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "E4",
      "device": "p20lite",
      "timbre": "grand_piano_1"
    },
    {
      "index": 1,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "p20lite",
      "timbre": "grand_piano_1"
    },
    {
      "index": 2,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C5",
      "device": "p20lite",
      "timbre": "grand_piano_2"
    },
    {
      "index": 3,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C5",
      "device": "p20lite",
      "timbre": "harpsichord"
    },
    {
      "index": 4,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "p20lite",
      "timbre": "harpsichord"
    },
    {
      "index": 5,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "A4",
      "device": "p20lite",
      "timbre": "harpsichord"
    },
    {
      "index": 6,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "B4",
      "device": "p20lite",
      "timbre": "strings"
    },
    {
      "index": 7,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "D5",
      "device": "p20lite",
      "timbre": "strings"
    },
    {
      "index": 8,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "D5",
      "device": "R5G",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 9,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "E5",
      "device": "R5G",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 10,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "D5",
      "device": "chromebook",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 11,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "E5",
      "device": "chromebook",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 12,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C5",
      "device": "chromebook",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 13,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C5",
      "device": "R5G",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 14,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "D5",
      "device": "R5G",
      "timbre": "electronic_piano_1"
    },
    {
      "index": 15,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 16,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 17,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 18,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 19,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 20,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C#5",
      "device": "chromebook",
      "timbre": "harpsichord"
    },
    {
      "index": 21,
      "kind": "strike",
      "anchor_offset_samples": 43200,
      "note": "C5",
      "device": "R5G",
      "timbre": "harpsichord"
    },
    {
      "index": 22,
      "kind": "phantom",
      "anchor_offset_samples": 43200,
      "played": "E4",
      "phantom": "A2"
    },
    {
      "index": 23,
      "kind": "tail",
      "anchor_offset_samples": 43200,
      "sounding": "C4"
    }
  ]
};
