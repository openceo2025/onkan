/*
 * T-605 第2段。4096 点の NSDF と FFT をここで回し、音声 render thread には載せない。
 *
 * 検出そのものは pitch-engine.js の createProcessor をそのまま使う。
 * Worker 専用の判定器は作らない。作った瞬間に、ライブ・録音リプレイ・KPI の
 * 三者が別々の実装を測ることになる。
 *
 * 受け取るメッセージ:
 *   { type: "init", sampleRate, options, enginePath }  エンジンを読み込み processor を作る
 *   { type: "attach" } + transfer [MessagePort]        worklet からの直行 PCM port を受ける
 *   { type: "pcm", startSampleIndex, samples }         連続 PCM（欠落・重複は例外にする）
 *   { type: "options", options }                       実行中のチューニング反映
 *   { type: "stop" }                                   終端。未確定 attack を締切で確定させる
 *
 * 返すメッセージ:
 *   engine が出す attack / pitch / pitch_observation / legacy_detection をそのまま、
 *   加えて ready / fatal / stream_error / stopped。
 */

"use strict";

var processor = null;
// 任意録音。記録するのは filter を通す前の生 PCM なので、
// この録音を createProcessor へ流し直せばライブと同じイベント列を再現できる。
var recording = null;
var recordedSamples = 0;
var recordSampleLimit = 0;
var recordSampleRate = 0;

function fail(reason, error) {
  self.postMessage({
    type: "fatal",
    reason: reason,
    message: String(error && error.message ? error.message : error)
  });
}

function handleInit(message) {
  var enginePath = message.enginePath || "/pitch-engine.js";
  try {
    self.importScripts(enginePath);
  } catch (err) {
    fail("engine_load_failed", err);
    return;
  }
  if (!self.OnkanPitchEngine || typeof self.OnkanPitchEngine.createProcessor !== "function") {
    fail("engine_missing_processor", "OnkanPitchEngine.createProcessor is unavailable");
    return;
  }

  var options = {};
  var source = message.options || {};
  for (var key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) options[key] = source[key];
  }
  options.sampleRate = message.sampleRate;
  options.twoStage = true;
  options.emitObservations = message.emitObservations !== false;
  options.onEvent = function (event) { self.postMessage(event); };

  try {
    processor = self.OnkanPitchEngine.createProcessor(options);
  } catch (err) {
    fail("processor_init_failed", err);
    return;
  }

  recordSampleRate = message.sampleRate;
  self.postMessage({
    type: "ready",
    sampleRate: message.sampleRate,
    observationHopSamples: processor.observationHopSamples,
    attackHopSamples: processor.attackHopSamples,
    frameSize: processor.frameSize
  });
}

function handleMessage(event) {
  var message = event.data || {};
  switch (message.type) {
    case "init":
      handleInit(message);
      break;
    case "attach":
      if (event.ports && event.ports[0]) {
        event.ports[0].onmessage = handleMessage;
        if (event.ports[0].start) event.ports[0].start();
      }
      break;
    case "record":
      if (message.enabled) {
        recording = [];
        recordedSamples = 0;
        // 上限を超えたら黙って古い分を捨てず、そこで録音を止めて事実を返す。
        recordSampleLimit = Math.max(1, Math.round(recordSampleRate * (message.maxSeconds || 180)));
      } else {
        recording = null;
        recordedSamples = 0;
      }
      self.postMessage({ type: "record_state", recording: recording !== null });
      break;
    case "export": {
      var merged = new Float32Array(recordedSamples);
      var offset = 0;
      for (var b = 0; recording && b < recording.length; b += 1) {
        merged.set(recording[b], offset);
        offset += recording[b].length;
      }
      self.postMessage({
        type: "recording",
        sampleRate: recordSampleRate,
        truncated: recording !== null && recordedSamples >= recordSampleLimit,
        samples: merged.buffer
      }, [merged.buffer]);
      recording = null;
      recordedSamples = 0;
      break;
    }
    case "pcm":
      if (!processor) return;
      if (recording && recordedSamples < recordSampleLimit) {
        var block = new Float32Array(message.samples.slice(0));
        recording.push(block);
        recordedSamples += block.length;
      }
      try {
        processor.pushSamples(new Float32Array(message.samples), message.startSampleIndex);
      } catch (err) {
        // 連続性が崩れたら黙って詰め直さない。KPI の時刻が信用できなくなる。
        self.postMessage({
          type: "stream_error",
          message: String(err && err.message ? err.message : err)
        });
      }
      break;
    case "options":
      if (processor) processor.updateOptions(message.options || {});
      break;
    case "stop":
      if (processor) processor.flush();
      self.postMessage({ type: "stopped" });
      break;
    default:
      break;
  }
}

self.onmessage = handleMessage;
