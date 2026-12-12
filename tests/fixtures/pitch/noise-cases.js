"use strict";

/*
 * T-607: 無音・雑音・減衰・連打の決定的シーン。
 *
 * ここが持つのは PCM と「意図した打鍵の時刻・音名」だけである。
 * 検出器へ渡すのは PCM だけで、期待音は採点側でしか使わない。
 *
 * シーンは二種類に分かれる。
 *  - kind "negative": 意図した発音が 1 件も無い。ここで出た attack は false attack、
 *    accepted になった pitch は false accepted として分単位で数える。
 *  - kind "positive": 意図した発音がある。recall / no-output / duplicate を数える。
 *
 * 乱数は mulberry32 の固定 seed だけを使う。Date も Math.random も使わない。
 */

var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function mulberry32(seed) {
  return function random() {
    var value = (seed += 0x6d2b79f5);
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function noteToMidi(note) {
  var match = /^([A-G]#?)(-?\d+)$/.exec(note);
  return (Number(match[2]) + 1) * 12 + NOTE_NAMES.indexOf(match[1]);
}

function noteToFrequency(note) {
  return 440 * Math.pow(2, (noteToMidi(note) - 69) / 12);
}

function samplesFor(sampleRate, ms) {
  return Math.round((ms / 1000) * sampleRate);
}

/** どのシーンにも入れる端末マイクの自己雑音。無音を数学的なゼロにしない。 */
function addDither(pcm, random, amplitude) {
  for (var i = 0; i < pcm.length; i += 1) pcm[i] += (random() * 2 - 1) * amplitude;
}

/**
 * 定常雑音。一次ローパスを通した白色雑音に、電源・モーター由来の低次倍音を足す。
 * level は目標 RMS。エンジンの highpass 90Hz x2 を通る前の値である。
 */
function addSteadyNoise(pcm, sampleRate, random, options) {
  var alpha = 1 - Math.exp(-2 * Math.PI * options.cutoffHz / sampleRate);
  var hums = options.hums || [];
  var lp = 0;
  var buffer = new Float32Array(pcm.length);
  for (var i = 0; i < pcm.length; i += 1) {
    lp += alpha * ((random() * 2 - 1) - lp);
    var value = lp;
    for (var h = 0; h < hums.length; h += 1) {
      value += hums[h].amplitude * Math.sin(2 * Math.PI * hums[h].frequency * i / sampleRate);
    }
    buffer[i] = value;
  }
  var sum = 0;
  for (var j = 0; j < buffer.length; j += 1) sum += buffer[j] * buffer[j];
  var rms = Math.sqrt(sum / Math.max(1, buffer.length));
  var gain = rms > 0 ? options.level / rms : 0;
  for (var k = 0; k < pcm.length; k += 1) pcm[k] += buffer[k] * gain;
}

/**
 * 衝撃音。机を叩く音、鍵盤の機械音、扉が閉まる音。
 * 音高を持たず数ミリ秒で崩れるので、attack gate はこれを通してはならない。
 */
function addImpulse(pcm, sampleRate, random, options) {
  var start = samplesFor(sampleRate, options.startMs);
  var decay = Math.max(1, samplesFor(sampleRate, options.decayMs));
  var end = Math.min(pcm.length, start + decay * 8);
  for (var i = start; i < end; i += 1) {
    pcm[i] += (random() * 2 - 1) * options.level * Math.exp(-(i - start) / decay);
  }
}

/**
 * ピアノ系の単音。4ms の立ち上がりと指数減衰を持つ倍音列。
 * durationMs を過ぎたら離鍵としてダンパーの減衰 (releaseMs) へ切り替える。
 *
 * phaseOffset は打鍵ごとにずらす。同音を連打したとき前の音と位相が揃っていると、
 * 打鍵の瞬間に干渉で振幅が下がるという実物に無い現象が出るためである。
 */
function addNote(pcm, sampleRate, options) {
  var harmonics = options.harmonics || [1, 0.55, 0.32, 0.20, 0.12, 0.07];
  var start = samplesFor(sampleRate, options.startMs);
  var attack = Math.max(1, samplesFor(sampleRate, 4));
  var decay = Math.max(1, samplesFor(sampleRate, options.decayMs));
  var sustain = samplesFor(sampleRate, options.durationMs);
  var release = Math.max(1, samplesFor(sampleRate, options.releaseMs === undefined ? 55 : options.releaseMs));
  var phaseOffset = options.phaseOffset || 0;
  var end = Math.min(pcm.length, start + sustain + release * 8);
  for (var i = start; i < end; i += 1) {
    var since = i - start;
    var time = since / sampleRate;
    var envelope = (since < attack ? since / attack : 1) * Math.exp(-since / decay);
    if (since > sustain) envelope *= Math.exp(-(since - sustain) / release);
    var value = 0;
    for (var h = 0; h < harmonics.length; h += 1) {
      value += harmonics[h] * Math.sin(
        2 * Math.PI * options.frequency * (h + 1) * time + h * 0.19 + phaseOffset
      );
    }
    pcm[i] += value * options.level * envelope;
  }
}

/**
 * 会話。有声区間は 100〜170Hz の声帯周期にフォルマント状の重みを掛け、
 * 無声区間は帯域雑音にする。音節ごとの立ち上がりは物理的に本物の onset である。
 */
function addSpeech(pcm, sampleRate, random, options) {
  var timeMs = options.startMs;
  var alpha = 1 - Math.exp(-2 * Math.PI * 1400 / sampleRate);
  while (timeMs < options.endMs) {
    var syllableMs = 120 + random() * 140;
    var voiced = random() > 0.32;
    var level = options.level * (0.45 + random() * 0.55);
    var f0 = 100 + random() * 70;
    var start = samplesFor(sampleRate, timeMs);
    var count = samplesFor(sampleRate, syllableMs);
    var attack = Math.max(1, samplesFor(sampleRate, 22));
    var lp = 0;
    for (var i = 0; i < count && start + i < pcm.length; i += 1) {
      var envelope = (i < attack ? i / attack : 1) *
        Math.min(1, (count - i) / Math.max(1, attack));
      var value;
      if (voiced) {
        var time = i / sampleRate;
        value = 0;
        // 320Hz / 950Hz 付近を持ち上げた粗いフォルマント。基音は C4-E5 の下にある。
        for (var h = 1; h <= 14; h += 1) {
          var frequency = f0 * h;
          if (frequency > 3200) break;
          var weight = 1 / h +
            0.9 * Math.exp(-Math.pow((frequency - 320) / 170, 2)) +
            0.5 * Math.exp(-Math.pow((frequency - 950) / 320, 2));
          value += weight * Math.sin(2 * Math.PI * frequency * time + h * 0.41);
        }
        value *= 0.24;
      } else {
        lp += alpha * ((random() * 2 - 1) - lp);
        value = lp * 2.4;
      }
      pcm[start + i] += value * level * envelope;
    }
    timeMs += syllableMs + 40 + random() * 180;
  }
}

function makeStrikes(startMs, intervalMs, count, note) {
  var list = [];
  for (var i = 0; i < count; i += 1) list.push({ startMs: startMs + i * intervalMs, note: note });
  return list;
}

// ---------------------------------------------------------------------------
// シーン定義
// ---------------------------------------------------------------------------

var SCENES = [
  {
    id: "silence",
    label: "無音（マイク自己雑音のみ）",
    kind: "negative",
    durationMs: 30000,
    // 完成計画 3.2 が抑制を約束している定常雑音・衝撃音なので false attack も合否に使う。
    gatesFalseAttack: true,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      return [];
    }
  },
  {
    id: "fan_steady",
    label: "定常運転の扇風機",
    kind: "negative",
    durationMs: 30000,
    gatesFalseAttack: true,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, {
        level: 0.0042,
        cutoffHz: 420,
        hums: [
          { frequency: 118, amplitude: 0.20 },
          { frequency: 236, amplitude: 0.09 }
        ]
      });
      return [];
    }
  },
  {
    id: "room_tone_hum",
    label: "空調と電源ハムのある部屋",
    kind: "negative",
    durationMs: 30000,
    gatesFalseAttack: true,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00018);
      addSteadyNoise(pcm, sampleRate, random, {
        level: 0.0075,
        cutoffHz: 900,
        hums: [
          { frequency: 100, amplitude: 0.16 },
          { frequency: 150, amplitude: 0.08 },
          { frequency: 300, amplitude: 0.05 }
        ]
      });
      return [];
    }
  },
  {
    id: "impulse_knocks",
    label: "机の打音・機械音（音高を持たない衝撃音）",
    kind: "negative",
    durationMs: 30000,
    gatesFalseAttack: true,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0022, cutoffHz: 600, hums: [] });
      var knocks = [
        { startMs: 1800, level: 0.34, decayMs: 4.5 },
        { startMs: 3250, level: 0.21, decayMs: 6.0 },
        { startMs: 5100, level: 0.46, decayMs: 3.2 },
        { startMs: 6400, level: 0.15, decayMs: 7.5 },
        { startMs: 8900, level: 0.38, decayMs: 5.0 },
        { startMs: 10250, level: 0.27, decayMs: 4.0 },
        { startMs: 12700, level: 0.52, decayMs: 3.6 },
        { startMs: 14100, level: 0.18, decayMs: 6.8 },
        { startMs: 16600, level: 0.41, decayMs: 4.4 },
        { startMs: 18050, level: 0.24, decayMs: 5.6 },
        { startMs: 20900, level: 0.36, decayMs: 3.9 },
        { startMs: 22400, level: 0.29, decayMs: 6.2 },
        { startMs: 25300, level: 0.48, decayMs: 4.1 },
        { startMs: 27750, level: 0.20, decayMs: 7.0 }
      ];
      for (var i = 0; i < knocks.length; i += 1) addImpulse(pcm, sampleRate, random, knocks[i]);
      return [];
    }
  },
  {
    id: "speech_nearby",
    label: "そばでの会話",
    kind: "negative",
    durationMs: 15000,
    // 音節 onset は物理的に本物なので false attack は記録だけして合否に使わない。
    // 完成計画 3.2「別のピアノ音を意図音と区別することは保証しない」に合わせる。
    gatesFalseAttack: false,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00015);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0025, cutoffHz: 500, hums: [] });
      addSpeech(pcm, sampleRate, random, { startMs: 1200, endMs: 14200, level: 0.055 });
      return [];
    }
  },
  {
    id: "notes_over_fan",
    label: "扇風機が回っている中での単音",
    kind: "positive",
    durationMs: 9000,
    gatesFalseAttack: false,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, {
        level: 0.0042,
        cutoffHz: 420,
        hums: [{ frequency: 118, amplitude: 0.20 }]
      });
      var intended = [
        { startMs: 1500, note: "C4" },
        { startMs: 2400, note: "E4" },
        { startMs: 3300, note: "G4" },
        { startMs: 4200, note: "A#4" },
        { startMs: 5100, note: "C5" },
        { startMs: 6000, note: "D5" },
        { startMs: 6900, note: "E5" },
        { startMs: 7800, note: "F4" }
      ];
      for (var i = 0; i < intended.length; i += 1) {
        addNote(pcm, sampleRate, {
          startMs: intended[i].startMs,
          frequency: noteToFrequency(intended[i].note),
          level: 0.16,
          decayMs: 900,
          durationMs: 620
        });
      }
      return intended;
    }
  },
  {
    id: "decay_and_restrike",
    label: "減衰しきる前の打ち直し",
    kind: "positive",
    durationMs: 14000,
    gatesFalseAttack: false,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0026, cutoffHz: 500, hums: [] });
      // 打鍵は 1.8 秒間隔で、前の音は減衰時定数 1300ms で鳴り続けている。
      // 打ち直しの level は、その瞬間に鳴っている減衰音より約 +10dB になるよう選ぶ。
      // 鳴っている音より小さい打ち直しは短窓のレベル差として観測できないので、
      // 検出を要求しない。ここで測るのは「減衰音の上に乗った本物の打鍵を拾えるか」である。
      var intended = [
        { startMs: 1500, note: "D4", level: 0.220, decayMs: 1300, durationMs: 5000 },
        { startMs: 3300, note: "D4", level: 0.170, decayMs: 1300, durationMs: 5000 },
        { startMs: 5100, note: "D4", level: 0.170, decayMs: 1300, durationMs: 5000 },
        { startMs: 8000, note: "G4", level: 0.220, decayMs: 1300, durationMs: 5000 },
        { startMs: 9800, note: "G4", level: 0.200, decayMs: 1300, durationMs: 4000 },
        { startMs: 11600, note: "G4", level: 0.200, decayMs: 1300, durationMs: 2000 }
      ];
      for (var i = 0; i < intended.length; i += 1) {
        addNote(pcm, sampleRate, {
          startMs: intended[i].startMs,
          frequency: noteToFrequency(intended[i].note),
          level: intended[i].level,
          decayMs: intended[i].decayMs,
          durationMs: intended[i].durationMs
        });
      }
      return intended;
    }
  },
  {
    id: "repeat_eighth",
    label: "同音の8分音符連打（BPM120 = 250ms間隔）",
    kind: "positive",
    durationMs: 8000,
    gatesFalseAttack: false,
    // ペダルを踏まない普通の連打として作る。離鍵でダンパーが弦を止めるので、
    // 次の打鍵が来る時点で前の音は十分下がっている。
    // ペダルを踏んだままの連打は音響的な手掛かりがほとんど無く、
    // 合成コーパスの合否対象にしない（実機の証拠は T-609）。
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0022, cutoffHz: 500, hums: [] });
      var intended = makeStrikes(1500, 250, 16, "A4");
      for (var i = 0; i < intended.length; i += 1) {
        addNote(pcm, sampleRate, {
          startMs: intended[i].startMs,
          frequency: noteToFrequency(intended[i].note),
          level: 0.17,
          decayMs: 420,
          durationMs: 150,
          releaseMs: 30,
          phaseOffset: i * 1.37
        });
      }
      return intended;
    }
  },
  {
    id: "repeat_sixteenth",
    label: "同音の16分音符連打（BPM120 = 125ms間隔）",
    kind: "positive",
    durationMs: 6000,
    gatesFalseAttack: false,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0022, cutoffHz: 500, hums: [] });
      var intended = makeStrikes(1500, 125, 16, "F4");
      for (var i = 0; i < intended.length; i += 1) {
        addNote(pcm, sampleRate, {
          startMs: intended[i].startMs,
          frequency: noteToFrequency(intended[i].note),
          level: 0.17,
          decayMs: 260,
          durationMs: 70,
          releaseMs: 25,
          phaseOffset: i * 2.11
        });
      }
      return intended;
    }
  },
  {
    id: "environment_surge",
    label: "途中で空調が入り雑音が跳ね上がる部屋",
    kind: "positive",
    durationMs: 20000,
    gatesFalseAttack: false,
    // 8.0 秒で定常雑音が約 +20dB 上がる。自動で閾値を跳ね上げず再調整要求を出すこと。
    surgeAtMs: 8000,
    build: function (pcm, sampleRate, random) {
      addDither(pcm, random, 0.00012);
      addSteadyNoise(pcm, sampleRate, random, { level: 0.0018, cutoffHz: 450, hums: [] });
      var surgeStart = samplesFor(sampleRate, 8000);
      var noisy = new Float32Array(pcm.length - surgeStart);
      addSteadyNoise(noisy, sampleRate, random, {
        level: 0.019,
        cutoffHz: 700,
        hums: [{ frequency: 124, amplitude: 0.18 }]
      });
      // 立ち上がりを 300ms かけて滑らかにする。段差そのものを attack にしないため。
      var ramp = Math.max(1, samplesFor(sampleRate, 300));
      for (var i = 0; i < noisy.length; i += 1) {
        pcm[surgeStart + i] += noisy[i] * Math.min(1, i / ramp);
      }
      var intended = [
        { startMs: 2000, note: "C4" },
        { startMs: 4000, note: "E4" },
        { startMs: 13000, note: "G4" },
        { startMs: 16000, note: "C5" }
      ];
      for (var j = 0; j < intended.length; j += 1) {
        addNote(pcm, sampleRate, {
          startMs: intended[j].startMs,
          frequency: noteToFrequency(intended[j].note),
          level: 0.20,
          decayMs: 1100,
          durationMs: 800
        });
      }
      return intended;
    }
  }
];

var SEEDS = {
  silence: 20260811,
  fan_steady: 20260812,
  room_tone_hum: 20260813,
  impulse_knocks: 20260814,
  speech_nearby: 20260815,
  notes_over_fan: 20260816,
  decay_and_restrike: 20260817,
  repeat_eighth: 20260818,
  repeat_sixteenth: 20260819,
  environment_surge: 20260820
};

function describe(scene) {
  return {
    id: scene.id,
    label: scene.label,
    kind: scene.kind,
    durationMs: scene.durationMs,
    gatesFalseAttack: !!scene.gatesFalseAttack,
    surgeAtMs: scene.surgeAtMs === undefined ? null : scene.surgeAtMs
  };
}

function listScenes() {
  return SCENES.map(describe);
}

function renderScene(id, sampleRate) {
  var scene = null;
  for (var i = 0; i < SCENES.length; i += 1) {
    if (SCENES[i].id === id) scene = SCENES[i];
  }
  if (!scene) throw new Error("unknown scene: " + id);
  var random = mulberry32(SEEDS[scene.id] + Math.round(sampleRate));
  var pcm = new Float32Array(samplesFor(sampleRate, scene.durationMs));
  var intended = scene.build(pcm, sampleRate, random).map(function (note) {
    return { startMs: note.startMs, note: note.note, midi: noteToMidi(note.note) };
  });
  var described = describe(scene);
  described.sampleRate = sampleRate;
  described.pcm = pcm;
  described.intended = intended;
  return described;
}

module.exports = {
  listScenes: listScenes,
  renderScene: renderScene,
  noteToFrequency: noteToFrequency,
  noteToMidi: noteToMidi
};
