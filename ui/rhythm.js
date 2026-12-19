import { TRACKS, PITCHES, DIFFICULTY_LEVELS, composeRound, createJudge, difficultyFor } from "./rhythm-score.js";
import { acousticClock, createSoundboard } from "./rhythm-audio.js";

const $r = (id) => document.getElementById(id);
const sound = createSoundboard();
const bests = new Map(); // このタブを離れたら消える。教室や端末のストレージへは書き込まない。
const state = {
  view: "lobby", selected: TRACKS[0].id, token: 0, asking: false, running: null, observed: null, animation: 0,
  excerpt: false, excerptTimer: 0, difficulty: 0, haveMatch: true
};
const info = {
  perfect: ["PERFECT", "ぴったり"], great: ["GREAT", "いいタイミング"], catch: ["GOOD", "音は合ってる"],
  wrong: ["WRONG NOTE", "ちがう音"], skip: ["MISS", "打鍵なし"]
};

function node(tag, className = "", text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function btn(className, text) {
  const el = node("button", className, text);
  el.type = "button";
  return el;
}

function noteName(note) {
  const pitch = PITCHES.find((p) => p.note === note);
  return pitch ? (pitch.high ? "高い" : "") + pitch.ja : "—";
}

function options() {
  return {
    guide: $r("guide").checked,
    beatGain: $r("only-cues").checked ? 0 : 1,
    round: roundFor(catalogById.get(state.selected))
  };
}

function show(name, focus = true) {
  state.view = name;
  for (const id of ["lobby", "play", "result"]) $r(id).hidden = name !== id;
  document.body.dataset.view = name;
  window.scrollTo(0, 0);
  if (focus) $r(name === "lobby" ? "title" : name === "play" ? "play" : "result-title").focus({ preventScroll: true });
}

function stop() {
  state.token += 1;
  state.asking = false;
  cancelAnimationFrame(state.animation);
  state.animation = 0;
  state.running = null;
  clearExcerpt();
  sound.stop();
  $r("retry").disabled = false;
  $r("start").disabled = !state.haveMatch;
}

function quit(message = "") {
  stop();
  $r("lobby-status").textContent = message || "マイク・ログイン不要　/　教室の成績には残りません";
  $r("result-status").textContent = "";
  drawLobby();
  show("lobby");
  $r("start").focus({ preventScroll: true });
}

function choose(id) {
  if (id === state.selected) return;
  stop();
  state.selected = id;
  drawLobby();
}

function normalized(text) {
  return text.normalize("NFKD").toLowerCase().replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC").replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[^\p{L}\p{N}゙゚]/gu, "");
}

// モバイルで検索・キー入力するたびに、数十曲分の譜面を作り直さない。
const catalog = TRACKS.map((track) => {
  const normal = composeRound(track.id);
  const slow = composeRound(track.id, 0.8);
  return {
    track, normal, slow, rating: difficultyFor(normal), slowRating: difficultyFor(slow),
    haystacks: [track.name, track.composer, track.aliases || "", track.subtitle].map(normalized)
  };
}).sort((a, b) => a.rating.score - b.rating.score || a.track.name.localeCompare(b.track.name, "ja"));
const catalogById = new Map(catalog.map((entry) => [entry.track.id, entry]));
const roundFor = (entry) => $r("slow").checked ? entry.slow : entry.normal;

function badge(el, { rank, label }) {
  el.dataset.rank = String(rank);
  el.textContent = rank + " " + label;
}

function drawDifficultyFilters() {
  const filters = [ { rank: 0, label: "すべて" }, ...DIFFICULTY_LEVELS ];
  $r("difficulty-filters").replaceChildren(...filters.map(({ rank, label }) => {
    const chip = btn("difficulty-chip", "");
    chip.dataset.rank = String(rank);
    chip.append(node("span", "", rank ? rank + " " + label : label), node("small", "rank-count"));
    chip.addEventListener("click", () => { state.difficulty = rank; filterTracks(); });
    return chip;
  }));
}

function drawTrackList() {
  $r("tracks").replaceChildren(...catalog.map((item) => {
    const { track, rating } = item;
    const entry = btn("track", "");
    item.button = entry;
    entry.dataset.track = track.id;
    entry.dataset.genre = track.category;
    entry.dataset.rank = String(rating.level.rank);
    entry.addEventListener("click", () => choose(track.id));
    const disc = node("span", "disc", track.number);
    disc.setAttribute("aria-hidden", "true");
    const desc = node("span", "track-desc");
    desc.append(node("b", "", track.name), node("span", "track-meta", track.description));
    const pace = node("span", "track-pace");
    const level = node("b", "rank-badge");
    badge(level, rating.level);
    item.bpmNode = node("small", "bpm");
    pace.append(level, item.bpmNode);
    entry.append(disc, desc, pace);
    return entry;
  }));
}

function filterTracks() {
  const genre = $r("genre").value;
  const query = $r("track-search").value.trim().split(/\s+/u).map(normalized).filter(Boolean);
  const counts = Array(DIFFICULTY_LEVELS.length + 1).fill(0);
  const matches = [];
  for (const item of catalog) {
    const { track, rating, haystacks, button } = item;
    const genreMatches = genre === "all" || track.category === genre;
    const searchMatches = query.every((word) => haystacks.some((value) => value.includes(word)));
    const found = genreMatches && searchMatches;
    const rank = rating.level.rank;
    if (found) { counts[0] += 1; counts[rank] += 1; }
    const hit = found && (state.difficulty === 0 || state.difficulty === rank);
    button.hidden = !hit;
    if (hit) matches.push(item);
  }
  for (const [rank, chip] of [...$r("difficulty-filters").children].entries()) {
    chip.setAttribute("aria-pressed", String(rank === state.difficulty));
    chip.querySelector(".rank-count").textContent = counts[rank] + "曲";
  }
  $r("difficulty-hint").textContent = DIFFICULTY_LEVELS[state.difficulty - 1]?.detail
    ?? "音の選択・跳躍・半音と、打つ間隔・リズムから分類。";
  $r("track-count").textContent = matches.length + " / " + TRACKS.length + " 曲";
  state.haveMatch = matches.length > 0;
  $r("no-tracks").hidden = state.haveMatch;
  $r("tracks").hidden = !state.haveMatch;
  $r("tracks").scrollTop = 0;
  if (!state.haveMatch) stop();
  else if (!matches.some(({ track }) => track.id === state.selected)) {
    stop();
    state.selected = matches[0].track.id;
  } else {
    revealSelection();
  }
  drawLobby();
}

function revealSelection() {
  const container = $r("tracks");
  const row = catalogById.get(state.selected).button;
  const outer = container.getBoundingClientRect(), inner = row.getBoundingClientRect();
  if (inner.bottom > outer.bottom || inner.top < outer.top) {
    container.scrollTop += inner.top - outer.top - 3;
  }
}

function drawLobby() {
  const item = catalogById.get(state.selected), { rating, slowRating } = item;
  const round = roundFor(item);
  setTheme(round.track);
  for (const option of catalog) {
    option.button.setAttribute("aria-pressed", String(state.haveMatch && option === item));
    option.bpmNode.textContent = roundFor(option).bpm + " BPM";
  }
  $r("selected-difficulty").hidden = !state.haveMatch;
  $r("listen-excerpt").disabled = $r("start").disabled = !state.haveMatch || state.asking;
  $r("preview-keys").hidden = !state.haveMatch;
  if (!$r("preview-keys").hidden && $r("preview-keys").dataset.track !== round.track.id) {
    $r("preview-keys").dataset.track = round.track.id;
    mountPads($r("preview-keys"), round.pitches);
  }
  $r("selected-song").textContent = state.haveMatch ? round.track.name : "該当する曲なし";
  $r("track-credit").textContent = !state.haveMatch ? "条件を変えると曲を試聴・プレイできます。"
    : round.track.original ? "ONKAN オリジナル"
    : round.track.composer + "　/　" + round.track.published + "年の刊行資料あり　/　" + round.track.section;
  badge($r("selected-rank"), rating.level);
  const active = round.speed === 1 ? rating : slowRating;
  $r("difficulty-stats").textContent = "速い箇所の打鍵間隔 約" + active.quickGap.toFixed(2) + "秒"
    + (rating.accidentals ? "　/　半音あり" : "");
  const slowText = $r("slow-difficulty");
  slowText.hidden = round.speed === 1;
  slowText.textContent = "ゆっくりの目安： " + slowRating.level.rank + " " + slowRating.level.label;
  $r("key-label").textContent = state.haveMatch ? round.pitches.length + " 鍵" : "";
  $r("start-details").textContent = state.haveMatch ? "約" + Math.round(round.duration) + "秒" : "";
}

function setTheme(track) {
  document.body.dataset.track = track.id;
  document.body.dataset.genre = track.category;
}

function mountPads(container, pitches) {
  container.classList.toggle("many-pads", pitches.length > 6);
  container.classList.toggle("extra-pads", pitches.length > 10);
  container.style.setProperty("--columns", String(pitches.length));
  container.style.setProperty("--compact-columns", String(Math.ceil(pitches.length / 2)));
  container.replaceChildren(...drawPads(pitches));
}

function drawPads(pitches) {
  return pitches.map((pitch) => {
    const button = btn("pad", "");
    button.dataset.key = pitch.code;
    button.dataset.note = pitch.note;
    button.dataset.pitch = pitch.letter;
    button.classList.toggle("accidental", pitch.sharp);
    button.setAttribute("aria-label", noteName(pitch.note) + " (" + pitch.key + " キー)");
    button.setAttribute("aria-keyshortcuts", pitch.key);
    button.append(node("span", "pad-dot"), node("b", "", pitch.ja), node("kbd", "", pitch.key));
    if (pitch.high) button.append(node("small", "pad-high", "高"));
    // pointerdown で発音して遅れを抑える。Enter / Space / 支援機能の click も受け付ける。
    button.addEventListener("pointerdown", (event) => {
      if (event.button === 0) input(pitch.note, event.timeStamp);
    });
    button.addEventListener("click", (event) => {
      if (event.detail === 0) input(pitch.note, event.timeStamp);
    });
    button.addEventListener("keydown", (event) => {
      if (event.repeat && (event.key === " " || event.key === "Enter")) event.preventDefault();
    });
    return button;
  });
}

let lastPreview = 0;
async function audition(note, screen) {
  const token = state.token;
  clearExcerpt();
  const latest = ++lastPreview;
  try {
    await sound.wake();
    if (token === state.token && latest === lastPreview && state.view === screen && !state.asking) sound.listen(note);
  } catch {
    if (token === state.token) $r(screen + "-status").textContent = "音を鳴らせません。ブラウザで音の出力を確認してください。";
  }
}

function clearExcerpt() {
  lastPreview += 1;
  clearTimeout(state.excerptTimer);
  state.excerpt = false;
  state.excerptTimer = 0;
  sound.stopPreview();
  const button = $r("listen-excerpt");
  button.textContent = "♪ 試聴";
  button.setAttribute("aria-pressed", "false");
}

async function listenExcerpt() {
  if (!state.haveMatch || state.asking || state.view !== "lobby") return;
  const wasPlaying = state.excerpt;
  clearExcerpt();
  if (wasPlaying) return;
  const seq = lastPreview;
  const token = state.token;
  const { round } = options();
  const button = $r("listen-excerpt");
  state.excerpt = true;
  button.textContent = "■ 試聴を止める";
  button.setAttribute("aria-pressed", "true");
  try {
    await sound.wake();
    if (seq !== lastPreview || token !== state.token || state.view !== "lobby") return;
    state.excerptTimer = setTimeout(clearExcerpt, sound.listenPhrase(round) * 1000);
  } catch {
    if (seq !== lastPreview || token !== state.token) return;
    clearExcerpt();
    $r("lobby-status").textContent = "試聴できません。ブラウザの音声出力を確認してください。";
  }
}

function watch(ctx) {
  if (state.observed === ctx) return;
  state.observed = ctx;
  ctx.addEventListener("statechange", () => {
    if (state.running && ctx.state !== "running") quit("音声が中断されました。最初からもう一度プレイできます。");
  });
}

async function start() {
  if (!state.haveMatch || state.asking || state.running) return;
  stop();
  const token = state.token;
  const settings = options();
  const status = $r(state.view === "result" ? "result-status" : "lobby-status");
  state.asking = true;
  $r("start").disabled = $r("retry").disabled = true;
  status.textContent = "音を準備しています…";
  try {
    const ctx = await sound.wake();
    if (token !== state.token) return;
    watch(ctx);
    const { round, guide, beatGain } = settings;
    const t0 = sound.start(round, beatGain);
    state.running = {
      round, guide, beatGain, t0, ctx, judge: createJudge(round),
      marks: new Map(), beat: null, judgmentAt: -100, lastPercent: -1
    };
    preparePlay(state.running);
    show("play");
    state.animation = requestAnimationFrame(tick);
  } catch (err) {
    if (token === state.token) {
      stop();
      status.textContent = "音声を開始できません。音の出力を確認して、もう一度押してください。";
    }
  } finally {
    if (token === state.token) {
      state.asking = false;
      $r("start").disabled = $r("retry").disabled = false;
    }
  }
}

function preparePlay(game) {
  const { round } = game;
  setTheme(round.track);
  $r("playing-meta").textContent = round.track.subtitle + " / " + catalogById.get(round.track.id).rating.level.label + " / " + round.bpm + " BPM" + (game.guide ? " / GUIDE" : "");
  $r("playing-title").textContent = round.track.name;
  mountPads($r("pads"), round.pitches);
  $r("notes").replaceChildren();
  $r("judgment").replaceChildren();
  $r("countdown").hidden = false;
  $r("countdown").firstElementChild.textContent = "READY";
  $r("pitch-guide").hidden = true;
  $r("stage").classList.remove("call", "strike");
  $r("stage").dataset.beat = "-1";
  for (const dot of $r("beats").children) dot.className = "";
  updateHud(game);
  updateProgress(0);
}

function updateHud(game) {
  const { score, combo, total } = game.judge.summary();
  $r("score").textContent = String(score).padStart(6, "0");
  $r("combo").textContent = String(combo);
  $r("progress-counter").textContent = game.judge.index + " / " + total;
}

function updateProgress(percentage) {
  $r("track-progress").setAttribute("aria-valuenow", String(percentage));
  $r("track-progress").firstElementChild.style.transform = "scaleX(" + percentage / 100 + ")";
}

function cueGlow(active, text) {
  $r("stage").classList.toggle("call", active);
  $r("pitch-guide").hidden = !active || !text;
  if (active && text) $r("pitch-guide").textContent = "聴こえた音 · " + text;
}

function drawClock(game, elapsed) {
  const { round } = game;
  const beat = Math.floor(elapsed / round.secondsPerBeat);
  if (game.beat !== beat) {
    game.beat = beat;
    $r("stage").dataset.beat = String(beat);
    for (const [i, dot] of [...$r("beats").children].entries()) {
      dot.className = beat >= 0 && beat % 4 === i ? "active" : "";
    }
    $r("countdown").hidden = beat >= 3;
    if (beat < 3 && beat >= 0) $r("countdown").firstElementChild.textContent = String(3 - beat);
  }
  const phase = elapsed / round.secondsPerBeat - beat;
  $r("stage").style.setProperty("--pulse", String(Math.max(0, 1 - phase * 5)));
  const percent = Math.max(0, Math.min(100, Math.round(elapsed * 100 / round.duration)));
  if (game.lastPercent !== percent) {
    game.lastPercent = percent;
    updateProgress(percent);
  }
}

function drawNotes(game, elapsed) {
  const time = game.round.secondsPerBeat;
  const next = game.judge.index;
  let call = false;
  let guideText = "";
  for (const [i, marker] of game.marks) {
    if (i < next) { marker.remove(); game.marks.delete(i); }
  }

  for (let i = next; i < game.round.chart.length; i += 1) {
    const cue = game.round.chart[i];
    const away = (cue.hit - elapsed) / time;
    if (away > 1.72) break;
    let marker = game.marks.get(i);
    if (!marker) {
      marker = node("span", "marker");
      marker.append(node("i", "", "♪"));
      $r("notes").appendChild(marker);
      game.marks.set(i, marker);
    }
    marker.style.top = (82 - 42 * away).toFixed(2) + "%";
    marker.classList.toggle("has-sounded", away <= 1);
    marker.classList.toggle("hittable", Math.abs(cue.hit - elapsed) <= 0.125);
    if (away <= 1 && away >= -0.125) {
      call = away >= 0.58;
      if (game.guide) guideText = noteName(cue.note);
    }
  }
  cueGlow(call, guideText);
  if (game.guide && guideText) $r("pitch-guide").hidden = false;
}

function flashPad(note) {
  const id = state.view === "play" ? "pads" : "preview-keys";
  const key = [...$r(id).children].find((el) => el.dataset.note === note);
  if (!key) return;
  key.classList.remove("pressed");
  void key.offsetWidth;
  key.classList.add("pressed");
}

function reportHit(game, row, at) {
  const label = info[row.kind];
  const details = row.kind === "wrong" ? "聴こえた音は " + noteName(row.expected)
    : row.kind === "skip" ? "聴こえた音は " + noteName(row.expected)
    : Math.abs(row.offset) < 0.016 ? label[1]
    : (row.offset < 0 ? "早め " : "遅め ") + Math.round(Math.abs(row.offset) * 1000) + " ms";
  const box = $r("judgment");
  box.className = "judgment " + row.kind;
  box.replaceChildren(node("b", "", label[0]), node("span", "", details));
  $r("stage").classList.toggle("strike", row.kind !== "skip");
  game.judgmentAt = at;
  updateHud(game);
}

function input(note, timestamp) {
  if (state.asking) return;
  const game = state.running;
  flashPad(note);
  if (!game) {
    if (state.view === "lobby") audition(note, "lobby");
    return;
  }
  const now = performance.now();
  const at = acousticClock(game.ctx, timestamp, now) - game.t0;
  const outcome = game.judge.strike(note, at);
  const row = outcome.row || outcome.elapsed.at(-1);
  if (row) reportHit(game, row, at);
  if (outcome.row) sound.answer(note, outcome.row.kind);
}

function tick(now) {
  const game = state.running;
  if (!game) return;
  const elapsed = acousticClock(game.ctx, now, performance.now()) - game.t0;
  // フレーム直前に指が触れて、イベント配送だけが次のフレームになる場合を待つ。
  // 入力そのものの判定窓は広げず、イベントの時刻で採点する。
  const missed = game.judge.advance(elapsed - 0.032);
  if (missed.length) reportHit(game, missed.at(-1), elapsed);
  if (elapsed >= game.round.duration) {
    finish(game);
    return;
  }
  const delta = elapsed - game.judgmentAt;
  if (delta > 0.43) $r("stage").classList.remove("strike");
  if (delta > 1.05 && $r("judgment").childElementCount) $r("judgment").replaceChildren();
  drawClock(game, elapsed);
  drawNotes(game, elapsed);
  state.animation = requestAnimationFrame(tick);
}

function finish(game) {
  const { round } = game;
  game.judge.advance(round.duration);
  const result = game.judge.summary();
  stop();
  const key = [round.track.id, round.bpm, game.guide, game.beatGain].join("/");
  const record = bests.get(key);
  bests.set(key, Math.max(record ?? 0, result.score));
  $r("result-meta").textContent = round.track.name + "　/　" + round.bpm + " BPM" + (game.guide ? "　/　音名ヒントあり" : "");
  $r("result-title").textContent = result.combo === result.total ? "フルコンボ！" : "ラウンド終了";
  $r("result-message").textContent = result.matched >= result.total * 0.8 ? "音とビート、いい呼吸。" : "まずは鳴った音を聴いて、次の拍で返してみよう。";
  $r("final-score").textContent = String(result.score).padStart(6, "0");
  $r("grade").textContent = result.grade;
  $r("grade").setAttribute("aria-label", "今回のプレイ評価 " + result.grade);
  $r("matched").textContent = result.matched + " / " + result.total;
  $r("max-combo").textContent = String(result.bestCombo);
  $r("median").textContent = result.median === null ? "—" : result.median + " ms";
  $r("personal").textContent = record === undefined ? "この曲・設定の最初の記録"
    : result.score > record ? "自己ベスト更新！" : "自己ベスト  " + String(record).padStart(6, "0");
  const breakdown = Object.entries(result.counts).map(([k, count]) => {
    const li = node("li", k);
    li.append(node("span", "", info[k][0]), node("b", "", String(count)));
    return li;
  });
  $r("breakdown").replaceChildren(...breakdown);
  $r("history-detail").textContent = "番号を押すと、出題された音を聞き直せます。";
  const details = result.rows.map((row) => {
    const b = btn("beat-result " + row.kind, String(row.index + 1));
    b.setAttribute("aria-label", (row.index + 1) + "打目、" + info[row.kind][1] + "、出題 " + noteName(row.expected));
    b.addEventListener("click", () => {
      const ms = row.offset === null ? "" : "　" + (row.offset < 0 ? "−" : "+") + Math.abs(Math.round(row.offset * 1000)) + " ms";
      $r("history-detail").textContent = (row.index + 1) + "打目　出題 " + noteName(row.expected)
        + "　打鍵 " + noteName(row.note) + ms;
      audition(row.expected, "result");
    });
    return b;
  });
  $r("timeline").replaceChildren(...details);
  $r("result-status").textContent = "";
  show("result");
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && (state.running || state.asking)) { e.preventDefault(); quit(); return; }
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || state.view === "result"
      || !state.haveMatch || e.target.matches?.("input, select, textarea, [contenteditable]")) return;
  const pitch = (state.running?.round ?? options().round).pitches.find((p) => p.code === e.code);
  if (!pitch) return;
  e.preventDefault();
  input(pitch.note, e.timeStamp);
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) return;
  if (state.running || state.asking) quit("画面を離れたため中断しました。最初から遊び直せます。");
  else { state.token += 1; clearExcerpt(); sound.stop(); }
});
window.addEventListener("pagehide", () => {
  if (state.running || state.asking) quit();
  else stop();
});

$r("start").addEventListener("click", start);
$r("listen-excerpt").addEventListener("click", listenExcerpt);
$r("genre").addEventListener("change", filterTracks);
$r("track-search").addEventListener("input", (event) => { if (!event.isComposing) filterTracks(); });
$r("track-search").addEventListener("compositionend", filterTracks);
$r("reset-filters").addEventListener("click", () => {
  $r("genre").value = "all";
  $r("track-search").value = "";
  state.difficulty = 0;
  filterTracks();
  $r("track-search").focus();
});
$r("retry").addEventListener("click", start);
$r("quit").addEventListener("click", () => quit());
$r("return").addEventListener("click", () => quit());
$r("slow").addEventListener("change", drawLobby);
if (location.protocol === "file:" || document.documentElement.hasAttribute("data-portable")) {
  $r("notebook-link").hidden = true;
  $r("offline-label").hidden = false;
}
drawDifficultyFilters();
drawTrackList();
filterTracks();
