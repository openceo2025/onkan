document.addEventListener("DOMContentLoaded", function() {
  // キャンバスの取得
  const canvas = document.getElementById("eq");
  const ctx = canvas.getContext("2d");

  // AudioContext の作成（ブラウザごとに名前が異なる場合への対応）
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  const audioCtx = new AudioContext();

  window.sharedAudioContext = audioCtx;

  // 音名 → 表示名（training.js は #note-display の表示名と照合する）
  const NOTE_DISPLAY = {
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

  let engine = null;
  let trainingStarted = false;

  function startTrainingOnce() {
    if (trainingStarted) return;
    trainingStarted = true;
    document.dispatchEvent(new Event("trainingStart"));
  }

  // マイク使用の許可をユーザーに要求
  // 楽音検出のため、ブラウザ側のノイズ抑制・エコーキャンセルはオフにする
  navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: { ideal: 1 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false
    },
    video: false
  })
    .then(function(stream) {
      const source = audioCtx.createMediaStreamSource(stream);
      // ノイズ耐性のあるピッチ検出エンジン（pitch-engine.js）
      engine = window.OnkanPitchEngine.create({
        audioContext: audioCtx,
        source: source,
        onEvent: function (ev) {
          if (ev.type === "noteon" || ev.type === "retrigger") {
            console.log("note on:", ev.note, ev.frequency.toFixed(1) + "Hz",
              "confidence=" + (ev.confidence || ev.clarity).toFixed(2));
          }
        }
      });
      window.sharedAnalyser = engine.vizAnalyser;
      // 描画開始
      draw();
      if (audioCtx.state !== "running") {
        audioCtx.resume().then(() => {
          console.log("audio ctx resumed");
        });
      }
    })
    .catch(function(err) {
      console.error("マイクへのアクセスが拒否されました:", err);
      draw();
      startTrainingOnce();
    });

  // 描画関数（アニメーションループ）
  function draw() {
    requestAnimationFrame(draw);

    // キャンバスのクリア（黒の背景でわずかに透過させ、トレイル効果を出す）
    ctx.fillStyle = "rgba(0, 0, 0, 0.2)";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (!engine) return;

    // エンジンで 1 フレーム解析（ノイズフロア学習・状態機械・可視化データ取得）
    const frame = engine.process(performance.now());
    if (!frame.calibrating) startTrainingOnce();

    // イコライザー描画（音を保持中は緑、それ以外は白）
    ctx.lineWidth = 2;
    ctx.strokeStyle = frame.note ? "#7fe3b0" : "#fff";
    ctx.beginPath();

    const fMin = 230;
    const fMax = 690;
    const vizData = engine.vizData;
    const binFreq = (audioCtx.sampleRate / 2) / vizData.length;
    const startIndex = Math.floor(fMin / binFreq);
    const endIndex = Math.min(vizData.length - 1, Math.ceil(fMax / binFreq));
    for (let i = startIndex; i <= endIndex; i++){
      let freq = i * binFreq;
      let x = canvas.width * (freq - fMin) / (fMax - fMin);
      let v = vizData[i] / 255;
      let y = canvas.height - (v * canvas.height);
      if(i === startIndex){
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    // 検出結果の表示: 音を保持している間だけ表示名を出す
    // （training.js はこのテキストを 100ms 間隔でポーリングして正解判定する）
    const display = frame.calibrating ? "調整中…" : (frame.note ? (NOTE_DISPLAY[frame.note] || "") : "");
    document.getElementById("note-display").textContent = display;
  }
});
