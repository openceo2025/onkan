(function () {
  const ACCOUNT_KEY = "onkan_account";
  const NATURAL_NOTES = ["C4", "D4", "E4", "F4", "G4", "A4", "B4", "C5", "D5", "E5"];
  const NOTE_DISPLAY = {
    C4: "ド",
    "C#4": "ド#",
    D4: "レ",
    "D#4": "レ#",
    E4: "ミ",
    F4: "ファ",
    "F#4": "ファ#",
    G4: "ソ",
    "G#4": "ソ#",
    A4: "ラ",
    "A#4": "ラ#",
    B4: "シ",
    C5: "高ド",
    "C#5": "高ド#",
    D5: "高レ",
    "D#5": "高レ#",
    E5: "高ミ"
  };
  const PIANO_KEYS = [
    { note: "C4", label: "C", code: "KeyA", hint: "A", audio: "040.wav" },
    { note: "C#4", label: "C#", code: "KeyW", hint: "W", audio: "041.wav", sharp: true, left: 7 },
    { note: "D4", label: "D", code: "KeyS", hint: "S", audio: "042.wav" },
    { note: "D#4", label: "D#", code: "KeyE", hint: "E", audio: "043.wav", sharp: true, left: 17 },
    { note: "E4", label: "E", code: "KeyD", hint: "D", audio: "044.wav" },
    { note: "F4", label: "F", code: "KeyF", hint: "F", audio: "045.wav" },
    { note: "F#4", label: "F#", code: "KeyT", hint: "T", audio: "046.wav", sharp: true, left: 37 },
    { note: "G4", label: "G", code: "KeyG", hint: "G", audio: "047.wav" },
    { note: "G#4", label: "G#", code: "KeyY", hint: "Y", audio: "048.wav", sharp: true, left: 47 },
    { note: "A4", label: "A", code: "KeyH", hint: "H", audio: "049.wav" },
    { note: "A#4", label: "A#", code: "KeyU", hint: "U", audio: "050.wav", sharp: true, left: 57 },
    { note: "B4", label: "B", code: "KeyJ", hint: "J", audio: "051.wav" },
    { note: "C5", label: "C", code: "KeyK", hint: "K", audio: "052.wav" },
    { note: "C#5", label: "C#", code: "KeyO", hint: "O", audio: "053.wav", sharp: true, left: 77 },
    { note: "D5", label: "D", code: "KeyL", hint: "L", audio: "054.wav" },
    { note: "D#5", label: "D#", code: "KeyP", hint: "P", audio: "055.wav", sharp: true, left: 87 },
    { note: "E5", label: "E", code: "Semicolon", hint: ";", audio: "056.wav" }
  ];
  // Note-head tops: centre of note-head sits on line / in space.
  // Staff lines at 148/124/100/76/52px (E4→F5, 24px apart).
  // Note-head height 21px → centre = top + 10.5px.
  const NOTE_TOP = {
    C4: 162,  // ledger line below
    D4: 150,  // below bottom line
    E4: 138,  // line-1 (E4 = 148)
    F4: 126,  // space 1 (136)
    G4: 114,  // line-2 (G4 = 124) ← ト音
    A4: 102,  // space 2 (112)
    B4: 90,   // line-3 (B4 = 100)
    C5: 78,   // space 3 (88)
    D5: 66,   // line-4 (D5 = 76)
    E5: 54    // space 4 (64)
  };

  const state = {
    account: null,
    students: [],
    assignments: [],
    results: [],
    progress: null,
    training: null,
    lastTrainingConfig: null,
    micUnsubscribe: null,
    attackUnsubscribe: null,
    pitchUnsubscribe: null,
    noticeTimer: null,
    audio: new Map()
  };
  const els = {};

  function q(id) {
    return document.getElementById(id);
  }

  function create(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === "string") node.textContent = text;
    return node;
  }

  function accountHeaders() {
    return state.account ? { "X-Account-Id": state.account.account_id } : {};
  }

  async function api(path, options = {}) {
    const headers = { ...accountHeaders(), ...(options.headers || {}) };
    if (options.body) headers["Content-Type"] = "application/json";
    const response = await fetch(`/api/v1${path}`, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.error?.message || `${response.status} error`);
    }
    return payload;
  }

  function setNotice(message = "", type = "") {
    if (!els.appNotice) return;
    if (state.noticeTimer) {
      window.clearTimeout(state.noticeTimer);
      state.noticeTimer = null;
    }
    els.appNotice.textContent = message;
    els.appNotice.className = `app-notice${message ? " visible" : ""}${type ? ` ${type}` : ""}`;
    if (message && type === "success") {
      state.noticeTimer = window.setTimeout(() => setNotice(), 3200);
    }
  }

  async function runAction(action, failureMessage) {
    try {
      setNotice();
      await action();
    } catch (err) {
      setNotice(`${failureMessage}: ${err.message}`, "error");
    }
  }

  function show(screenId) {
    document.querySelectorAll(".screen").forEach((screen) => {
      screen.classList.toggle("active", screen.id === screenId);
    });
    document.body.classList.toggle("training-active", screenId === "training-screen");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function setRolePanel() {
    const isTeacher = state.account.role === "teacher";
    els.teacherPanel.classList.toggle("active", isTeacher);
    els.studentPanel.classList.toggle("active", !isTeacher);
    els.roleLabel.textContent = isTeacher ? "Teacher Account" : "Student Account";
    els.accountName.textContent = `${state.account.name}さん`;
    els.dashboardMessage.textContent = isTeacher
      ? "生徒の練習記録を見ながら、次のレッスンにつながる課題を作成できます。"
      : "課題に取り組み、楽譜から鍵盤を見つける速さを少しずつ育てましょう。";
  }

  async function login(role) {
    const { account } = await api("/auth/demo-login", { method: "POST", body: { role } });
    state.account = account;
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account));
    await loadDashboard();
  }

  async function restoreAccount() {
    const saved = localStorage.getItem(ACCOUNT_KEY);
    if (!saved) return false;
    try {
      state.account = JSON.parse(saved);
      const { account } = await api("/me");
      state.account = account;
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(account));
      return true;
    } catch {
      localStorage.removeItem(ACCOUNT_KEY);
      state.account = null;
      return false;
    }
  }

  async function logout() {
    stopMic();
    localStorage.removeItem(ACCOUNT_KEY);
    state.account = null;
    state.training = null;
    state.lastTrainingConfig = null;
    setNotice();
    show("login-screen");
  }

  async function loadDashboard() {
    if (!state.account) return;
    stopMic();
    setRolePanel();
    if (state.account.role === "teacher") {
      const [{ students }, { assignments }] = await Promise.all([api("/students"), api("/assignments")]);
      state.students = students;
      state.assignments = assignments;
      renderStudents();
      renderAssignmentStudents();
      await loadTeacherProgress();
    } else {
      const [{ assignments }, { results }, { progress }] = await Promise.all([
        api("/assignments"),
        api("/training-results"),
        api("/progress")
      ]);
      state.assignments = assignments;
      state.results = results;
      state.progress = progress;
      renderStudentDashboard();
    }
    show("dashboard-screen");
  }

  function renderStudents() {
    const fragment = document.createDocumentFragment();
    if (state.students.length === 0) {
      fragment.appendChild(create("div", "empty-state", "まだ生徒が登録されていません。"));
    } else {
      state.students.forEach((student) => {
        const item = create("div", "list-item student-item");
        const avatar = create("span", "student-avatar", Array.from(student.name || "生")[0] || "生");
        const body = create("div");
        body.appendChild(create("strong", "item-title", student.name));
        body.appendChild(create("span", "meta", `${student.level} / ${student.email || "メール未設定"}`));
        item.append(avatar, body);
        fragment.appendChild(item);
      });
    }
    els.studentList.replaceChildren(fragment);
  }

  function renderAssignmentStudents() {
    [els.assignmentStudent, els.progressStudent].forEach((select) => {
      const fragment = document.createDocumentFragment();
      state.students.forEach((student) => {
        const option = document.createElement("option");
        option.value = student.student_id;
        option.textContent = student.name;
        fragment.appendChild(option);
      });
      select.replaceChildren(fragment);
      select.disabled = state.students.length === 0;
    });
    els.assignmentSubmit.disabled = state.students.length === 0;
  }

  async function loadTeacherProgress() {
    const studentId = els.progressStudent.value || state.students[0]?.student_id;
    if (!studentId) {
      renderProgress(els.teacherProgress, {});
      renderHistory(els.teacherHistory, []);
      return;
    }
    const [{ results }, { progress }] = await Promise.all([
      api(`/training-results?student_id=${encodeURIComponent(studentId)}`),
      api(`/progress?student_id=${encodeURIComponent(studentId)}`)
    ]);
    renderProgress(els.teacherProgress, progress);
    renderHistory(els.teacherHistory, results);
  }

  function renderStudentDashboard() {
    const fragment = document.createDocumentFragment();
    if (state.assignments.length === 0) {
      const empty = create("div", "empty-state", "現在の課題はありません。自由練習に取り組めます。");
      fragment.appendChild(empty);
    } else {
      state.assignments.forEach((assignment) => {
        const completed = state.results.filter((result) => result.assignment_id === assignment.assignment_id).length;
        const target = Math.max(1, Number(assignment.target_sessions || 1));
        const card = create("article", "assignment-card");
        const title = create("h3", "", assignment.title);
        const meta = create("span", "meta", `${assignment.note_range} / 目標 ${target} 回 / 完了 ${completed} 回`);
        const progress = create("div", "assignment-progress");
        const bar = create("span");
        bar.style.width = `${Math.min(100, Math.round((completed / target) * 100))}%`;
        progress.appendChild(bar);
        const button = create("button", "btn secondary", "この課題を練習");
        button.type = "button";
        button.addEventListener("click", () => startTraining(assignment));
        card.append(title, meta, progress, button);
        fragment.appendChild(card);
      });
    }
    els.studentAssignments.replaceChildren(fragment);
    renderProgress(els.studentProgress, state.progress);
    renderHistory(els.studentHistory, state.results);
  }

  function renderProgress(target, progressPayload) {
    const progress = progressPayload?.progress || progressPayload || {};
    const weak = (progress.weak_notes || []).map((item) => item.note).join(", ") || "なし";
    const metrics = [
      ["練習回数", String(progress.sessions || 0)],
      ["平均正答率", `${Math.round((progress.average_accuracy || 0) * 100)}%`],
      ["平均反応", `${progress.average_reaction_ms || 0}ms`],
      ["苦手音", weak]
    ];
    const fragment = document.createDocumentFragment();
    metrics.forEach(([label, value]) => {
      const card = create("div", "metric-card");
      card.append(create("span", "", label), create("strong", "", value));
      fragment.appendChild(card);
    });
    target.replaceChildren(fragment);
  }

  function formatDate(value) {
    if (!value) return "-";
    return new Date(value).toLocaleString("ja-JP", {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function renderHistory(target, results) {
    const fragment = document.createDocumentFragment();
    if (!results.length) {
      fragment.appendChild(create("div", "empty-state", "まだ練習履歴がありません。"));
    } else {
      results.slice(0, 8).forEach((result) => {
        const item = create("div", "history-item");
        const date = create("span", "history-date", formatDate(result.created_at));
        const summary = create("div", "history-summary");
        summary.append(
          create("strong", "", `${Math.round(result.accuracy * 100)}%`),
          create("span", "", `${result.correct_count}/${result.total_questions} 正解`),
          create("span", "", `平均 ${result.average_reaction_ms}ms`)
        );
        item.append(date, summary);
        fragment.appendChild(item);
      });
    }
    target.replaceChildren(fragment);
  }

  async function addStudent(event) {
    event.preventDefault();
    const name = els.studentName.value.trim();
    if (!name) return;
    await api("/students", {
      method: "POST",
      body: {
        name,
        email: els.studentEmail.value.trim(),
        level: els.studentLevel.value
      }
    });
    els.studentForm.reset();
    setNotice("生徒を追加しました。", "success");
    await loadDashboard();
  }

  async function saveAssignment(event) {
    event.preventDefault();
    if (!els.assignmentStudent.value) {
      setNotice("課題を作成する生徒を先に追加してください。", "error");
      return;
    }
    await api("/assignments", {
      method: "POST",
      body: {
        student_id: els.assignmentStudent.value,
        title: els.assignmentTitle.value.trim(),
        note_range: els.assignmentRange.value,
        target_sessions: Math.max(1, Number(els.assignmentTarget.value || 1))
      }
    });
    setNotice("課題を保存しました。", "success");
    await loadDashboard();
  }

  function notesForRange(range) {
    const [start, end] = String(range || "").split("-");
    const startIndex = NATURAL_NOTES.indexOf(start);
    const endIndex = NATURAL_NOTES.indexOf(end);
    if (startIndex < 0 || endIndex < startIndex) return NATURAL_NOTES.slice();
    return NATURAL_NOTES.slice(startIndex, endIndex + 1);
  }

  function makeQuestion() {
    if (!state.training) return;
    const candidates = state.training.notes;
    const previous = state.training.current;
    let note = candidates[Math.floor(Math.random() * candidates.length)];
    if (candidates.length > 1) {
      while (note === previous) {
        note = candidates[Math.floor(Math.random() * candidates.length)];
      }
    }
    state.training.current = note;
    state.training.startedAt = performance.now();
    els.questionNote.textContent = note;
    els.questionNumber.textContent = `第 ${state.training.index + 1} 問`;
    els.noteDot.style.top = `${NOTE_TOP[note] ?? NOTE_TOP.G4}px`;
    els.noteDot.className = `note-marker${note === "C4" ? " ledger" : ""}`;
    els.trainingFeedback.className = "feedback";
    els.trainingFeedback.textContent = "表示された音を鍵盤で押してください。";
  }

  function startTraining(assignment = null) {
    const range = assignment?.note_range || "C4-E5";
    state.lastTrainingConfig = assignment || null;
    state.training = {
      assignment,
      notes: notesForRange(range),
      total: 12,
      index: 0,
      correct: 0,
      misses: [],
      reactions: [],
      current: "",
      awaitingNext: false,
      finishing: false
    };
    els.trainingContext.textContent = assignment ? `${assignment.title} / ${range}` : `自由練習 / ${range}`;
    els.correctCount.textContent = "0";
    els.questionCount.textContent = "0";
    els.trainingProgressBar.style.width = "0%";
    els.noteDisplay.textContent = "-";
    els.nowPlaying.textContent = "-";
    els.enableMic.disabled = false;
    els.enableMic.textContent = "実ピアノのマイク判定を有効化";
    els.micStatus.textContent = "画面鍵盤とパソコンのキー入力は、すぐに使えます。";
    show("training-screen");
    // Auto-collapse input monitor on mobile
    if (window.innerWidth <= 700) {
      els.inputMonitor.classList.add("collapsed");
      els.monitorToggle.setAttribute("aria-expanded", "false");
      els.monitorToggle.querySelector(".toggle-icon").textContent = "▼";
    } else {
      els.inputMonitor.classList.remove("collapsed");
      els.monitorToggle.setAttribute("aria-expanded", "true");
      els.monitorToggle.querySelector(".toggle-icon").textContent = "▲";
    }
    makeQuestion();
  }

  function updateTrainingProgress() {
    if (!state.training) return;
    els.correctCount.textContent = String(state.training.correct);
    els.questionCount.textContent = String(state.training.index);
    els.trainingProgressBar.style.width = `${Math.round((state.training.index / state.training.total) * 100)}%`;
  }

  function answer(note) {
    if (!state.training?.current || state.training.awaitingNext || state.training.finishing) return;
    state.training.awaitingNext = true;
    const expected = state.training.current;
    const ok = note === expected;
    const reaction = Math.round(performance.now() - state.training.startedAt);
    state.training.reactions.push(reaction);
    if (ok) {
      state.training.correct += 1;
      els.trainingFeedback.className = "feedback success";
      els.trainingFeedback.textContent = "正解です。次の音へ進みます。";
      els.noteDot.classList.add("clear");
    } else {
      state.training.misses.push(expected);
      els.trainingFeedback.className = "feedback error";
      els.trainingFeedback.textContent = `違います。正解は ${NOTE_DISPLAY[expected]}（${expected}）です。`;
      els.noteDot.classList.add("miss");
    }
    state.training.index += 1;
    updateTrainingProgress();
    flashKey(note, ok);
    if (state.training.index >= state.training.total) {
      window.setTimeout(() => finishTraining(), 650);
    } else {
      window.setTimeout(() => {
        if (!state.training) return;
        state.training.awaitingNext = false;
        makeQuestion();
      }, 650);
    }
  }

  function flashKey(note, ok) {
    document.querySelectorAll(".key").forEach((key) => key.classList.remove("correct", "wrong"));
    const key = document.querySelector(`[data-note="${note}"]`);
    if (key) key.classList.add(ok ? "correct" : "wrong");
    window.setTimeout(() => key?.classList.remove("correct", "wrong"), 420);
  }

  function renderKeyboard() {
    const fragment = document.createDocumentFragment();
    PIANO_KEYS.forEach((keyDef) => {
      const button = create("button", `key${keyDef.sharp ? " sharp" : ""}`);
      button.dataset.note = keyDef.note;
      button.dataset.code = keyDef.code;
      button.type = "button";
      button.setAttribute("aria-label", `${keyDef.note}、${keyDef.hint}キー`);
      if (keyDef.sharp) button.style.left = `${keyDef.left}%`;
      button.append(create("span", "key-label", keyDef.label), create("span", "key-hint", keyDef.hint));
      button.addEventListener("click", () => playPianoKey(keyDef));
      fragment.appendChild(button);
    });
    els.keyboard.replaceChildren(fragment);
  }

  function getAudio(keyDef) {
    if (!state.audio.has(keyDef.note)) {
      const audio = new Audio(`./wav/${keyDef.audio}`);
      audio.preload = "auto";
      state.audio.set(keyDef.note, audio);
    }
    return state.audio.get(keyDef.note);
  }

  function playPianoKey(keyDef) {
    const key = document.querySelector(`[data-code="${keyDef.code}"]`);
    key?.classList.add("playing");
    els.nowPlaying.textContent = NOTE_DISPLAY[keyDef.note] || keyDef.label;
    const audio = getAudio(keyDef);
    audio.currentTime = 0;
    audio.play().catch(() => {});
    window.setTimeout(() => key?.classList.remove("playing"), 150);
    answer(keyDef.note);
  }

  function buildSummary(training) {
    const total = training.index;
    const averageReaction = training.reactions.length
      ? Math.round(training.reactions.reduce((sum, value) => sum + value, 0) / training.reactions.length)
      : 0;
    const weakNotes = [...new Set(training.misses)];
    return {
      assignment: training.assignment,
      total,
      correct: training.correct,
      accuracy: total > 0 ? Number((training.correct / total).toFixed(3)) : 0,
      averageReaction,
      missedNotes: training.misses.slice(),
      weakNotes
    };
  }

  async function finishTraining() {
    if (!state.training || state.training.finishing) return;
    state.training.finishing = true;
    const summary = buildSummary(state.training);
    if (summary.total === 0) {
      state.training = null;
      stopMic();
      setNotice("回答がなかったため、記録は保存しませんでした。", "success");
      await loadDashboard();
      return;
    }
    try {
      await api("/training-results", {
        method: "POST",
        body: {
          assignment_id: summary.assignment?.assignment_id || "",
          mode: "random_notes",
          total_questions: summary.total,
          correct_count: summary.correct,
          accuracy: summary.accuracy,
          average_reaction_ms: summary.averageReaction,
          missed_notes: summary.missedNotes,
          weak_notes: summary.weakNotes
        }
      });
    } catch (err) {
      state.training.finishing = false;
      setNotice(`練習結果を保存できませんでした: ${err.message}`, "error");
      return;
    }
    state.training = null;
    stopMic();
    renderTrainingResult(summary);
    show("training-result-screen");
  }

  function renderTrainingResult(summary) {
    const accuracyPercent = Math.round(summary.accuracy * 100);
    els.resultAccuracy.textContent = `${accuracyPercent}%`;
    els.resultCorrect.textContent = `${summary.correct} / ${summary.total}`;
    els.resultReaction.textContent = `${summary.averageReaction}ms`;
    els.resultWeakNotes.textContent = summary.weakNotes.length ? summary.weakNotes.join(", ") : "なし";
    if (accuracyPercent >= 90) {
      els.resultMessage.textContent = "譜表から鍵盤まで、よく迷わず見つけられました。";
    } else if (accuracyPercent >= 70) {
      els.resultMessage.textContent = "安定して読めています。見直す音をもう一度確認しましょう。";
    } else {
      els.resultMessage.textContent = "苦手な音が見えてきました。同じ音域をゆっくり繰り返しましょう。";
    }
  }

  async function enableMic() {
    els.micStatus.textContent = "マイク許可後、周囲を静かにして約1秒お待ちください。環境音を測定します。";
    els.enableMic.disabled = true;
    try {
      if (!window.onkanPitchDetector) {
        throw new Error("マイク判定モジュールを読み込めませんでした。");
      }
      window.onkanPitchDetector.attachVisualizer(els.eq, els.noteDisplay);
      const initialized = await window.onkanPitchDetector.init();
      if (!initialized) throw new Error("マイクの初期化が中断されました。");
      await window.onkanPitchDetector.resume();
      unsubscribeMic();
      state.micUnsubscribe = window.onkanPitchDetector.onDetection((payload) => {
        // 受理条件はエンジン側のゲートを正本にする。ここで別の固定 margin を持たない。
        // クリッピング中は二重に防ぐ意味でここでも回答しない。
        if (!payload || payload.clipping) return;
        els.noteDisplay.textContent = payload.display || payload.note;
        answer(payload.note);
      });
      subscribeTwoStage();
      els.enableMic.textContent = "マイク判定は有効です";
      const inputNotice = window.onkanPitchDetector.getInputNotice?.();
      els.micStatus.textContent = inputNotice
        ? `判定を開始しました。${inputNotice}`
        : "判定を開始しました。表示された音符を実ピアノで弾いてください。";
    } catch (err) {
      els.enableMic.disabled = false;
      els.enableMic.textContent = "実ピアノのマイク判定を有効化";
      els.micStatus.textContent = `マイクを使えません: ${err.message}`;
    }
  }

  // ---- T-605: 二段階フィードバック ----
  //
  // 第1段 (attack) は音が鳴った瞬間に点ける。音名はまだ分からないので「鳴った」だけ出す。
  // 第2段 (pitch) が届いてから正誤を出す。二つを一度にまとめると、
  // 体感レスポンスが音程確定の待ち時間に引きずられる。

  function setStage(card, valueEl, stageState, text) {
    if (!card || !valueEl) return;
    card.dataset.state = stageState;
    valueEl.textContent = text;
  }

  function showCapabilityNotice() {
    const capability = window.onkanPitchDetector?.getCapability?.();
    if (!els.capabilityNotice) return capability;
    if (!capability || capability.mode === "full") {
      els.capabilityNotice.hidden = true;
      els.capabilityNotice.textContent = "";
    } else {
      // 二段階が使えないことを黙って隠さない。タイミング判定は出さない。
      els.capabilityNotice.hidden = false;
      els.capabilityNotice.textContent = capability.message
        || "この端末ではタイミング判定を使えません。音程のみで判定します。";
    }
    return capability;
  }

  function subscribeTwoStage() {
    const detector = window.onkanPitchDetector;
    const capability = showCapabilityNotice();
    if (!capability || !capability.twoStage || !detector?.onAttack || !detector?.onPitch) {
      if (els.twoStageFeedback) els.twoStageFeedback.hidden = true;
      return;
    }
    if (els.twoStageFeedback) els.twoStageFeedback.hidden = false;

    state.attackUnsubscribe = detector.onAttack((attack) => {
      setStage(els.stageAttack, els.stageAttackValue, attack.clipping ? "miss" : "hit",
        attack.clipping ? "入力大" : "鳴った");
      setStage(els.stagePitch, els.stagePitchValue, "waiting", "判定中…");
    });

    state.pitchUnsubscribe = detector.onPitch((pitch) => {
      if (pitch.status !== "resolved") {
        setStage(els.stagePitch, els.stagePitchValue, "miss",
          pitch.reject_reason === "clipped" ? "入力大" : "判定保留");
        return;
      }
      // onPitch は detector 側で onDetection より先に配られる。
      // よって answer() が次の問題へ進める前の、この発音に対応する出題音が読める。
      const expected = state.training?.current;
      const correct = expected ? pitch.effective_note === expected : null;
      setStage(els.stagePitch, els.stagePitchValue, correct === false ? "miss" : "hit",
        pitch.display || pitch.effective_note || "-");
    });
  }

  function unsubscribeMic() {
    if (state.micUnsubscribe) {
      state.micUnsubscribe();
      state.micUnsubscribe = null;
    }
    if (state.attackUnsubscribe) {
      state.attackUnsubscribe();
      state.attackUnsubscribe = null;
    }
    if (state.pitchUnsubscribe) {
      state.pitchUnsubscribe();
      state.pitchUnsubscribe = null;
    }
  }

  function noteLengthLabel(value) {
    if (value <= 15) return "短い（速い連打）";
    if (value <= 55) return "標準（16分音符）";
    return "長い（持続音向け）";
  }

  function updateTuningLabels(tuning) {
    els.tuneSensitivityValue.textContent = String(tuning.sensitivity);
    els.tuneNoteLengthValue.textContent = noteLengthLabel(tuning.noteLength);
  }

  function syncTuningControls() {
    const tuning = window.onkanPitchDetector?.getTuning?.();
    if (!tuning) return;
    els.tuneOctave.value = String(tuning.octave);
    els.tuneSensitivity.value = String(tuning.sensitivity);
    els.tuneNoteLength.value = String(tuning.noteLength);
    updateTuningLabels(tuning);
  }

  function applyTuning() {
    const applied = window.onkanPitchDetector?.setTuning?.({
      octave: Number(els.tuneOctave.value),
      sensitivity: Number(els.tuneSensitivity.value),
      noteLength: Number(els.tuneNoteLength.value)
    });
    if (applied) updateTuningLabels(applied);
  }

  function stopMic() {
    unsubscribeMic();
    const stopResult = window.onkanPitchDetector?.stop?.();
    if (stopResult?.catch) stopResult.catch(() => {});
    if (els.noteDisplay) els.noteDisplay.textContent = "-";
    if (els.twoStageFeedback) els.twoStageFeedback.hidden = true;
    setStage(els.stageAttack, els.stageAttackValue, "idle", "-");
    setStage(els.stagePitch, els.stagePitchValue, "idle", "-");
  }

  function isTypingTarget(target) {
    return target instanceof HTMLInputElement
      || target instanceof HTMLSelectElement
      || target instanceof HTMLTextAreaElement
      || target instanceof HTMLButtonElement;
  }

  function cacheElements() {
    Object.assign(els, {
      appNotice: q("app-notice"),
      loginTeacher: q("login-teacher"),
      loginStudent: q("login-student"),
      logout: q("logout"),
      roleLabel: q("role-label"),
      accountName: q("account-name"),
      dashboardMessage: q("dashboard-message"),
      teacherPanel: q("teacher-panel"),
      studentPanel: q("student-panel"),
      studentForm: q("student-form"),
      studentName: q("student-name"),
      studentEmail: q("student-email"),
      studentLevel: q("student-level"),
      studentList: q("student-list"),
      assignmentForm: q("assignment-form"),
      assignmentStudent: q("assignment-student"),
      assignmentTitle: q("assignment-title"),
      assignmentRange: q("assignment-range"),
      assignmentTarget: q("assignment-target"),
      progressStudent: q("progress-student"),
      teacherProgress: q("teacher-progress"),
      teacherHistory: q("teacher-history"),
      studentAssignments: q("student-assignments"),
      studentProgress: q("student-progress"),
      studentHistory: q("student-history"),
      startTraining: q("start-training"),
      trainingContext: q("training-context"),
      questionNote: q("question-note"),
      questionNumber: q("question-number"),
      noteDot: q("note-dot"),
      correctCount: q("correct-count"),
      questionCount: q("question-count"),
      trainingProgressBar: q("training-progress-bar"),
      trainingFeedback: q("training-feedback"),
      nowPlaying: q("nowplaying"),
      keyboard: q("keyboard"),
      eq: q("eq"),
      noteDisplay: q("note-display"),
      finishTraining: q("finish-training"),
      enableMic: q("enable-mic"),
      micStatus: q("mic-status"),
      twoStageFeedback: q("two-stage-feedback"),
      stageAttack: q("stage-attack"),
      stageAttackValue: q("stage-attack-value"),
      stagePitch: q("stage-pitch"),
      stagePitchValue: q("stage-pitch-value"),
      capabilityNotice: q("capability-notice"),
      tuneOctave: q("tune-octave"),
      tuneSensitivity: q("tune-sensitivity"),
      tuneSensitivityValue: q("tune-sensitivity-value"),
      tuneNoteLength: q("tune-note-length"),
      tuneNoteLengthValue: q("tune-note-length-value"),
      monitorToggle: q("monitor-toggle"),
      inputMonitor: q("input-monitor"),
      resultMessage: q("result-message"),
      resultAccuracy: q("result-accuracy"),
      resultCorrect: q("result-correct"),
      resultReaction: q("result-reaction"),
      resultWeakNotes: q("result-weak-notes"),
      retryTraining: q("retry-training"),
      resultDashboard: q("result-dashboard")
    });
    els.assignmentSubmit = els.assignmentForm.querySelector('button[type="submit"]');
  }

  function bindEvents() {
    els.loginTeacher.addEventListener("click", () => runAction(() => login("teacher"), "ログインできませんでした"));
    els.loginStudent.addEventListener("click", () => runAction(() => login("student"), "ログインできませんでした"));
    els.logout.addEventListener("click", () => runAction(logout, "ログアウトできませんでした"));
    els.studentForm.addEventListener("submit", (event) => runAction(() => addStudent(event), "生徒を追加できませんでした"));
    els.assignmentForm.addEventListener("submit", (event) => runAction(() => saveAssignment(event), "課題を保存できませんでした"));
    els.progressStudent.addEventListener("change", () => runAction(loadTeacherProgress, "進捗を読み込めませんでした"));
    els.startTraining.addEventListener("click", () => startTraining(null));
    els.finishTraining.addEventListener("click", () => runAction(finishTraining, "練習を終了できませんでした"));
    els.enableMic.addEventListener("click", enableMic);
    els.tuneOctave.addEventListener("change", applyTuning);
    els.tuneSensitivity.addEventListener("input", applyTuning);
    els.tuneNoteLength.addEventListener("input", applyTuning);
    els.retryTraining.addEventListener("click", () => startTraining(state.lastTrainingConfig));
    els.resultDashboard.addEventListener("click", () => runAction(loadDashboard, "ダッシュボードを読み込めませんでした"));
    els.monitorToggle.addEventListener("click", () => {
      const collapsed = els.inputMonitor.classList.toggle("collapsed");
      els.monitorToggle.setAttribute("aria-expanded", String(!collapsed));
      els.monitorToggle.querySelector(".toggle-icon").textContent = collapsed ? "▼" : "▲";
    });
    window.addEventListener("keydown", (event) => {
      if (!state.training || event.repeat || isTypingTarget(event.target)) return;
      const keyDef = PIANO_KEYS.find((item) => item.code === event.code);
      if (!keyDef) return;
      event.preventDefault();
      playPianoKey(keyDef);
    });
  }

  async function bootstrap() {
    cacheElements();
    bindEvents();
    renderKeyboard();
    syncTuningControls();
    const restored = await restoreAccount();
    if (restored) {
      await loadDashboard();
    }
  }

  window.addEventListener("DOMContentLoaded", () => {
    runAction(bootstrap, "画面を初期化できませんでした");
  });
})();
