import { midiForPitch, pitchFrequency } from "./rhythm-score.js";

// どの音もこの場で Web Audio によって作る。マイクや録音、外部音源の取得は行わない。
export const START_LEAD = 0.14;

/**
 * 実際に出力へ届く音と、フィジカルキー / タッチのイベント時刻を比較する。
 * API が無い（または最初の出力時刻がまだ無い）ときだけ currentTime を使う。
 */
export function acousticClock(ctx, eventMs, nowMs) {
  const at = Number.isFinite(eventMs) && eventMs > 0 && Math.abs(nowMs - eventMs) < 1000 ? eventMs : nowMs;
  const stamp = ctx.getOutputTimestamp?.();
  if (Number.isFinite(stamp?.performanceTime) && stamp.performanceTime > 0
      && Math.abs(nowMs - stamp.performanceTime) < 1000 && Number.isFinite(stamp.contextTime)) {
    return stamp.contextTime + (at - stamp.performanceTime) / 1000;
  }
  return ctx.currentTime + (at - nowMs) / 1000;
}

/** 音声機器は一つ。各ラウンドの予約は専用バスにまとめ、別ページや結果へ漏らさない。 */
export function createSoundboard(factory = () => {
  const Audio = globalThis.AudioContext || globalThis.webkitAudioContext;
  return Audio ? new Audio({ latencyHint: "interactive" }) : null;
}) {
  let ctx;
  let noiseBuffer;
  let group;
  let preview;
  const nowTime = () => ctx.currentTime;

  function fadeGain(gain, t, length, volume, attack = 0.007, hold = 0) {
    gain.value = 0;
    gain.setValueAtTime(0.0001, t);
    gain.linearRampToValueAtTime(volume, t + Math.min(attack, length * 0.45));
    if (hold > attack) gain.setValueAtTime(volume, t + Math.min(hold, length * 0.65));
    gain.exponentialRampToValueAtTime(0.0001, t + length);
  }

  function addSource(part, source, t, length) {
    part.sources.add(source);
    source.onended = () => { part.sources.delete(source); source.disconnect(); };
    source.start(t);
    source.stop(t + length + 0.004);
  }

  function newGroup(volume) {
    const output = ctx.createGain();
    output.gain.value = volume;
    output.connect(ctx.destination);
    const sources = new Set();
    let ended = false;
    return {
      output, sources,
      stop() {
        if (ended) return;
        ended = true;
        output.disconnect();
        for (const source of sources) source.stop();
        sources.clear();
      }
    };
  }

  function osc(part, type, hz, volume, t, length, to = null, hold = 0) {
    const node = ctx.createOscillator();
    const g = ctx.createGain();
    node.type = type;
    node.frequency.value = hz;
    if (to) {
      node.frequency.setValueAtTime(hz, t);
      node.frequency.exponentialRampToValueAtTime(to, t + length * 0.75);
    }
    fadeGain(g.gain, t, length, volume, 0.007, hold);
    node.connect(g).connect(part.output);
    addSource(part, node, t, length);
  }

  function noise(part, volume, frequency, t, length) {
    if (!noiseBuffer) {
      noiseBuffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate / 3), ctx.sampleRate);
      const samples = noiseBuffer.getChannelData(0);
      // テストで再現できるように固定種。1/3 秒ごとに同じ音色を使う。
      let seed = 387877;
      for (let i = 0; i < samples.length; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        samples[i] = seed / 0x80000000 - 1;
      }
    }
    const src = ctx.createBufferSource();
    const hp = ctx.createBiquadFilter();
    const g = ctx.createGain();
    src.buffer = noiseBuffer;
    hp.type = "highpass";
    hp.frequency.value = frequency;
    fadeGain(g.gain, t, length, volume, 0.004);
    src.connect(hp).connect(g).connect(part.output);
    addSource(part, src, t, length);
  }

  function mallet(part, note, t, { volume = 0.26, glass = false, length = 0.34 } = {}) {
    const f = pitchFrequency(midiForPitch(note));
    if (!Number.isFinite(f)) return;
    osc(part, "sine", f, volume, t, length, null, 0.045);
    osc(part, "triangle", f, volume * 0.25, t, length * 0.67);
    osc(part, "sine", f * (glass ? 3 : 2), volume * (glass ? 0.30 : 0.18), t, length * 0.38);
  }

  async function wake() {
    ctx ??= factory();
    if (!ctx) throw new Error("Web Audio unavailable");
    if (ctx.state !== "running") await ctx.resume();
    if (ctx.state !== "running") throw new Error("Audio did not start");
    return ctx;
  }

  function stop() {
    group?.stop();
    preview?.stop();
    group = preview = null;
  }

  function start(round, beatGain = 1) {
    stop();
    if (!ctx || ctx.state !== "running") throw new Error("wake audio before play");
    const t0 = nowTime() + START_LEAD;
    const glass = round.track.id === "orbit";
    const beatLength = round.secondsPerBeat;
    group = newGroup(0.74);
    try {
      for (let beat = 0; beat < round.endBeat; beat += 1) {
        const t = t0 + beat * beatLength;
        const part = beat % 4;
        if (beat < 4) {
          // 4 拍目からは、数える音の代わりに最初の呼びかけ音をはっきり聞かせる。
          if (beat < 3) osc(group, "sine", part === 0 ? 820 : 620, 0.085, t, 0.085);
          continue;
        }
        if (!beatGain) continue;
        if (part === 0 || part === 2 || (part === 3 && glass)) {
          osc(group, "sine", glass ? 138 : 106, 0.18 * beatGain, t, 0.21, glass ? 48 : 54);
        }
        if (part === 1 || part === 3) {
          noise(group, 0.045 * beatGain, glass ? 1100 : 750, t, 0.115);
          osc(group, "sine", 172, 0.08 * beatGain, t, 0.078, 97);
        }
        noise(group, 0.025 * beatGain, 6350, t, 0.065);
        noise(group, 0.016 * beatGain, 7200, t + beatLength * 0.5, 0.04);
        // 既存のオリジナル曲ではベースを残す。名曲の設問には原譜の調に合わない和音を足さない。
        if (round.track.original && (part === 0 || (glass && part === 2))) {
          const bass = glass ? [36, 45, 41, 43] : [36, 41, 45, 43];
          const f = pitchFrequency(bass[Math.floor((beat - 4) / 4) % bass.length]);
          osc(group, "triangle", f, 0.095 * beatGain, t, beatLength * (glass ? 0.79 : 1.63));
        }
      }
      for (const cue of round.chart) mallet(group, cue.note, t0 + cue.call, { glass, length: cue.length });
      return t0;
    } catch (err) {
      stop();
      throw err;
    }
  }

  function listen(note) {
    if (!ctx || ctx.state !== "running") return;
    preview?.stop();
    preview = newGroup(0.72);
    mallet(preview, note, nowTime() + 0.005, { length: 0.65 });
  }

  function stopPreview() {
    preview?.stop();
    preview = null;
  }

  function listenPhrase(round) {
    if (!ctx || ctx.state !== "running") return 0;
    stopPreview();
    preview = newGroup(0.74);
    const t0 = nowTime() + 0.026;
    const spacing = 60 / (round.track.previewBpm || round.track.bpm);
    const phrase = round.track.preview || round.chart.map((cue) => ({ at: cue.beat - 4, note: cue.note, length: 1 }));
    let length = 0;
    for (const item of phrase) {
      const at = item.at * spacing;
      if (at > 11.1) break;
      const duration = Math.max(0.08, Math.min(11.8 - at, item.length * spacing * 0.93));
      mallet(preview, item.note, t0 + at, { glass: round.track.id === "orbit", length: duration });
      length = at + duration;
    }
    return length + 0.04;
  }

  function answer(note, kind) {
    if (!group || ctx.state !== "running") return;
    const t = nowTime() + 0.003;
    if (kind === "wrong") osc(group, "triangle", 176, 0.055, t, 0.13, 92);
    else {
      mallet(group, note, t, { length: 0.28, volume: 0.15 });
      if (kind === "perfect") noise(group, 0.021, 6400, t, 0.075);
    }
  }

  return { wake, start, stop, listen, listenPhrase, stopPreview, answer, get context() { return ctx; } };
}
