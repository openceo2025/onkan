// 旧ゲーム（流れる譜面）用の API。いまのルート画面からは呼ばれていない（計画書 2.4）。
// 計画書 D6 のとおり SQLite へは移さず、従来の JSON ファイル（state.<env>.local.json）のまま
// ここへ切り出した。使われていない機能のために表を設計しない。
// server.js は `features.legacy_game_api` が有効なときだけこのモジュールを作る。無効な環境
// （staging / production）では、ここにある経路は 1 つも登録されず、未知の経路と同じ 404 になる。
// JSON ファイルも読まず、作らない。
//
// 書き込みのたびに全状態を書き直し、一時ファイル名が固定なので、同時の書き込みには弱い
// （計画書 2.2）。開発環境でしか動かさないので直さない。

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { sendJson, sendError, readJson, writeJson, parseBody } = require("./http-helpers");

function emptyState() {
  return {
    sessions: {},
    events: [],
    results: [],
    entitlements: {}
  };
}

function rankFromScore(score) {
  if (score >= 980000) return "SS";
  if (score >= 930000) return "S";
  if (score >= 850000) return "A";
  if (score >= 700000) return "B";
  return "C";
}

function maskDeviceName(deviceId) {
  return `Device-${deviceId.slice(0, 6)}`;
}

function getPeriodStart(period) {
  const now = new Date();
  const start = new Date(now);
  if (period === "daily") {
    start.setUTCHours(0, 0, 0, 0);
    return start;
  }
  if (period === "weekly") {
    const day = start.getUTCDay();
    const diff = (day + 6) % 7;
    start.setUTCDate(start.getUTCDate() - diff);
    start.setUTCHours(0, 0, 0, 0);
    return start;
  }
  return null;
}

function applyPeriod(results, period) {
  const periodStart = getPeriodStart(period);
  if (!periodStart) return results;
  return results.filter((result) => new Date(result.created_at) >= periodStart);
}

function hasContentAccess(song, entitlements) {
  if (song.is_free) return true;
  if (entitlements.subscription.status === "active") return true;
  return entitlements.contents.some((item) => item.content_id === song.song_id);
}

function createLegacyGameApi({ runtimeFile, songsFile, chartDir }) {
  let state = emptyState();

  async function load() {
    await fs.mkdir(path.dirname(runtimeFile), { recursive: true });
    try {
      state = await readJson(runtimeFile);
    } catch {
      state = emptyState();
      await writeJson(runtimeFile, state);
    }
    // 2026-12 以前のファイルには先生・生徒・練習結果なども入っている。ここでは読まないが、
    // 書き戻すときに消さないよう、ほかの項目はそのまま持ち回る。
    state.sessions ||= {};
    state.events ||= [];
    state.results ||= [];
    state.entitlements ||= {};
  }

  async function save() {
    await writeJson(runtimeFile, state);
  }

  function getEntitlementsForDevice(deviceId) {
    if (!state.entitlements[deviceId]) {
      state.entitlements[deviceId] = {
        subscription: {
          status: "inactive",
          plan: null,
          valid_until: null
        },
        contents: []
      };
    }
    return state.entitlements[deviceId];
  }

  async function getSongsWithAccess(deviceId) {
    const { songs } = await readJson(songsFile);
    const entitlements = getEntitlementsForDevice(deviceId);
    return songs.map((song) => {
      const isLocked = !hasContentAccess(song, entitlements);
      return {
        ...song,
        is_locked: isLocked
      };
    });
  }

  async function getChart(chartId) {
    const filePath = path.join(chartDir, `${chartId}.json`);
    return readJson(filePath);
  }

  // 経路を受け持ったら true を返す。受け持たない経路は false を返し、呼び出し側が続きを判定する。
  async function handle(req, res, { method, route, parts, url, deviceId }) {
    if (method === "GET" && route === "/api/v1/songs") {
      const difficulty = url.searchParams.get("difficulty");
      const freeOnly = url.searchParams.get("free_only");
      let songs = await getSongsWithAccess(deviceId);
      if (difficulty) {
        songs = songs.filter((song) => song.difficulty === difficulty);
      }
      if (freeOnly === "true") {
        songs = songs.filter((song) => song.is_free);
      }
      sendJson(res, 200, { songs });
      return true;
    }

    if (method === "GET" && parts.length === 4 && parts[0] === "api" && parts[1] === "v1" && parts[2] === "songs") {
      const songId = parts[3];
      const songs = await getSongsWithAccess(deviceId);
      const song = songs.find((item) => item.song_id === songId);
      if (!song) {
        sendError(res, 404, "SONG_NOT_FOUND", "song was not found", { song_id: songId });
        return true;
      }
      sendJson(res, 200, song);
      return true;
    }

    if (
      method === "GET" &&
      parts.length === 5 &&
      parts[0] === "api" &&
      parts[1] === "v1" &&
      parts[2] === "songs" &&
      parts[4] === "chart"
    ) {
      const songId = parts[3];
      const songs = await getSongsWithAccess(deviceId);
      const song = songs.find((item) => item.song_id === songId);
      if (!song) {
        sendError(res, 404, "SONG_NOT_FOUND", "song was not found", { song_id: songId });
        return true;
      }
      if (song.is_locked) {
        sendError(res, 403, "CONTENT_LOCKED", "song is locked", { song_id: songId });
        return true;
      }
      const chart = await getChart(song.chart_id);
      sendJson(res, 200, chart);
      return true;
    }

    if (method === "POST" && route === "/api/v1/sessions") {
      const body = await parseBody(req);
      if (!body.song_id || !body.chart_id) {
        sendError(res, 400, "INVALID_REQUEST", "song_id and chart_id are required", {
          song_id: body.song_id,
          chart_id: body.chart_id
        });
        return true;
      }
      const sessionId = `sess_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      state.sessions[sessionId] = {
        session_id: sessionId,
        song_id: body.song_id,
        chart_id: body.chart_id,
        client: body.client || {},
        calibration: body.calibration || {},
        started_at: new Date().toISOString(),
        status: "active",
        device_id: deviceId
      };
      await save();
      sendJson(res, 201, {
        session_id: sessionId,
        started_at: state.sessions[sessionId].started_at
      });
      return true;
    }

    if (
      method === "POST" &&
      parts.length === 5 &&
      parts[0] === "api" &&
      parts[1] === "v1" &&
      parts[2] === "sessions" &&
      parts[4] === "events"
    ) {
      const sessionId = parts[3];
      const session = state.sessions[sessionId];
      if (!session) {
        sendError(res, 404, "SESSION_NOT_FOUND", "session was not found", { session_id: sessionId });
        return true;
      }
      const body = await parseBody(req);
      const events = Array.isArray(body.events) ? body.events : [];
      const now = new Date().toISOString();
      for (const event of events) {
        state.events.push({
          ...event,
          session_id: sessionId,
          song_id: session.song_id,
          device_id: session.device_id,
          created_at: now
        });
      }
      await save();
      sendJson(res, 202, { accepted: events.length });
      return true;
    }

    if (
      method === "POST" &&
      parts.length === 5 &&
      parts[0] === "api" &&
      parts[1] === "v1" &&
      parts[2] === "sessions" &&
      parts[4] === "result"
    ) {
      const sessionId = parts[3];
      const session = state.sessions[sessionId];
      if (!session) {
        sendError(res, 404, "SESSION_NOT_FOUND", "session was not found", { session_id: sessionId });
        return true;
      }
      const body = await parseBody(req);
      if (typeof body.score !== "number") {
        sendError(res, 400, "INVALID_REQUEST", "score is required", { field: "score" });
        return true;
      }
      const resultId = `res_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const rank = rankFromScore(body.score);
      const currentResult = {
        result_id: resultId,
        session_id: sessionId,
        song_id: session.song_id,
        chart_id: session.chart_id,
        score: body.score,
        max_combo: Number(body.max_combo || 0),
        counts: body.counts || {},
        accuracy: Number(body.accuracy || 0),
        clear: Boolean(body.clear),
        rank,
        device_id: session.device_id,
        created_at: new Date().toISOString()
      };
      const previousBest = state.results
        .filter((item) => item.song_id === session.song_id && item.device_id === session.device_id)
        .reduce((max, item) => Math.max(max, item.score), 0);
      state.results.push(currentResult);
      state.sessions[sessionId].status = "finished";
      await save();
      sendJson(res, 201, {
        result_id: resultId,
        rank,
        best_score_updated: body.score > previousBest
      });
      return true;
    }

    if (
      method === "GET" &&
      parts.length === 4 &&
      parts[0] === "api" &&
      parts[1] === "v1" &&
      parts[2] === "leaderboards"
    ) {
      const songId = parts[3];
      const period = url.searchParams.get("period") || "all";
      const filtered = applyPeriod(state.results.filter((item) => item.song_id === songId), period);
      const sorted = filtered.sort((a, b) => b.score - a.score).slice(0, 50);
      const entries = sorted.map((item, index) => ({
        rank: index + 1,
        user_name: maskDeviceName(item.device_id),
        score: item.score,
        accuracy: item.accuracy,
        played_at: item.created_at
      }));
      sendJson(res, 200, {
        song_id: songId,
        period,
        entries
      });
      return true;
    }

    if (method === "GET" && route === "/api/v1/me/entitlements") {
      const entitlements = getEntitlementsForDevice(deviceId);
      sendJson(res, 200, {
        device_id: deviceId,
        subscription: entitlements.subscription,
        contents: entitlements.contents
      });
      return true;
    }

    if (method === "GET" && route === "/api/v1/me/subscription") {
      const entitlements = getEntitlementsForDevice(deviceId);
      sendJson(res, 200, {
        device_id: deviceId,
        subscription: entitlements.subscription
      });
      return true;
    }

    return false;
  }

  return { load, handle };
}

module.exports = { createLegacyGameApi };
