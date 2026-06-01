(function () {
  const NOTE_NAMES = [
    "C",
    "C#",
    "D",
    "D#",
    "E",
    "F",
    "F#",
    "G",
    "G#",
    "A",
    "A#",
    "B"
  ];

  const DISPLAY_MAP = {
    "C4": "ド",
    "C#4": "ド#",
    "D4": "レ",
    "D#4": "レ#",
    "E4": "ミ",
    "F4": "ファ",
    "F#4": "ファ#",
    "G4": "ソ",
    "G#4": "ソ#",
    "A4": "ラ",
    "A#4": "ラ#",
    "B4": "シ",
    "C5": "高ド",
    "C#5": "高ド#",
    "D5": "高レ",
    "D#5": "高レ#",
    "E5": "高ミ"
  };

  const RANGE_MIN_HZ = 230;
  const RANGE_MAX_HZ = 690;
  const UPDATE_THRESHOLD_MS = 5000;

  const state = {
    initialized: false,
    running: false,
    audioContext: null,
    analyser: null,
    stream: null,
    dataArray: null,
    canvas: null,
    canvasCtx: null,
    callbacks: new Set(),
    lastNote: "",
    lastDisplay: "",
    lastEmitMs: 0,
    candidateNote: "",
    candidateFrames: 0,
    dynamicThreshold: 10,
    accumulatedNoise: 0,
    sampleCount: 0,
    lastThresholdUpdateMs: 0,
    currentDetection: null,
    frameCounter: 0
  };

  function getCanvas() {
    if (!state.canvas) {
      state.canvas = document.getElementById("eq");
      if (state.canvas) {
        state.canvasCtx = state.canvas.getContext("2d");
      }
    }
    return state.canvas;
  }

  function frequencyToNote(freq) {
    if (freq <= 0) return null;
    const midi = Math.round(69 + 12 * Math.log2(freq / 440));
    const octave = Math.floor(midi / 12) - 1;
    const name = NOTE_NAMES[(midi + 1200) % 12];
    const fullName = `${name}${octave}`;
    if (!DISPLAY_MAP[fullName]) return null;
    return fullName;
  }

  function findPeak(dataArray, sampleRate) {
    const binCount = dataArray.length;
    const binFreq = (sampleRate / 2) / binCount;
    const start = Math.max(0, Math.floor(RANGE_MIN_HZ / binFreq));
    const end = Math.min(binCount - 1, Math.ceil(RANGE_MAX_HZ / binFreq));
    let peakIndex = -1;
    let peakValue = 0;

    for (let i = start; i <= end; i += 1) {
      const value = dataArray[i];
      if (value > peakValue) {
        peakValue = value;
        peakIndex = i;
      }
    }

    if (peakIndex < 0) {
      return null;
    }
    return {
      peakIndex,
      peakValue,
      peakFreq: peakIndex * binFreq
    };
  }

  function drawSpectrum(dataArray, sampleRate) {
    const canvas = getCanvas();
    if (!canvas || !state.canvasCtx) return;
    const ctx = state.canvasCtx;
    ctx.fillStyle = "rgba(0, 0, 0, 0.18)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#d8ecff";
    ctx.beginPath();

    const binCount = dataArray.length;
    const binFreq = (sampleRate / 2) / binCount;
    const start = Math.max(0, Math.floor(RANGE_MIN_HZ / binFreq));
    const end = Math.min(binCount - 1, Math.ceil(RANGE_MAX_HZ / binFreq));

    for (let i = start; i <= end; i += 1) {
      const freq = i * binFreq;
      const x = canvas.width * (freq - RANGE_MIN_HZ) / (RANGE_MAX_HZ - RANGE_MIN_HZ);
      const y = canvas.height - (dataArray[i] / 255) * canvas.height;
      if (i === start) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  function updateDisplay(displayText) {
    const target = document.getElementById("note-display");
    if (!target) return;
    target.textContent = displayText;
  }

  function emitDetection(payload) {
    state.currentDetection = payload;
    state.callbacks.forEach((cb) => {
      try {
        cb(payload);
      } catch (err) {
        console.error("detector callback error", err);
      }
    });
  }

  function processFrame(timestamp) {
    if (!state.running || !state.analyser || !state.audioContext) {
      return;
    }
    state.frameCounter += 1;
    state.analyser.getByteFrequencyData(state.dataArray);

    let sum = 0;
    for (let i = 0; i < state.dataArray.length; i += 1) {
      sum += state.dataArray[i];
    }
    const frameAverage = sum / state.dataArray.length;
    state.accumulatedNoise += frameAverage;
    state.sampleCount += 1;

    if (!state.lastThresholdUpdateMs) {
      state.lastThresholdUpdateMs = timestamp;
    }
    if (timestamp - state.lastThresholdUpdateMs >= UPDATE_THRESHOLD_MS) {
      if (state.sampleCount > 0) {
        const avgNoise = state.accumulatedNoise / state.sampleCount;
        state.dynamicThreshold = Math.max(8, avgNoise * 1.15);
      }
      state.accumulatedNoise = 0;
      state.sampleCount = 0;
      state.lastThresholdUpdateMs = timestamp;
    }

    const lowMode = window.onkanPerfMode === "low";
    const drawEvery = lowMode ? 4 : window.innerWidth <= 768 ? 2 : 1;
    if (state.frameCounter % drawEvery === 0) {
      drawSpectrum(state.dataArray, state.audioContext.sampleRate);
    }

    const peak = findPeak(state.dataArray, state.audioContext.sampleRate);
    if (!peak || peak.peakValue < state.dynamicThreshold + 6) {
      state.candidateFrames = 0;
      state.candidateNote = "";
      state.lastDisplay = "";
      updateDisplay("");
      requestAnimationFrame(processFrame);
      return;
    }

    const note = frequencyToNote(peak.peakFreq);
    if (!note) {
      state.candidateFrames = 0;
      state.candidateNote = "";
      state.lastDisplay = "";
      updateDisplay("");
      requestAnimationFrame(processFrame);
      return;
    }

    if (state.candidateNote === note) {
      state.candidateFrames += 1;
    } else {
      state.candidateNote = note;
      state.candidateFrames = 1;
    }

    const now = performance.now();
    const displayText = DISPLAY_MAP[note] || note;
    state.lastDisplay = displayText;
    updateDisplay(displayText);

    const stableEnough = state.candidateFrames >= 2;
    const intervalEnough = now - state.lastEmitMs >= 70;
    const changed = state.lastNote !== note;

    if ((stableEnough && intervalEnough) || (stableEnough && changed)) {
      state.lastEmitMs = now;
      state.lastNote = note;
      emitDetection({
        note,
        display: displayText,
        frequency_hz: Number(peak.peakFreq.toFixed(2)),
        confidence: Number((peak.peakValue / 255).toFixed(3)),
        peak_value: peak.peakValue,
        timestamp_ms: now
      });
    }

    requestAnimationFrame(processFrame);
  }

  async function init() {
    if (state.initialized) {
      if (state.audioContext && state.audioContext.state === "suspended") {
        await state.audioContext.resume();
      }
      return true;
    }

    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) {
      throw new Error("AudioContext is not supported");
    }

    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const audioContext = new AudioContextImpl();
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = window.innerWidth <= 768 ? 4096 : 8192;
    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    const source = audioContext.createMediaStreamSource(stream);
    source.connect(analyser);

    state.stream = stream;
    state.audioContext = audioContext;
    state.analyser = analyser;
    state.dataArray = dataArray;
    state.initialized = true;
    state.running = true;

    window.sharedAudioContext = audioContext;
    window.sharedAnalyser = analyser;

    requestAnimationFrame(processFrame);
    return true;
  }

  async function resume() {
    if (!state.audioContext) return false;
    if (state.audioContext.state === "suspended") {
      await state.audioContext.resume();
    }
    return true;
  }

  function onDetection(callback) {
    state.callbacks.add(callback);
    return function unsubscribe() {
      state.callbacks.delete(callback);
    };
  }

  function getCurrentDetection() {
    return state.currentDetection;
  }

  function isReady() {
    return state.initialized;
  }

  window.onkanPitchDetector = {
    init,
    resume,
    onDetection,
    getCurrentDetection,
    isReady
  };
})();
