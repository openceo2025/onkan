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
// 録音の先頭がストリームのどの位置だったか。イベントの timestamp_ms と同じ原点なので、
// これを持ち帰らないと後から WAV と take を突き合わせられない。
var recordStartSampleIndex = null;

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
        // 上限を超えたら黙って古い分を捨てず、そこで録音を止めて事実を返す。
        recordSampleLimit = Math.max(1, Math.round(recordSampleRate * (message.maxSeconds || 180)));
        // 連結用の配列を溜めてから merge すると、書き出しの瞬間に同じ長さの
        // コピーがもう一本要る。フルスイープ級の長さでは端末の空きを二倍食うので、
        // 最初から 1 本確保して詰め、書き出しは長さだけ添えて転送する。
        recording = new Float32Array(recordSampleLimit);
        recordedSamples = 0;
        recordStartSampleIndex = null;
      } else {
        recording = null;
        recordedSamples = 0;
        recordStartSampleIndex = null;
      }
      self.postMessage({ type: "record_state", recording: recording !== null });
      break;
    case "export": {
      var exported = recording || new Float32Array(0);
      var exportedCount = recording ? recordedSamples : 0;
      self.postMessage({
        type: "recording",
        sampleRate: recordSampleRate,
        truncated: recording !== null && recordedSamples >= recordSampleLimit,
        sampleCount: exportedCount,
        startSampleIndex: recordStartSampleIndex,
        samples: exported.buffer
      }, [exported.buffer]);
      recording = null;
      recordedSamples = 0;
      recordStartSampleIndex = null;
      break;
    }
    case "pcm": {
      if (!processor) return;
      // samples は転送された ArrayBuffer なので、view は 1 本だけ作って使い回す。
      var incoming = new Float32Array(message.samples);
      if (recording && recordedSamples < recordSampleLimit) {
        var room = Math.min(incoming.length, recordSampleLimit - recordedSamples);
        if (recordStartSampleIndex === null) {
          recordStartSampleIndex = typeof message.startSampleIndex === "number"
            ? message.startSampleIndex
            : null;
        }
        recording.set(room === incoming.length ? incoming : incoming.subarray(0, room), recordedSamples);
        recordedSamples += room;
      }
      try {
        processor.pushSamples(incoming, message.startSampleIndex);
      } catch (err) {
        // 連続性が崩れたら黙って詰め直さない。KPI の時刻が信用できなくなる。
        self.postMessage({
          type: "stream_error",
          message: String(err && err.message ? err.message : err)
        });
      }
      break;
    }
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
