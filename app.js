(function () {
  const DEVICE_KEY = "onkan_device_id";
  const LATENCY_KEY = "onkan_latency_ms";

  const NOTE_ORDER = [
    "C4",
    "C#4",
    "D4",
    "D#4",
    "E4",
    "F4",
    "F#4",
    "G4",
    "G#4",
    "A4",
    "A#4",
    "B4",
    "C5",
    "C#5",
    "D5",
    "D#5",
    "E5"
  ];

  const NOTE_INDEX = NOTE_ORDER.reduce((acc, note, index) => {
    acc[note] = index;
    return acc;
  }, {});

  const BADGE_STYLES = {
    ready: { text: "READY", color: "rgba(255,255,255,0.85)" },
    perfect: { text: "PERFECT", color: "#3ea8ff" },
    great: { text: "GREAT", color: "#55d88f" },
    good: { text: "GOOD", color: "#ffc547" },
    miss: { text: "MISS", color: "#ff6666" }
  };

  const state = {
    songs: [],
    selectedSong: null,
    selectedChart: null,
    sessionId: null,
    game: null,
    detectionUnsubscribe: null,
    deviceId: "",
    latencyMs: 80
  };

  const els = {};

  function getDeviceId() {
    let value = localStorage.getItem(DEVICE_KEY);
    if (!value) {
      value = `dev_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_KEY, value);
    }
    return value;
  }

  function getLatencySetting() {
    const raw = localStorage.getItem(LATENCY_KEY);
    const parsed = raw ? Number(raw) : 80;
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(250, parsed));
    }
    return 80;
  }

  function setLatencySetting(value) {
    localStorage.setItem(LATENCY_KEY, String(value));
    state.latencyMs = value;
  }

  async function apiRequest(path, options = {}) {
    const headers = {
      "X-Device-Id": state.deviceId,
      ...options.headers
    };
    if (options.body) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(`/api/v1${path}`, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = payload?.error?.message || `${response.status} error`;
      throw new Error(msg);
    }
    return payload;
  }

  function showScreen(screenId) {
    document.querySelectorAll(".screen").forEach((screen) => {
      screen.classList.toggle("active", screen.id === screenId);
    });
  }

  function setMicStatus(text) {
    els.micStatus.textContent = text;
  }

  function setBadge(type) {
    const style = BADGE_STYLES[type] || BADGE_STYLES.ready;
    els.judgementBadge.textContent = style.text;
    els.judgementBadge.style.color = style.color;
    els.judgementBadge.style.borderColor = style.color;
    els.judgementBadge.style.boxShadow = `0 0 16px ${style.color}44`;
  }

  function renderSongs() {
    const difficulty = els.difficultyFilter.value;
    const songs = state.songs.filter((song) => !difficulty || song.difficulty === difficulty);
    els.songList.innerHTML = "";

    if (songs.length === 0) {
      const empty = document.createElement("p");
      empty.textContent = "条件に一致する曲がありません";
      empty.className = "song-meta";
      els.songList.appendChild(empty);
      return;
    }

    songs.forEach((song) => {
      const card = document.createElement("article");
      card.className = `song-card${song.is_locked ? " locked" : ""}`;
      card.innerHTML = `
        <h3>${song.title}</h3>
        <p class="song-meta">${song.composer}</p>
        <div class="song-chip-row">
          <span class="chip">${song.difficulty.toUpperCase()}</span>
          <span class="chip">BPM ${song.bpm}</span>
          <span class="chip">${song.is_free ? "FREE" : "PREMIUM"}</span>
        </div>
      `;
      const button = document.createElement("button");
      button.className = "btn btn-primary song-select-btn";
      button.textContent = song.is_locked ? "ロック中" : "この曲で進む";
      button.disabled = song.is_locked;
      button.addEventListener("click", () => onSongSelected(song.song_id));
      card.appendChild(button);
      els.songList.appendChild(card);
    });
  }

  async function loadSongs() {
    const response = await apiRequest("/songs");
    state.songs = response.songs || [];
    renderSongs();
  }

  async function onSongSelected(songId) {
    const song = state.songs.find((item) => item.song_id === songId);
    if (!song) return;
    state.selectedSong = song;
    els.selectedSongName.textContent = `${song.title} / ${song.composer}`;
    showScreen("screen-calibration");
  }

  function initializeGameState(song, chart) {
    const noteWindows = chart.judge_windows_ms || {
      perfect: 70,
      great: 120,
      good: 180
    };
    const now = performance.now();
    const startPerf = now + Math.max(1000, chart.offset_ms || 1200);
    return {
      running: true,
      chart,
      song,
      windows: noteWindows,
      startPerf,
      scrollSpeed: 0.26,
      combo: 0,
      maxCombo: 0,
      scoreRaw: 0,
      counts: { perfect: 0, great: 0, good: 0, miss: 0 },
      notes: (chart.notes || []).map((note) => ({
        ...note,
        status: "pending",
        judgement: null,
        judged_at_ms: null,
        timing_error_ms: null,
        pitch_error_cents: null
      })),
      eventBuffer: [],
      finishedAtPerf: null,
      lastRenderPerf: now,
      perf: {
        frameCount: 0,
        frameIndex: 0,
        lastSamplePerf: now,
        fps: 60,
        lowFpsStreak: 0,
        highFpsStreak: 0,
        renderSkip: 0
      }
    };
  }

  function getGameTimeMs() {
    return performance.now() - state.game.startPerf - state.latencyMs;
  }

  function calcTimingJudgement(absErrorMs, windows) {
    if (absErrorMs <= windows.perfect) return "perfect";
    if (absErrorMs <= windows.great) return "great";
    if (absErrorMs <= windows.good) return "good";
    return "miss";
  }

  function scoreForJudgement(judgement, combo) {
    const base = {
      perfect: 1000,
      great: 700,
      good: 400,
      miss: 0
    }[judgement];
    const multiplier = 1 + Math.min(combo, 100) * 0.002;
    return Math.round(base * multiplier);
  }

  function registerJudgement(note, judgement, timingErrorMs, detection) {
    if (!state.game || note.status !== "pending") return;

    note.status = judgement === "miss" ? "miss" : "hit";
    note.judgement = judgement;
    note.judged_at_ms = getGameTimeMs();
    note.timing_error_ms = timingErrorMs;
    note.pitch_error_cents = detection?.pitch_error_cents ?? 0;

    if (judgement === "miss") {
      state.game.counts.miss += 1;
      state.game.combo = 0;
    } else {
      state.game.counts[judgement] += 1;
      state.game.combo += 1;
      state.game.maxCombo = Math.max(state.game.maxCombo, state.game.combo);
      state.game.scoreRaw += scoreForJudgement(judgement, state.game.combo);
    }

    state.game.eventBuffer.push({
      event_type: judgement === "miss" ? "miss" : "hit",
      time_ms: Math.max(0, Math.round(getGameTimeMs())),
      note_id: note.note_id,
      expected_pitch: note.pitch,
      detected_pitch: detection?.note || null,
      timing_error_ms: timingErrorMs,
      pitch_error_cents: detection?.pitch_error_cents ?? 0,
      judgement
    });

    setBadge(judgement);
    updateHud();
  }

  function processMisses() {
    const gameTime = getGameTimeMs();
    const goodWindow = state.game.windows.good;
    state.game.notes.forEach((note) => {
      if (note.status !== "pending") return;
      const delta = gameTime - note.time_ms;
      if (delta > goodWindow) {
        registerJudgement(note, "miss", Math.round(delta), null);
      }
    });
  }

  function findBestMatchingNote(detection) {
    const gameTime = getGameTimeMs();
    const goodWindow = state.game.windows.good;
    let best = null;
    for (const note of state.game.notes) {
      if (note.status !== "pending") continue;
      const timingError = Math.round(gameTime - note.time_ms);
      const absError = Math.abs(timingError);
      if (absError > goodWindow) continue;
      if (note.pitch !== detection.note) continue;
      if (!best || absError < best.absError) {
        best = { note, timingError, absError };
      }
    }
    return best;
  }

  function handleDetection(detection) {
    if (!state.game || !state.game.running) return;
    els.detectedNote.textContent = `${detection.display} (${detection.note})`;
    const match = findBestMatchingNote(detection);
    if (!match) return;
    const judgement = calcTimingJudgement(match.absError, state.game.windows);
    registerJudgement(match.note, judgement, match.timingError, detection);
  }

  function drawGameBoard() {
    const canvas = els.gameCanvas;
    const ctx = canvas.getContext("2d");
    const width = canvas.width;
    const height = canvas.height;
    const judgeY = height - 84;
    const gameTime = getGameTimeMs();

    ctx.clearRect(0, 0, width, height);

    const bg = ctx.createLinearGradient(0, 0, 0, height);
    bg.addColorStop(0, "rgba(13, 31, 52, 0.95)");
    bg.addColorStop(1, "rgba(6, 13, 21, 0.95)");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = "rgba(153, 188, 223, 0.2)";
    ctx.lineWidth = 1;
    const laneWidth = width / NOTE_ORDER.length;
    for (let i = 0; i <= NOTE_ORDER.length; i += 1) {
      const x = i * laneWidth;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }

    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(96, 255, 199, 0.9)";
    ctx.beginPath();
    ctx.moveTo(0, judgeY);
    ctx.lineTo(width, judgeY);
    ctx.stroke();

    state.game.notes.forEach((note) => {
      const noteIndex = NOTE_INDEX[note.pitch];
      if (typeof noteIndex !== "number") return;
      const laneCenter = noteIndex * laneWidth + laneWidth / 2;
      const y = judgeY - (note.time_ms - gameTime) * state.game.scrollSpeed;

      if (note.status === "pending" && (y < -20 || y > height + 20)) return;
      if ((note.status === "hit" || note.status === "miss") && gameTime - note.judged_at_ms > 360) return;

      let fill = "rgba(220, 236, 255, 0.86)";
      if (note.judgement === "perfect") fill = "#3ea8ff";
      if (note.judgement === "great") fill = "#55d88f";
      if (note.judgement === "good") fill = "#ffc547";
      if (note.judgement === "miss") fill = "#ff6666";

      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(laneCenter, y, 10, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = "#061522";
      ctx.font = "bold 10px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText(note.pitch, laneCenter, y + 3);
    });
  }

  function updatePerformanceMode(nowPerf) {
    if (!state.game) return;
    const perf = state.game.perf;
    perf.frameCount += 1;
    perf.frameIndex += 1;
    const elapsed = nowPerf - perf.lastSamplePerf;
    if (elapsed < 1000) return;

    perf.fps = (perf.frameCount * 1000) / elapsed;
    perf.frameCount = 0;
    perf.lastSamplePerf = nowPerf;

    if (perf.fps < 45) {
      perf.lowFpsStreak += 1;
      perf.highFpsStreak = 0;
    } else if (perf.fps > 52) {
      perf.highFpsStreak += 1;
      perf.lowFpsStreak = 0;
    } else {
      perf.lowFpsStreak = 0;
      perf.highFpsStreak = 0;
    }

    if (perf.lowFpsStreak >= 2) {
      perf.renderSkip = 1;
      window.onkanPerfMode = "low";
    } else if (perf.highFpsStreak >= 3) {
      perf.renderSkip = 0;
      window.onkanPerfMode = "normal";
    }
  }

  function updateHud() {
    if (!state.game) return;
    const totalNotes = state.game.notes.length || 1;
    const maxRaw = totalNotes * 1200;
    const normalized = Math.round(Math.min(1_000_000, (state.game.scoreRaw / maxRaw) * 1_000_000));
    state.game.scoreNormalized = normalized;
    els.playScore.textContent = String(normalized);
    els.playCombo.textContent = String(state.game.combo);
    els.playTimer.textContent = Math.max(0, getGameTimeMs() / 1000).toFixed(1);
  }

  function shouldEndGame() {
    if (!state.game) return false;
    const pendingCount = state.game.notes.filter((note) => note.status === "pending").length;
    if (pendingCount > 0) return false;
    const lastNote = state.game.notes[state.game.notes.length - 1];
    if (!lastNote) return true;
    return getGameTimeMs() > lastNote.time_ms + 800;
  }

  async function flushPlayData() {
    if (!state.sessionId || !state.game) return;
    if (state.game.eventBuffer.length > 0) {
      await apiRequest(`/sessions/${state.sessionId}/events`, {
        method: "POST",
        body: { events: state.game.eventBuffer }
      });
    }
    const counts = state.game.counts;
    const judgedCount = counts.perfect + counts.great + counts.good + counts.miss;
    const weighted = counts.perfect * 1 + counts.great * 0.8 + counts.good * 0.5;
    const accuracy = judgedCount > 0 ? Number((weighted / judgedCount).toFixed(3)) : 0;

    const resultResponse = await apiRequest(`/sessions/${state.sessionId}/result`, {
      method: "POST",
      body: {
        score: state.game.scoreNormalized || 0,
        max_combo: state.game.maxCombo,
        counts: state.game.counts,
        accuracy,
        clear: counts.miss < Math.max(2, Math.floor(state.game.notes.length * 0.2))
      }
    });

    return { resultResponse, accuracy };
  }

  async function showResult(accuracy, resultResponse) {
    if (!state.game || !state.selectedSong) return;
    els.resultScore.textContent = String(state.game.scoreNormalized || 0);
    els.resultRank.textContent = resultResponse?.rank || "-";
    els.resultAccuracy.textContent = `${Math.round(accuracy * 100)}%`;
    els.resultPerfect.textContent = String(state.game.counts.perfect);
    els.resultGreat.textContent = String(state.game.counts.great);
    els.resultGood.textContent = String(state.game.counts.good);
    els.resultMiss.textContent = String(state.game.counts.miss);

    const leaderboard = await apiRequest(`/leaderboards/${state.selectedSong.song_id}?period=weekly`);
    els.leaderboardList.innerHTML = "";
    const entries = leaderboard.entries || [];
    if (entries.length === 0) {
      const li = document.createElement("li");
      li.textContent = "まだ記録がありません";
      els.leaderboardList.appendChild(li);
    } else {
      entries.slice(0, 5).forEach((entry) => {
        const li = document.createElement("li");
        li.textContent = `${entry.rank}. ${entry.user_name} - ${entry.score}`;
        els.leaderboardList.appendChild(li);
      });
    }
    showScreen("screen-result");
  }

  async function endGame() {
    if (!state.game || !state.game.running) return;
    state.game.running = false;
    if (state.detectionUnsubscribe) {
      state.detectionUnsubscribe();
      state.detectionUnsubscribe = null;
    }
    setBadge("ready");
    try {
      const { resultResponse, accuracy } = await flushPlayData();
      await showResult(accuracy, resultResponse);
    } catch (err) {
      alert(`結果保存に失敗しました: ${err.message}`);
      showScreen("screen-song-select");
    }
  }

  function animate() {
    if (!state.game || !state.game.running) return;
    const now = performance.now();
    updatePerformanceMode(now);
    processMisses();
    const perf = state.game.perf;
    const renderInterval = perf.renderSkip + 1;
    if (perf.frameIndex % renderInterval === 0) {
      drawGameBoard();
    }
    updateHud();
    if (shouldEndGame()) {
      endGame();
      return;
    }
    requestAnimationFrame(animate);
  }

  async function startPlay() {
    if (!state.selectedSong) return;
    try {
      state.selectedChart = await apiRequest(`/songs/${state.selectedSong.song_id}/chart`);
      const sessionResponse = await apiRequest("/sessions", {
        method: "POST",
        body: {
          song_id: state.selectedSong.song_id,
          chart_id: state.selectedChart.chart_id,
          client: {
            platform: /iPhone|iPad|Android/i.test(navigator.userAgent) ? "mobile_web" : "desktop_web",
            app_version: "0.1.0"
          },
          calibration: {
            latency_ms: state.latencyMs
          }
        }
      });
      state.sessionId = sessionResponse.session_id;
      state.game = initializeGameState(state.selectedSong, state.selectedChart);
      window.onkanPerfMode = "normal";
      els.playSongTitle.textContent = state.selectedSong.title;
      els.detectedNote.textContent = "-";
      setBadge("ready");
      updateHud();

      if (state.detectionUnsubscribe) {
        state.detectionUnsubscribe();
      }
      state.detectionUnsubscribe = window.onkanPitchDetector.onDetection(handleDetection);

      showScreen("screen-play");
      requestAnimationFrame(animate);
    } catch (err) {
      alert(`プレイ開始に失敗しました: ${err.message}`);
    }
  }

  function bindEvents() {
    els.btnStart.addEventListener("click", () => {
      showScreen("screen-mic");
    });

    els.btnMicBack.addEventListener("click", () => {
      showScreen("screen-landing");
    });

    els.btnRequestMic.addEventListener("click", async () => {
      setMicStatus("マイクを初期化しています...");
      try {
        await window.onkanPitchDetector.init();
        await window.onkanPitchDetector.resume();
        setMicStatus("マイクの準備が完了しました");
        await loadSongs();
        showScreen("screen-song-select");
      } catch (err) {
        setMicStatus(`マイク初期化に失敗: ${err.message}`);
      }
    });

    els.difficultyFilter.addEventListener("change", () => {
      renderSongs();
    });

    els.btnSongBack.addEventListener("click", () => {
      showScreen("screen-mic");
    });

    els.btnCalibrationBack.addEventListener("click", () => {
      showScreen("screen-song-select");
    });

    els.latencySlider.addEventListener("input", () => {
      const value = Number(els.latencySlider.value);
      els.latencyValue.textContent = `${value}ms`;
      setLatencySetting(value);
    });

    els.btnPlayStart.addEventListener("click", () => {
      startPlay();
    });

    els.btnPlayStop.addEventListener("click", () => {
      endGame();
    });

    els.btnResultRetry.addEventListener("click", () => {
      startPlay();
    });

    els.btnResultSelect.addEventListener("click", async () => {
      await loadSongs();
      showScreen("screen-song-select");
    });
  }

  function cacheElements() {
    els.btnStart = document.getElementById("btn-start");
    els.btnMicBack = document.getElementById("btn-mic-back");
    els.btnRequestMic = document.getElementById("btn-request-mic");
    els.micStatus = document.getElementById("mic-status");
    els.songList = document.getElementById("song-list");
    els.difficultyFilter = document.getElementById("difficulty-filter");
    els.btnSongBack = document.getElementById("btn-song-back");
    els.selectedSongName = document.getElementById("selected-song-name");
    els.btnCalibrationBack = document.getElementById("btn-calibration-back");
    els.btnPlayStart = document.getElementById("btn-play-start");
    els.latencySlider = document.getElementById("latency-slider");
    els.latencyValue = document.getElementById("latency-value");
    els.playSongTitle = document.getElementById("play-song-title");
    els.playScore = document.getElementById("play-score");
    els.playCombo = document.getElementById("play-combo");
    els.playTimer = document.getElementById("play-timer");
    els.judgementBadge = document.getElementById("judgement-badge");
    els.gameCanvas = document.getElementById("game-canvas");
    els.detectedNote = document.getElementById("detected-note");
    els.btnPlayStop = document.getElementById("btn-play-stop");
    els.resultScore = document.getElementById("result-score");
    els.resultRank = document.getElementById("result-rank");
    els.resultAccuracy = document.getElementById("result-accuracy");
    els.resultPerfect = document.getElementById("result-perfect");
    els.resultGreat = document.getElementById("result-great");
    els.resultGood = document.getElementById("result-good");
    els.resultMiss = document.getElementById("result-miss");
    els.leaderboardList = document.getElementById("leaderboard-list");
    els.btnResultRetry = document.getElementById("btn-result-retry");
    els.btnResultSelect = document.getElementById("btn-result-select");
  }

  function bootstrap() {
    state.deviceId = getDeviceId();
    state.latencyMs = getLatencySetting();
    cacheElements();
    bindEvents();
    els.latencySlider.value = String(state.latencyMs);
    els.latencyValue.textContent = `${state.latencyMs}ms`;
    setBadge("ready");
    showScreen("screen-landing");
  }

  window.addEventListener("DOMContentLoaded", bootstrap);
})();
