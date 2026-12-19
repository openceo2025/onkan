"use strict";

/**
 * T-609: lab で録った WAV + JSONL を、同じ検出コアへ流し直して採点する。
 *
 * 設計の要点は五つある。
 *
 * 1. 判定器も採点語彙も新設しない。`OnkanPitchEngine.createProcessor` と
 *    `pitch-lab/core.js` の classifyDetection をそのまま使う。ここに二つ目の
 *    判定器を作ると、lab の数字と本レポートの数字が別物になる。
 * 2. 突き合わせの原点は録音の start_sample_index である。これはイベントの
 *    timestamp_ms と同じストリーム原点なので、WAV の中の位置と take を標本単位で
 *    対応付けられる。原点が無い古い録音だけ、順序合わせ (DP) へ落とす。
 * 3. 人間の押しミスを検出器の誤りに数えない。ただし自動で無罪にもしない。
 *    疑わしい take は review キューへ出し、人間が一度下した裁定を台帳へ残して、
 *    次回以降の実行へ自動で効かせる。裁定前は誤りとして数える（甘い方へ倒さない）。
 * 4. 同じ PCM を baseline と candidate へ流す paired 比較だけを改善の証拠にする。
 *    弾き直しでは演奏そのものが変わるので、変更の効果を分離できない。
 * 5. 録音は増え続ける前提で、ディレクトリを走査するだけで増分が入るようにする。
 *    session_id が同一性の鍵で、台帳も session_id:take_id で引く。
 *
 * 録音そのものは再配布しないのでリポジトリへは入れない。よって本スクリプトは
 * ローカル評価であり CI のゲートではない。CI が守るのはここのロジックを検証する
 * `tests/replay.test.js` の方である。
 */

const fs = require("node:fs");
const path = require("node:path");

const { OnkanPitchEngine } = require("../pitch-engine.js");
const ENGINE_TEST = OnkanPitchEngine.__test;
const core = require("../pitch-lab/core.js");
const {
  decodeWav,
  toLabPitchEvent,
  computeEngineId,
  jstTimestamp,
  isWorktreeDirty
} = require("./run_pitch_corpus.js");

const REPO_ROOT = path.join(__dirname, "..");
const DEFAULT_INPUT_DIR = path.join(REPO_ROOT, "data", "lab-recordings");
const LEDGER_FILE = "adjudications.json";
const REPORT_DIR = path.join(REPO_ROOT, "reports", "lab-replay");

// live の attack 時刻と replay の attack 時刻の許容差。
// 同じ PCM を同じ processor へ流すので理屈の上では一致するが、
// ライブ側は録音開始前後のブロック境界でずれうるので 1 フレーム分の余裕を取る。
const MATCH_TOLERANCE_MS = 150;

// 区間の境目に持たせる余裕。
// take の区間の始まりは、その take 自身の最初の attack である。ところが live は
// worklet の 128 標本ブロック、replay は 4096 標本チャンクで進むので、同じ打鍵でも
// 時刻が数 ms ずれる。実測では 3ms 早くなった打鍵が前の take の区間へ落ち、
// その take が無検出、前の take が二打鍵と読まれた。境界の直前は自分のものとして扱う。
// 16 分音符の連打 (125ms 間隔) でも隣を奪わない大きさにする。
const BOUNDARY_GUARD_MS = 40;

// 修復で拾い戻せる距離。これより前の打鍵は、次の take のものではなく
// その take 自身の弾き直しとして扱う。
const REPAIR_REACH_MS = 300;

// 「期待音は実際には鳴らなかった」と言い切る差。
//
// 打鍵の前後で基音がどれだけ立ち上がったかを、期待音と検出音の両方で測る。
// 期待音自身が立ち上がっておらず、かつ検出音の方がこれ以上よく立ち上がって
// いたら、鳴ったのは検出音の方である。人間の弾き間違いと検出器の誤りを、
// 多数決も裁定台帳も使わずに 1 打鍵ごとに分けられる。
//
// 「期待音自身が立ち上がっていない」を必ず併せて要求すること。差だけで外すと、
// 検出器が選んだ周波数を基準に検出器を無罪にする循環になる（2026-09-23 に実測。
// 3 台同時収録の同じ演奏で除外が p20lite 19 / R5G 172 / chromebook 196 と割れ、
// 除外された take の 30% は期待音が 15dB 以上立ち上がっていた）。
const EXPECTED_SOUNDED_MARGIN_DB = 15;
const RISE_PRE_MS = 85;
const RISE_POST_MS = 100;

// 出題列と演奏の位相ずれを探す範囲（問）、多数決に使う近傍の広さ（件）、
// 位相ずれと認める最短の連（件）、ずらした方が当たる件数の下限。
// 連が短いと本物の単発誤りと区別できないので、そこは帳簿を疑わない。
const PHASE_SEARCH = 3;
const PHASE_WINDOW = 4;
const PHASE_MIN_RUN = 4;
const PHASE_MIN_GAIN = 3;

// 押しミス候補と見なす音程差の上限（半音）。隣接鍵の取り違えを想定する。
// オクターブ差は検出器側の典型的な失敗なので、距離にかかわらず候補にしない。
const MISHIT_MAX_SEMITONES = 2;

// review 用に切り出す WAV の前後長。attack の立ち上がりと減衰が聴ける長さ。
const REVIEW_PRE_MS = 300;
const REVIEW_POST_MS = 1500;

const VERDICTS = ["human_mishit", "detector_error", "unclear"];

// ---------------------------------------------------------------------------
// 入力の収集
// ---------------------------------------------------------------------------

function listFilesRecursive(dir) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      // 先頭が _ のフォルダは読まない。採点してはいけないと人間が判断した録音の置き場である。
      // 判定側で自動的に外す作りにはしない。それをやると、本物のオクターブ誤りまで
      // 「収録のせい」として勝手に無罪にしてしまう。外すのは人間の操作に限る。
      if (entry.isDirectory()) {
        if (!entry.name.startsWith("_")) stack.push(full);
      } else {
        found.push(full);
      }
    }
  }
  return found.sort();
}

/**
 * WAV と JSONL を session_id で組にする。
 * ファイル名の規約 (onkan-lab-<session>-<rate>hz.wav / pitch-lab-<session>.jsonl) に
 * 依存せず、JSONL の中身の session_id を正本にする。名前は端末側の保存で
 * 連番が付くことがあるので、名前だけを信用しない。
 */
function pairRecordings(files) {
  const sessions = new Map();
  const problems = [];

  for (const file of files) {
    if (!file.toLowerCase().endsWith(".jsonl")) continue;
    let parsed;
    try {
      parsed = core.fromJsonl(fs.readFileSync(file, "utf8"));
    } catch (err) {
      problems.push({ file, reason: `jsonl parse failed: ${err.message}` });
      continue;
    }
    if (!parsed.session || !parsed.session.session_id) {
      problems.push({ file, reason: "jsonl has no session record" });
      continue;
    }
    const id = parsed.session.session_id;
    if (sessions.has(id)) {
      problems.push({ file, reason: `duplicate session_id ${id}` });
      continue;
    }
    sessions.set(id, { session_id: id, jsonl_file: file, parsed, wav_file: null });
  }

  const wavs = files.filter((file) => file.toLowerCase().endsWith(".wav"));
  for (const entry of sessions.values()) {
    const declared = entry.parsed.session.recording && entry.parsed.session.recording.file_name;
    const byName = declared ? wavs.find((file) => path.basename(file) === declared) : null;
    // 宣言が無い、または端末側で名前が変わった場合は session_id を含む WAV を探す。
    const byId = wavs.find((file) => path.basename(file).includes(entry.session_id));
    // 最後の手段として同じフォルダに 1 本だけある WAV を使う。
    const sameDir = wavs.filter((file) => path.dirname(file) === path.dirname(entry.jsonl_file));
    entry.wav_file = byName || byId || (sameDir.length === 1 ? sameDir[0] : null);
    if (!entry.wav_file) {
      problems.push({ file: entry.jsonl_file, reason: `no wav found for session ${entry.session_id}` });
    }
  }

  return {
    recordings: [...sessions.values()].filter((entry) => entry.wav_file),
    problems
  };
}

// ---------------------------------------------------------------------------
// リプレイ
// ---------------------------------------------------------------------------

/**
 * PCM 全体を 1 本の processor へ流し、attack と terminal pitch を時刻付きで取り出す。
 * 期待音は渡さない。渡した瞬間にこの評価は意味を失う。
 */
function replayStream(samples, sampleRate, options) {
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    ...(options || {}),
    sampleRate: sampleRate,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { events.push(event); }
  });

  const chunk = 4096;
  for (let offset = 0; offset < samples.length; offset += chunk) {
    processor.pushSamples(samples.subarray(offset, Math.min(offset + chunk, samples.length)), offset);
  }
  processor.flush();

  const attacks = events.filter((event) => event.type === "attack");
  const pitches = events.filter((event) => event.type === "pitch");

  // attack ごとに terminal pitch を 1 件だけ結ぶ。T-605 の規約と同じ対応付け。
  const detections = attacks.map((attack) => {
    const pitch = pitches.find((item) => item.attack_id === attack.attack_id) || null;
    return {
      attack_id: attack.attack_id === undefined ? null : attack.attack_id,
      attack_time_ms: attack.timestamp_ms,
      pitch_time_ms: pitch ? pitch.timestamp_ms : null,
      pitch: pitch,
      lab_event: toLabPitchEvent(pitch),
      clipping: !!attack.clipping
    };
  });

  // attack を持たない pitch が出た場合も落とさない。取りこぼすと分母がずれる。
  for (const pitch of pitches) {
    const known = detections.some((item) => item.pitch === pitch);
    if (!known) {
      detections.push({
        attack_id: pitch.attack_id === undefined ? null : pitch.attack_id,
        attack_time_ms: typeof pitch.attack_timestamp_ms === "number" ? pitch.attack_timestamp_ms : pitch.timestamp_ms,
        pitch_time_ms: pitch.timestamp_ms,
        pitch: pitch,
        lab_event: toLabPitchEvent(pitch),
        clipping: false,
        orphan_pitch: true
      });
    }
  }

  detections.sort((a, b) => a.attack_time_ms - b.attack_time_ms);
  return { detections, attack_count: attacks.length, pitch_count: pitches.length };
}

// ---------------------------------------------------------------------------
// take と検出の突き合わせ
// ---------------------------------------------------------------------------

/**
 * take が占める時間区間を決める。
 *
 * 1 take は 1 打鍵とはかぎらない。検出されなければ同じ音を弾き直すので、
 * 実測では 1 take に最大 5 打鍵、最初の attack から採点された pitch まで 12 秒が入る。
 * よって「take の最初の attack に一番近い検出」で対応付けてはならない。
 * take[i] は「自分の最初の attack から次の take の最初の attack の直前まで」を占める。
 *
 * attack が立たなかった take は時刻を持たないので、前後の既知の時刻から等間隔に置く。
 */
function takeWindows(takes, options) {
  const opts = options || {};
  const tailMs = opts.tailMs === undefined ? 10000 : opts.tailMs;
  const starts = takes.map((take) => (typeof take.attack_time_ms === "number" ? take.attack_time_ms : null));

  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] !== null) continue;
    let before = i - 1;
    while (before >= 0 && starts[before] === null) before -= 1;
    let after = i + 1;
    while (after < starts.length && starts[after] === null) after += 1;
    if (before < 0 && after >= starts.length) starts[i] = 0;
    else if (before < 0) starts[i] = starts[after] - 1;
    else if (after >= starts.length) starts[i] = starts[before] + 1;
    else starts[i] = starts[before] + ((starts[after] - starts[before]) * (i - before)) / (after - before);
  }

  // 境界をまとめて前へずらす。全部を同じ量だけ動かすので、区間は連続したまま重ならない。
  const guard = opts.guardMs === undefined ? BOUNDARY_GUARD_MS : opts.guardMs;
  const bounds = starts.map((start) => start - guard);

  return bounds.map((start, index) => ({
    start: start,
    // 最後の take だけは終わりが記録に無いので、実測の間隔ぶんだけ延ばして打ち切る。
    end: index + 1 < bounds.length ? bounds[index + 1] : start + guard + tailMs
  }));
}

/**
 * live が take の結果に採用した検出と同じものを選ぶ。
 *
 * live は take 内で最初の answerable なイベントを結果にし、無ければ reject 理由を結果にする。
 * ここで単に「最初の検出」を採ると、弾き直しの前にあった物音や失敗打鍵を採点してしまう。
 */
function pickRepresentative(list) {
  if (!list.length) return null;
  const answerable = list.find((item) => item.lab_event
    && item.lab_event.raw_note
    && !item.lab_event.reject_reason
    && item.lab_event.raw_in_target_range !== false);
  if (answerable) return answerable;
  const withNote = list.find((item) => item.lab_event && item.lab_event.raw_note);
  return withNote || list[0];
}

/**
 * 録音原点がある場合の突き合わせ。
 * take の attack_time_ms はストリーム原点、replay の時刻は WAV 先頭原点なので、
 * start_sample_index ぶんを足して同じ物差しへ乗せてから区間で割り当てる。
 */
function alignByWindow(takes, detections, options) {
  const opts = options || {};
  const offsetMs = opts.offsetMs || 0;
  const windows = takeWindows(takes, opts);
  const shifted = detections.map((detection) => ({
    ...detection,
    stream_attack_ms: detection.attack_time_ms + offsetMs
  }));

  const assigned = new Set();
  const claimed = [];
  const pairs = takes.map((take, index) => {
    const window = windows[index];
    const inside = [];
    for (let i = 0; i < shifted.length; i += 1) {
      if (shifted[i].stream_attack_ms >= window.start && shifted[i].stream_attack_ms < window.end) {
        inside.push(shifted[i]);
        assigned.add(i);
      }
    }
    claimed[index] = inside;
    const detection = pickRepresentative(inside);
    return {
      take,
      detection,
      match: detection ? "window" : "no_detection_in_window",
      strikes: inside.length,
      window_start_ms: Math.round(window.start),
      window_end_ms: Math.round(window.end),
      // 採点対象より前にあった検出。物音か、拾われなかった打鍵。
      skipped_before: detection ? inside.indexOf(detection) : inside.length
    };
  });

  // 一打鍵も入らなかった take を修復する。
  //
  // live が take を開くのは前の take を確定したあとなので、打鍵が区間の始まりより
  // 前に記録されることがある（実測で最大 40ms）。境界の固定の余裕だけでは取りこぼす。
  // 直前の take が複数の打鍵を持ち、その最後の一打が「自分の始まり」より
  // 「取りこぼした take の始まり」に近いなら、それはこちらのものである。
  for (let i = 1; i < pairs.length; i += 1) {
    if (claimed[i].length || !claimed[i - 1] || claimed[i - 1].length < 2) continue;
    const donor = claimed[i - 1][claimed[i - 1].length - 1];
    const ownStart = windows[i - 1].start;
    const nextStart = windows[i].start;
    const distanceToNext = nextStart - donor.stream_attack_ms;
    if (distanceToNext < 0 || distanceToNext > REPAIR_REACH_MS) continue;
    if (Math.abs(donor.stream_attack_ms - ownStart) <= distanceToNext) continue;
    claimed[i - 1] = claimed[i - 1].slice(0, -1);
    claimed[i] = [donor];
    pairs[i - 1].detection = pickRepresentative(claimed[i - 1]);
    pairs[i - 1].strikes = claimed[i - 1].length;
    pairs[i].detection = donor;
    pairs[i].strikes = 1;
    pairs[i].match = "window_repaired";
    pairs[i].skipped_before = 0;
  }

  // どの take の区間にも入らなかった検出。収録開始前や最終 take のあとに出たもの。
  const extras = shifted.filter((_, index) => !assigned.has(index));
  return { pairs, extras, method: "window" };
}

/**
 * 録音原点が無い場合の突き合わせ。
 * 挿入 (押しミスの弾き直し) と欠落 (無出力) を許す編集距離で、順序だけを頼りに対応付ける。
 * 時刻が使えない以上ここが上限で、原点のある録音より弱い証拠になる。
 */
function alignByOrder(takes, detections) {
  const n = takes.length;
  const m = detections.length;
  const GAP = 1;
  const cost = [];
  for (let i = 0; i <= n; i += 1) {
    cost.push(new Array(m + 1).fill(0));
    cost[i][0] = i * GAP;
  }
  for (let j = 0; j <= m; j += 1) cost[0][j] = j * GAP;

  for (let i = 1; i <= n; i += 1) {
    for (let j = 1; j <= m; j += 1) {
      // 音名が一致する対応を優先する。押しミスは一致しないので挿入側へ逃げやすくなる。
      const detected = detections[j - 1].lab_event ? detections[j - 1].lab_event.raw_note : null;
      const same = detected && detected === takes[i - 1].expected_note;
      const substitution = cost[i - 1][j - 1] + (same ? 0 : 0.75);
      cost[i][j] = Math.min(substitution, cost[i - 1][j] + GAP, cost[i][j - 1] + GAP);
    }
  }

  const pairs = [];
  const extras = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const detected = detections[j - 1].lab_event ? detections[j - 1].lab_event.raw_note : null;
      const same = detected && detected === takes[i - 1].expected_note;
      if (cost[i][j] === cost[i - 1][j - 1] + (same ? 0 : 0.75)) {
        pairs.push({ take: takes[i - 1], detection: detections[j - 1], match: "order" });
        i -= 1;
        j -= 1;
        continue;
      }
    }
    if (i > 0 && cost[i][j] === cost[i - 1][j] + GAP) {
      pairs.push({ take: takes[i - 1], detection: null, match: "unmatched" });
      i -= 1;
      continue;
    }
    extras.push(detections[j - 1]);
    j -= 1;
  }

  pairs.reverse();
  extras.reverse();
  return { pairs, extras, method: "order" };
}

// ---------------------------------------------------------------------------
// 採点
// ---------------------------------------------------------------------------

/** その周波数の生の dB。profile の peak で正規化しない（前後を比べるため）。 */
function levelDbAt(profile, frequency) {
  if (!profile || !profile.available || !(frequency > 0)) return null;
  const center = Math.round(frequency / profile.binHz);
  let best = -160;
  for (let offset = -2; offset <= 2; offset += 1) {
    const index = center + offset;
    if (index > 0 && index < profile.dataDb.length && profile.dataDb[index] > best) {
      best = profile.dataDb[index];
    }
  }
  return best > -159 ? best : null;
}

function noteHz(note) {
  const midi = core.noteToMidi(note);
  return midi === null ? null : 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * 期待音が実際に鳴ったかどうかを、打鍵前後の基音の立ち上がりから測る。
 * 弾かれた音はその基音が打鍵で必ず立ち上がる。弾かれていない音は立ち上がらない。
 */
function expectedSoundedEvidence(context, attackTimeMs, expectedNote, detectedNote) {
  if (!context || attackTimeMs === null || !detectedNote) return null;
  const { filtered, sampleRate, analyzer, frameSize } = context;
  const at = Math.round((attackTimeMs / 1000) * sampleRate);
  const preEnd = at - Math.round((RISE_PRE_MS / 1000) * sampleRate) + frameSize;
  const postEnd = at + Math.round((RISE_POST_MS / 1000) * sampleRate) + frameSize;
  if (preEnd - frameSize < 0 || postEnd > filtered.length) return null;
  const pre = ENGINE_TEST.makeSpectrumProfile(
    analyzer.compute(filtered.subarray(preEnd - frameSize, preEnd)), analyzer.binHz, "db"
  );
  const post = ENGINE_TEST.makeSpectrumProfile(
    analyzer.compute(filtered.subarray(postEnd - frameSize, postEnd)), analyzer.binHz, "db"
  );
  if (!pre.available || !post.available) return null;
  const expectedHz = noteHz(expectedNote);
  const detectedHz = noteHz(detectedNote);
  const preExpected = levelDbAt(pre, expectedHz);
  const postExpected = levelDbAt(post, expectedHz);
  const preDetected = levelDbAt(pre, detectedHz);
  const postDetected = levelDbAt(post, detectedHz);
  if (preExpected === null || postExpected === null || preDetected === null || postDetected === null) return null;
  const riseExpected = postExpected - preExpected;
  const riseDetected = postDetected - preDetected;
  return {
    rise_expected_db: Number(riseExpected.toFixed(1)),
    rise_detected_db: Number(riseDetected.toFixed(1)),
    // 正なら「鳴ったのは検出音の方」。
    advantage_db: Number((riseDetected - riseExpected).toFixed(1))
  };
}

/**
 * 立ち上がりの測定から「期待音は鳴らなかった」と言い切ってよいか。
 *
 * 二つとも要る。期待音自身が立ち上がっていないことと、検出音の方がはるかに
 * よく立ち上がっていることである。差だけで外すと、検出器が選んだ周波数を
 * 基準に検出器を無罪にする循環になる。
 */
function expectedNotSounded(rise, replayResult) {
  if (!rise || replayResult === "exact") return false;
  if (typeof rise.rise_expected_db !== "number" || typeof rise.advantage_db !== "number") return false;
  return rise.rise_expected_db < EXPECTED_SOUNDED_MARGIN_DB
    && rise.advantage_db >= EXPECTED_SOUNDED_MARGIN_DB;
}

/**
 * 検出が 1 件も無かった take で、期待音がその区間に鳴ったかどうかを測る。
 *
 * 無検出には二種類ある。鳴ったのに取りこぼしたもの（検出器の失敗）と、
 * そもそも鳴っていないもの（出題とのずれ、弾いていない）である。
 * 区別しないと、演奏していない区間まで取りこぼしとして数えてしまう。
 */
function expectedSoundedInWindow(context, startMs, endMs, expectedNote) {
  if (!context || startMs === null || endMs === null) return null;
  const { filtered, sampleRate, analyzer, frameSize } = context;
  const expectedHz = noteHz(expectedNote);
  if (!expectedHz) return null;
  const from = Math.round((startMs / 1000) * sampleRate);
  const to = Math.round((Math.min(endMs, startMs + 4000) / 1000) * sampleRate);
  if (from - frameSize < 0 || to > filtered.length || to <= from) return null;
  const baseline = ENGINE_TEST.makeSpectrumProfile(
    analyzer.compute(filtered.subarray(from - frameSize, from)), analyzer.binHz, "db"
  );
  if (!baseline.available) return null;
  const before = levelDbAt(baseline, expectedHz);
  if (before === null) return null;
  let peak = -160;
  for (let end = from + frameSize; end <= to; end += Math.round(sampleRate * 0.05)) {
    const profile = ENGINE_TEST.makeSpectrumProfile(
      analyzer.compute(filtered.subarray(end - frameSize, end)), analyzer.binHz, "db"
    );
    if (!profile.available) continue;
    const level = levelDbAt(profile, expectedHz);
    if (level !== null && level > peak) peak = level;
  }
  if (peak <= -159) return null;
  return { rise_expected_db: Number((peak - before).toFixed(1)), advantage_db: null };
}

function semitoneDistance(expectedNote, detectedNote) {
  const expected = core.noteToMidi(expectedNote);
  const detected = core.noteToMidi(detectedNote);
  if (expected === null || detected === null) return null;
  return detected - expected;
}

/**
 * 押しミス候補かどうか。
 * 自動で無罪にはしない。人間に判断を求める対象として印を付けるだけである。
 * オクターブ差は検出器側の典型的な失敗なので、距離にかかわらず候補にしない。
 */
function looksLikeMishit(result, expectedNote, detectedNote, labEvent) {
  if (result !== "other_error") return false;
  if (!detectedNote) return false;
  if (labEvent && (labEvent.ambiguous || labEvent.reject_reason)) return false;
  const diff = semitoneDistance(expectedNote, detectedNote);
  if (diff === null || diff === 0) return false;
  if (Math.abs(diff) % 12 === 0) return false;
  return Math.abs(diff) <= MISHIT_MAX_SEMITONES;
}

function scorePair(pair) {
  const take = pair.take;
  const detection = pair.detection;
  const labEvent = detection ? detection.lab_event : null;
  const replayResult = core.classifyDetection(take.expected_note, labEvent);
  const detectedNote = labEvent ? labEvent.raw_note : null;

  return {
    session_id: take.session_id,
    take_id: take.take_id,
    trial_id: take.trial_id,
    trial_index: take.trial_index,
    is_primary: take.is_primary === true,
    expected_note: take.expected_note,
    live_result: take.result,
    live_detected_note: take.raw_detected_note || null,
    live_invalid_reason: take.invalid_reason || null,
    replay_result: replayResult,
    replay_detected_note: detectedNote,
    replay_latency_ms: detection && detection.pitch && typeof detection.pitch.latencyMs === "number"
      ? Math.round(detection.pitch.latencyMs * 10) / 10
      : null,
    match: pair.match,
    window_start_ms: pair.window_start_ms === undefined ? null : pair.window_start_ms,
    window_end_ms: pair.window_end_ms === undefined ? null : pair.window_end_ms,
    // take 内の打鍵数。1 を超えるのは、検出されず弾き直した回数ぶんである。
    strikes: pair.strikes === undefined ? null : pair.strikes,
    skipped_before: pair.skipped_before === undefined ? null : pair.skipped_before,
    // live と replay がずれたら、リプレイ条件が live を再現できていない疑いがある。
    live_replay_agrees: take.result === replayResult,
    semitone_error: semitoneDistance(take.expected_note, detectedNote),
    suspected_mishit: looksLikeMishit(replayResult, take.expected_note, detectedNote, labEvent),
    attack_time_ms: detection ? detection.attack_time_ms : null
  };
}

// ---------------------------------------------------------------------------
// 裁定台帳
// ---------------------------------------------------------------------------

function ledgerKey(sessionId, takeId) {
  return `${sessionId}:${takeId}`;
}

function loadLedger(file) {
  if (!fs.existsSync(file)) return { version: 1, entries: {} };
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || !parsed.entries) {
    throw new Error(`adjudication ledger is malformed: ${file}`);
  }
  for (const [key, entry] of Object.entries(parsed.entries)) {
    if (!entry || VERDICTS.indexOf(entry.verdict) === -1) {
      throw new Error(`adjudication ledger has an unknown verdict at ${key}: ${entry && entry.verdict}`);
    }
  }
  return parsed;
}

function saveLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

/**
 * 裁定を採点へ効かせる。
 * 裁定が無い候補は誤りのまま数える。未裁定を無罪扱いにすると、
 * レビューを溜めるほど数字が良く見えるという逆向きの誘因が生まれる。
 */
function applyAdjudications(scored, ledger) {
  return scored.map((row) => {
    const entry = ledger.entries[ledgerKey(row.session_id, row.take_id)];
    const verdict = entry ? entry.verdict : null;
    return {
      ...row,
      verdict: verdict,
      // 分母から外すのは三つ。operator が無効にした take、人間の押しミスと
      // 裁定された take、そして「期待音が鳴っていない」と実測で分かった take である。
      // 三つ目だけは裁定を待たない。音が鳴ったかどうかは意見ではなく測定だからである。
      excluded_from_kpi: Boolean(row.live_invalid_reason !== null
        || verdict === "human_mishit"
        || (row.sequence_unscorable && verdict !== "detector_error")
        || (row.sequence_phase_shift && verdict !== "detector_error")
        || (row.expected_not_sounded && verdict !== "detector_error")),
      exclusion_reason: row.live_invalid_reason !== null
        ? `operator:${row.live_invalid_reason}`
        : (verdict === "human_mishit" ? "adjudicated:human_mishit"
          : (row.sequence_unscorable && verdict !== "detector_error"
            ? "measured:sequence_unscorable"
            : (row.sequence_phase_shift && verdict !== "detector_error"
            ? `measured:sequence_out_of_phase(${row.sequence_phase_shift > 0 ? "+" : ""}${row.sequence_phase_shift})`
            : (row.expected_not_sounded && verdict !== "detector_error" ? "measured:expected_not_sounded" : null)))),
      needs_review: Boolean(row.suspected_mishit && !verdict && !row.expected_not_sounded)
    };
  });
}

// ---------------------------------------------------------------------------
// 集計
// ---------------------------------------------------------------------------

const GROUP_AXES = [
  ["device", (session) => session.context.device_label || "unknown"],
  ["instrument", (session) => session.context.instrument || "unknown"],
  ["timbre", (session) => session.context.timbre || "unknown"],
  ["dynamics", (session) => session.context.dynamics || "unknown"],
  ["distance_m", (session) => (session.context.distance_m === null ? "unknown" : String(session.context.distance_m))],
  ["environment", (session) => session.context.environment || "unknown"],
  ["device_timbre", (session) => `${session.context.device_label || "unknown"} / ${session.context.timbre || "unknown"}`]
];

function emptyTally() {
  return {
    scored: 0,
    exact: 0,
    octave_error: 0,
    other_error: 0,
    no_output: 0,
    ambiguous: 0,
    clipped: 0,
    out_of_range: 0,
    excluded: 0,
    not_sounded: 0,
    needs_review: 0
  };
}

function tallyRow(tally, row) {
  if (row.excluded_from_kpi) {
    tally.excluded += 1;
    if (row.expected_not_sounded) tally.not_sounded += 1;
    return;
  }
  // 正式 KPI は primary take だけで測る。診断 retry は分母へ入れない。
  if (!row.is_primary) return;
  tally.scored += 1;
  if (Object.prototype.hasOwnProperty.call(tally, row.replay_result)) tally[row.replay_result] += 1;
  if (row.needs_review) tally.needs_review += 1;
}

function withRates(tally) {
  const rate = (value) => (tally.scored ? Number(((value / tally.scored) * 100).toFixed(2)) : null);
  return {
    ...tally,
    exact_recall_pct: rate(tally.exact),
    octave_error_pct: rate(tally.octave_error),
    no_output_pct: rate(tally.no_output)
  };
}

function summarize(rows) {
  const tally = emptyTally();
  for (const row of rows) tallyRow(tally, row);
  return withRates(tally);
}

function summarizeGroups(rows) {
  const groups = {};
  for (const [axis] of GROUP_AXES) groups[axis] = {};
  groups.expected_note = {};

  for (const row of rows) {
    for (const [axis] of GROUP_AXES) {
      const key = row.group[axis];
      if (!groups[axis][key]) groups[axis][key] = emptyTally();
      tallyRow(groups[axis][key], row);
    }
    if (!groups.expected_note[row.expected_note]) groups.expected_note[row.expected_note] = emptyTally();
    tallyRow(groups.expected_note[row.expected_note], row);
  }

  for (const axis of Object.keys(groups)) {
    for (const key of Object.keys(groups[axis])) {
      groups[axis][key] = withRates(groups[axis][key]);
    }
  }
  return groups;
}

/**
 * 合格基準 (PITCH_EVAL_PLAN 7) から見て一番悪い群を出す。
 * 全体の平均は、悪い群を良い群で薄めて見せるので単独では使えない。
 */
function worstGroups(groups, minimumScored) {
  const worst = [];
  for (const axis of Object.keys(groups)) {
    for (const [key, tally] of Object.entries(groups[axis])) {
      if (tally.scored < minimumScored) continue;
      worst.push({ axis, key, ...tally });
    }
  }
  worst.sort((a, b) => (a.exact_recall_pct || 0) - (b.exact_recall_pct || 0));
  return worst;
}

// ---------------------------------------------------------------------------
// paired 比較
// ---------------------------------------------------------------------------

function compareRuns(baselineRows, candidateRows) {
  const byKey = new Map();
  for (const row of baselineRows) byKey.set(ledgerKey(row.session_id, row.take_id), row);

  const improved = [];
  const regressed = [];
  let unchanged = 0;

  for (const row of candidateRows) {
    const before = byKey.get(ledgerKey(row.session_id, row.take_id));
    if (!before) continue;
    if (row.excluded_from_kpi || before.excluded_from_kpi || !row.is_primary) continue;
    if (before.replay_result === row.replay_result) {
      unchanged += 1;
      continue;
    }
    const entry = {
      session_id: row.session_id,
      take_id: row.take_id,
      expected_note: row.expected_note,
      group: row.group,
      before: before.replay_result,
      after: row.replay_result,
      before_note: before.replay_detected_note,
      after_note: row.replay_detected_note
    };
    if (before.replay_result !== "exact" && row.replay_result === "exact") improved.push(entry);
    else if (before.replay_result === "exact" && row.replay_result !== "exact") regressed.push(entry);
    else if (before.replay_result !== "octave_error" && row.replay_result === "octave_error") regressed.push(entry);
    else improved.push(entry);
  }

  return { improved, regressed, unchanged };
}

// ---------------------------------------------------------------------------
// review 用の切り出し
// ---------------------------------------------------------------------------

function writeReviewClip(dir, row, samples, sampleRate, offsetMs) {
  if (row.attack_time_ms === null) return null;
  const startMs = row.attack_time_ms - offsetMs - REVIEW_PRE_MS;
  const start = Math.max(0, Math.round((startMs / 1000) * sampleRate));
  const end = Math.min(samples.length, Math.round(((startMs + REVIEW_PRE_MS + REVIEW_POST_MS) / 1000) * sampleRate));
  if (end <= start) return null;
  fs.mkdirSync(dir, { recursive: true });
  const name = `${row.session_id}-${row.take_id}-${row.expected_note}-heard-${row.replay_detected_note || "none"}.wav`;
  const wav = core.encodeWav(samples.subarray(start, end), sampleRate);
  fs.writeFileSync(path.join(dir, name), Buffer.from(wav));
  return name;
}

// ---------------------------------------------------------------------------
// 1 録音の評価
// ---------------------------------------------------------------------------

function evaluateRecording(entry, options) {
  const opts = options || {};
  const session = entry.parsed.session;
  const decoded = decodeWav(fs.readFileSync(entry.wav_file));

  const declaredRate = session.recording && session.recording.sample_rate;
  if (declaredRate && declaredRate !== decoded.sampleRate) {
    throw new Error(
      `sample rate mismatch for ${entry.session_id}: jsonl says ${declaredRate}, wav says ${decoded.sampleRate}`
    );
  }

  // live が校正込みで録った音なら、既定では同じ設定で流し直す。
  // ここを既定設定で流すと、差が校正由来か変更由来か分けられなくなる。
  const sessionOptions = session.engine_options && session.engine_options.options
    ? session.engine_options.options
    : {};
  const engineOptions = opts.ignoreSessionOptions
    ? { ...(opts.engineOptions || {}) }
    : { ...sessionOptions, ...(opts.engineOptions || {}) };

  const replay = replayStream(decoded.samples, decoded.sampleRate, engineOptions);

  const anchor = session.recording && typeof session.recording.start_sample_index === "number"
    ? session.recording.start_sample_index
    : null;
  const offsetMs = anchor === null ? 0 : (anchor / decoded.sampleRate) * 1000;

  const takes = entry.parsed.takes.slice().sort((a, b) => {
    if (a.trial_index !== b.trial_index) return a.trial_index - b.trial_index;
    return a.attempt_index - b.attempt_index;
  });

  const aligned = anchor === null
    ? alignByOrder(takes, replay.detections)
    : alignByWindow(takes, replay.detections, { offsetMs });

  const group = {};
  for (const [axis, pick] of GROUP_AXES) group[axis] = pick(session);

  // 期待音が実際に鳴ったかを測るための作業用。engine と同じ filter を通しておく。
  const filterChain = ENGINE_TEST.createFilterChain(
    { ...ENGINE_TEST.defaults, ...engineOptions }, decoded.sampleRate
  );
  const filtered = new Float32Array(decoded.samples.length);
  for (let i = 0; i < decoded.samples.length; i += 1) {
    filtered[i] = filterChain.processSample(decoded.samples[i]);
  }
  const riseContext = {
    filtered,
    sampleRate: decoded.sampleRate,
    frameSize: ENGINE_TEST.defaults.pitchFftSize,
    analyzer: ENGINE_TEST.createSpectrumAnalyzer(ENGINE_TEST.defaults.pitchFftSize, decoded.sampleRate)
  };

  const scoredRows = aligned.pairs.map((pair) => {
    const scored = scorePair(pair);
    let rise = null;
    let notSounded = false;
    if (scored.replay_detected_note) {
      rise = expectedSoundedEvidence(
        riseContext, scored.attack_time_ms, scored.expected_note, scored.replay_detected_note
      );
      // 二つとも要る。
      //
      //  1. 期待音自身が立ち上がっていないこと。
      //  2. 検出音の方がはるかによく立ち上がっていること。
      //
      // 2 だけで外していた頃、除外された take の 30% は期待音が 15dB 以上
      // 立ち上がっていた。鳴っているのに「鳴っていない」として分母から
      // 消えていたわけである。しかも検出音の周波数は検出器が選んだものなので、
      // 2 だけの判定は検出器の誤りをそのまま追認する。端末の周波数特性が
      // 傾いているほど誤りが自動的に無罪になり、悪い端末ほど成績が良く見える。
      //
      // exact の行でも測る。閾値が端末に依らないことを確かめる材料が要る。
      notSounded = expectedNotSounded(rise, scored.replay_result);
    } else {
      // 検出が無い take。期待音がその区間で立ち上がったかどうかだけを見る。
      rise = expectedSoundedInWindow(
        riseContext,
        scored.window_start_ms === null ? null : scored.window_start_ms - offsetMs,
        scored.window_end_ms === null ? null : scored.window_end_ms - offsetMs,
        scored.expected_note
      );
      notSounded = !!(rise && rise.rise_expected_db < EXPECTED_SOUNDED_MARGIN_DB);
    }
    return {
      ...scored,
      rise: rise,
      // 期待音が鳴っていないなら、外したのは検出器ではなく演奏である。
      expected_not_sounded: notSounded,
      group,
      recording_id: entry.session_id
    };
  });

  // 出題列と演奏の位相がずれた区間を印付ける。採点したあとでないと決められない。
  const phase = detectSequencePhase(scoredRows);
  // 溜まったずれが探索範囲を超えている録音は、区間ごとの補正では救えない。
  //
  // lab は答えが出たときだけ次の問へ進む。よって出題列を最後まで消化していない録音は、
  // 演奏が先へ進んだぶんだけ take と問の対応が後ろへずれている。ずれの総量は
  // 「出題数 - 消化した take 数」以上になるので、これが PHASE_SEARCH を超えたら
  // どの take がどの問だったかを録音だけからは決められない。
  //
  // 演奏の側が途中でやめた録音もここに入る。1 本の録音からは区別できないので、
  // 数字を出す側を諦める。誤った正答率を出すより、採点しない方がましである。
  const plannedTrials = session.sequence && session.sequence.primary_trials;
  const primaryCount = takes.filter((take) => take.is_primary !== false).length;
  const unscorable = Boolean(plannedTrials && plannedTrials - primaryCount > PHASE_SEARCH);
  const rows = scoredRows.map((row) => ({
    ...row,
    sequence_unscorable: unscorable,
    sequence_phase_shift: phase.has(row.take_id) ? phase.get(row.take_id) : 0
  }));

  return {
    session_id: entry.session_id,
    // 位相がずれた take の数。多いほど、その録音の出題列は演奏と噛み合っていない。
    phase_shifted_takes: phase.size,
    // 出題列を消化しきっておらず、溜まったずれが探索範囲を超えている録音。
    sequence_unscorable: unscorable,
    planned_trials: plannedTrials || null,
    // 収録そのものが期待から一定のオクターブずれていないか。
    // 楽器のトランスポーズや移調設定が入っていると、全 take が同じ量だけずれる。
    // これを検出器の誤りとして読むと、実際には当たっている結果を 0% と報告してしまう。
    octave_offset: detectSystematicOffset(rows),
    wav_file: path.relative(REPO_ROOT, entry.wav_file),
    jsonl_file: path.relative(REPO_ROOT, entry.jsonl_file),
    sample_rate: decoded.sampleRate,
    sample_format: decoded.sample_format,
    duration_s: Number((decoded.samples.length / decoded.sampleRate).toFixed(1)),
    alignment_method: aligned.method,
    anchor_present: anchor !== null,
    truncated: !!(session.recording && session.recording.truncated),
    capability_mode: session.capability ? session.capability.mode : null,
    comparable: session.comparable !== false,
    engine_options_source: session.engine_options ? session.engine_options.source : null,
    context: session.context,
    take_count: takes.length,
    detection_count: replay.detections.length,
    // take に対応付かなかった検出。押しミスの弾き直しや物音がここへ出る。
    extra_detections: aligned.extras.length,
    rows,
    samples: decoded.samples,
    offset_ms: offsetMs
  };
}

/**
 * 出題列と演奏の位相ずれを見つける。
 *
 * lab は端末ごとに自分の試行カウンタを進める。ある打鍵を取りこぼした端末は
 * そこから先、take n に対して演奏の n+1 打目が入る。octave alternation は
 * 隣の問が必ずオクターブ違いなので、**1 問ずれるだけで以降が全部オクターブ誤りに
 * 見える**。人間が 1 打鍵ぶん飛ばしたり足したりしても同じことが起きる。
 *
 * 実測（2026-09-23、3台同時収録）では chromebook の 1 セッションが 100 take 中
 * 92 件のオクターブ誤りを、わずか 5 つの連として出していた。検出器が独立に 92 回
 * 間違えたのではなく、長い区間ずっと位相がずれていたのである。散発的な単発誤りは
 * 本物の検出誤りであり、長い連は帳簿のずれである。両者を混ぜて数えてはいけない。
 *
 * ここでは「前後 PHASE_SEARCH 問までずらすと当たるか」を take ごとに見て、
 * 近傍で多数決を取る。ずれと判定された take は分母から外す。直して数え直さないのは、
 * どの打鍵がどの問に対応していたかを録音だけからは決められないからである。
 *
 * 限界: 1 本の録音だけでは、位相ずれと「本物の系統的オクターブ誤りが続いた区間」を
 * 区別できない。区別できるのは 3 台同時収録である。本物の誤りなら同じ瞬間に 3 台とも
 * 外すが、帳簿のずれは端末ごとに別々に起きる。2026-09-23 の実測では、同じ瞬間の
 * 答えを突き合わせるとオクターブ違いは 3 台間で 0 件だったので、ずれの側だと分かる。
 * だから該当 take は隠さず `位相ずれ` 列と除外理由に出す。人間が `detector_error` と
 * 裁定すればこの除外より優先される。
 */
function detectSequencePhase(rows) {
  const ordered = rows
    .filter((row) => row.is_primary)
    .sort((a, b) => (a.trial_index || 0) - (b.trial_index || 0));
  if (ordered.length < PHASE_MIN_RUN * 2) return new Map();

  // 小さいずれから順に見る。交互列では ±1 と ±3 が同じだけ当たるので、
  // 並べる順が結論を決めてしまう。取りこぼした端末は遅れる側なので、
  // 同じ大きさなら正を先に置く。
  const shifts = [0];
  for (let d = 1; d <= PHASE_SEARCH; d += 1) shifts.push(d, -d);

  // hit[d][i] = take i の検出音が、i+d 番の出題と一致するか。
  const hit = new Map();
  for (const d of shifts) {
    const flags = ordered.map((row, i) => {
      const other = ordered[i + d];
      if (!other || !row.replay_detected_note) return false;
      return core.noteToMidi(row.replay_detected_note) === core.noteToMidi(other.expected_note);
    });
    hit.set(d, flags);
  }

  // 近傍 PHASE_WINDOW 件で多数決。単発の誤りで位相が動かないようにする。
  const assigned = new Map();
  for (let i = 0; i < ordered.length; i += 1) {
    let best = { shift: 0, score: -1 };
    for (const d of shifts) {
      let score = 0;
      for (let k = i - PHASE_WINDOW; k <= i + PHASE_WINDOW; k += 1) {
        if (k < 0 || k >= ordered.length) continue;
        if (hit.get(d)[k]) score += 1;
      }
      // 同点なら先に見た方、すなわちずれの小さい方を残す。
      // d = 0 が先頭なので、帳簿を疑うのはずらした方が明確に良いときだけになる。
      if (score > best.score) best = { shift: d, score };
    }
    let zero = 0;
    for (let k = i - PHASE_WINDOW; k <= i + PHASE_WINDOW; k += 1) {
      if (k < 0 || k >= ordered.length) continue;
      if (hit.get(0)[k]) zero += 1;
    }
    assigned.set(i, best.shift !== 0 && best.score - zero >= PHASE_MIN_GAIN ? best.shift : 0);
  }

  // 連が短いものは本物の誤りと区別できないので位相ずれにしない。
  const out = new Map();
  let start = 0;
  while (start < ordered.length) {
    const shift = assigned.get(start);
    let end = start;
    while (end + 1 < ordered.length && assigned.get(end + 1) === shift) end += 1;
    if (shift !== 0 && end - start + 1 >= PHASE_MIN_RUN) {
      for (let i = start; i <= end; i += 1) out.set(ordered[i].take_id, shift);
    }
    start = end + 1;
  }
  return out;
}

/**
 * セッション全体が一定のオクターブぶんずれていないかを見る。
 *
 * 楽器のトランスポーズ設定や、譜面より 1 オクターブ下を弾いた収録では、
 * すべての take が同じ量だけずれる。検出器の誤りは音や強弱でばらつくので、
 * 「ほぼ全件が同一の ±12 の倍数」という形にはならない。ここを混同すると、
 * 実際には当たっている検出を誤りとして数え、直す必要のない係数を触ることになる。
 */
function detectSystematicOffset(rows) {
  const scored = rows.filter((row) => row.is_primary && row.semitone_error !== null);
  if (scored.length < 10) return null;
  const counts = new Map();
  for (const row of scored) {
    if (row.semitone_error % 12 !== 0 || row.semitone_error === 0) continue;
    counts.set(row.semitone_error, (counts.get(row.semitone_error) || 0) + 1);
  }
  let best = null;
  for (const [offset, count] of counts) {
    if (!best || count > best.count) best = { offset, count };
  }
  if (!best) return null;
  const share = best.count / scored.length;
  if (share < 0.6) return null;
  return {
    semitones: best.offset,
    takes: best.count,
    scored: scored.length,
    share_pct: Number((share * 100).toFixed(1))
  };
}

// ---------------------------------------------------------------------------
// レポート
// ---------------------------------------------------------------------------

function pct(value) {
  return value === null || value === undefined ? "-" : `${value.toFixed(2)}%`;
}

function tallyRowMarkdown(label, tally) {
  return `| ${label} | ${tally.scored} | ${pct(tally.exact_recall_pct)} | ${tally.octave_error} | `
    + `${tally.other_error} | ${tally.no_output} | ${tally.ambiguous} | ${tally.clipped} | `
    + `${tally.excluded} | ${tally.needs_review} |`;
}

const TALLY_HEADER = [
  "| 群 | 採点 | exact | octave | other | no_output | ambiguous | clipped | 除外 | 要確認 |",
  "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
];

function buildMarkdown(run) {
  const lines = [
    "# Lab Recording Replay Report",
    "",
    `- Generated: ${run.generated_at}`,
    `- Engine: \`${run.engine_id}\`${run.dirty ? " (worktree dirty)" : ""}`,
    `- Detector: \`OnkanPitchEngine.createProcessor({ twoStage: true })\``,
    `- Scoring: \`pitch-lab/core.js\` classifyDetection (same vocabulary as /pitch-lab/)`,
    `- Recordings: ${run.recordings.length}`,
    `- Adjudication ledger: \`${path.relative(REPO_ROOT, run.ledger_file)}\``,
    "",
    "本レポートは同じ PCM を流し直した結果である。分母は primary take だけで、",
    "operator が無効にした take と、人間の押しミスと裁定された take を除いている。",
    "裁定前の押しミス候補は誤りのまま数えている。",
    ""
  ];

  lines.push("## 全体", "", ...TALLY_HEADER, tallyRowMarkdown("all", run.summary), "");

  if (run.gate) {
    lines.push(
      "## 合格判定 (PITCH_EVAL_PLAN 7)",
      "",
      `- 全体 exact recall >= 99%: ${run.gate.overall_ok ? "PASS" : "FAIL"} (${pct(run.summary.exact_recall_pct)})`,
      `- 各群 exact recall >= 95%: ${run.gate.groups_ok ? "PASS" : "FAIL"}`,
      `- octave error 0 件: ${run.gate.octave_ok ? "PASS" : "FAIL"} (${run.summary.octave_error} 件)`,
      `- 未裁定の要確認: ${run.summary.needs_review} 件`,
      ""
    );
  }

  const offsets = run.recordings.filter((item) => item.octave_offset);
  if (offsets.length) {
    lines.push(
      "## 収録そのものがオクターブずれている疑い",
      "",
      "全 take が同じ量だけずれている。検出器の誤りは音や強弱でばらつくので、この形には",
      "ならない。楽器のトランスポーズ設定か、譜面と違うオクターブを弾いた収録を疑うこと。",
      "**この状態の録音を材料に係数を触ってはいけない。** 当たっている検出を誤りとして",
      "数えているので、直す先を間違える。",
      "",
      "| session | ずれ | 該当 take | 割合 |",
      "| --- | ---: | ---: | ---: |"
    );
    for (const item of offsets) {
      lines.push(`| ${item.session_id} | ${item.octave_offset.semitones} 半音 | `
        + `${item.octave_offset.takes} / ${item.octave_offset.scored} | ${item.octave_offset.share_pct}% |`);
    }
    lines.push("");
  }

  lines.push("## 録音ごと", "",
    "| session | 端末 | 音色 | 強弱 | 距離 | 環境 | 対応付け | take | 位相ずれ | 余分な検出 | 打ち切り |",
    "| --- | --- | --- | --- | ---: | --- | --- | ---: | ---: | ---: | --- |");
  for (const item of run.recordings) {
    lines.push(
      `| ${item.session_id} | ${item.context.device_label || "-"} | ${item.context.timbre || "-"} | `
      + `${item.context.dynamics || "-"} | ${item.context.distance_m === null ? "-" : item.context.distance_m} | `
      + `${item.context.environment || "-"} | ${item.alignment_method}${item.anchor_present ? "" : " (原点なし)"} | `
      + `${item.take_count}${item.planned_trials ? "/" + item.planned_trials : ""}`
      + `${item.sequence_unscorable ? " **採点不能**" : ""} | `
      + `${item.phase_shifted_takes || 0} | ${item.extra_detections} | `
      + `${item.truncated ? "あり" : "-"} |`
    );
  }
  lines.push("");
  const unscorable = run.recordings.filter((item) => item.sequence_unscorable);
  if (unscorable.length) {
    lines.push(
      `**採点不能 ${unscorable.length} 本**: lab は答えが出たときだけ次の問へ進むので、`,
      "出題列を消化しきっていない録音は、演奏が先へ進んだぶんだけ take と問の対応が後ろへずれている。",
      "ずれの総量が位相探索の範囲を超えていると、どの打鍵がどの問だったかを録音だけからは決められない。",
      "演奏の側が途中でやめた録音も同じ形になり、1 本からは区別できない。誤った正答率を出すより",
      "採点しない方がましなので、これらの take は全て分母から外してある。", "");
  }
  const drifted = run.recordings.filter((item) => item.phase_shifted_takes > 0);
  if (drifted.length) {
    lines.push(
      "位相ずれは、端末が自分の試行カウンタを進め損ねたか、演奏が 1 打鍵ぶん前後したために、",
      "take n に演奏の別の打鍵が入っている区間である。octave alternation は隣の問が必ず",
      "オクターブ違いなので、1 問ずれるだけで以降が全部オクターブ誤りに見える。",
      "該当 take は分母から外してある。直して数え直さないのは、どの打鍵がどの問だったかを",
      "録音だけからは決められないからである。", "");
  }

  for (const axis of Object.keys(run.groups)) {
    const entries = Object.entries(run.groups[axis]);
    if (!entries.length) continue;
    lines.push(`## 群: ${axis}`, "", ...TALLY_HEADER);
    for (const [key, tally] of entries.sort((a, b) => (a[1].exact_recall_pct || 0) - (b[1].exact_recall_pct || 0))) {
      lines.push(tallyRowMarkdown(key, tally));
    }
    lines.push("");
  }

  if (run.worst.length) {
    lines.push("## 最悪群", "", ...TALLY_HEADER);
    for (const item of run.worst.slice(0, 15)) {
      lines.push(tallyRowMarkdown(`${item.axis}: ${item.key}`, item));
    }
    lines.push("");
  }

  if (run.disagreements.length) {
    lines.push(
      "## live と replay の不一致",
      "",
      "同じ PCM なので本来は一致する。ここに出るのは、live 側に本レポートが再現できていない",
      "条件が残っている合図である（校正の適用漏れ、別 build での収録など）。",
      "",
      "| session | take | 期待 | live | replay |",
      "| --- | --- | --- | --- | --- |"
    );
    for (const row of run.disagreements.slice(0, 30)) {
      lines.push(`| ${row.session_id} | ${row.take_id} | ${row.expected_note} | ${row.live_result} (${row.live_detected_note || "-"}) | ${row.replay_result} (${row.replay_detected_note || "-"}) |`);
    }
    lines.push("");
  }

  if (run.review.length) {
    lines.push(
      "## 要確認: 押しミスか検出誤りか",
      "",
      "期待音から2半音以内で、あいまい判定でもない誤り。人間の押し間違いの可能性がある。",
      "`review/` の切り出し WAV を聴いて裁定し、台帳へ書き込むと次回から反映される。",
      "",
      "```bash",
      "node scripts/replay_lab_recordings.js --adjudicate <session_id>:<take_id>=human_mishit",
      "```",
      "",
      "| session | take | 期待 | 検出 | 半音差 | 切り出し |",
      "| --- | --- | --- | --- | ---: | --- |"
    );
    for (const row of run.review.slice(0, 50)) {
      lines.push(`| ${row.session_id} | ${row.take_id} | ${row.expected_note} | ${row.replay_detected_note || "-"} | ${row.semitone_error} | ${row.clip || "-"} |`);
    }
    lines.push("");
  }

  if (run.comparison) {
    lines.push(
      "## paired 比較 (baseline → candidate)",
      "",
      `- 改善: ${run.comparison.improved.length} 件`,
      `- 悪化: ${run.comparison.regressed.length} 件`,
      `- 変化なし: ${run.comparison.unchanged} 件`,
      ""
    );
    if (run.comparison.regressed.length) {
      lines.push("### 悪化した take", "", "| session | take | 期待 | before | after |", "| --- | --- | --- | --- | --- |");
      for (const row of run.comparison.regressed.slice(0, 30)) {
        lines.push(`| ${row.session_id} | ${row.take_id} | ${row.expected_note} | ${row.before} (${row.before_note || "-"}) | ${row.after} (${row.after_note || "-"}) |`);
      }
      lines.push("");
    }
  }

  if (run.problems.length) {
    lines.push("## 読み込めなかった入力", "");
    for (const problem of run.problems) {
      lines.push(`- \`${path.relative(REPO_ROOT, problem.file)}\`: ${problem.reason}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = {
    input: DEFAULT_INPUT_DIR,
    baseline: null,
    candidate: null,
    adjudicate: [],
    minimumScored: 5,
    writeClips: true
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input") args.input = path.resolve(argv[++i]);
    else if (arg === "--baseline") args.baseline = path.resolve(argv[++i]);
    else if (arg === "--candidate") args.candidate = path.resolve(argv[++i]);
    else if (arg === "--adjudicate") args.adjudicate.push(argv[++i]);
    else if (arg === "--min-scored") args.minimumScored = Number(argv[++i]);
    else if (arg === "--no-clips") args.writeClips = false;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function readOptionsFile(file) {
  if (!file) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function runAdjudications(ledgerFile, specs) {
  const ledger = loadLedger(ledgerFile);
  for (const spec of specs) {
    const match = /^([^:]+):([^=]+)=(.+)$/.exec(spec);
    if (!match) throw new Error(`--adjudicate expects <session_id>:<take_id>=<verdict>, got ${spec}`);
    const [, sessionId, takeId, verdict] = match;
    if (VERDICTS.indexOf(verdict) === -1) {
      throw new Error(`unknown verdict ${verdict}, expected one of ${VERDICTS.join(", ")}`);
    }
    ledger.entries[ledgerKey(sessionId, takeId)] = {
      verdict: verdict,
      decided_at: new Date().toISOString()
    };
  }
  saveLedger(ledgerFile, ledger);
  return ledger;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write([
      "Usage: node scripts/replay_lab_recordings.js [options]",
      "",
      "  --input <dir>          録音の置き場 (既定: data/lab-recordings)",
      "  --baseline <json>      比較元のエンジン設定ファイル",
      "  --candidate <json>     比較先のエンジン設定ファイル",
      "  --adjudicate <spec>    <session_id>:<take_id>=human_mishit|detector_error|unclear",
      "  --min-scored <n>       最悪群に載せる最小採点数 (既定: 5)",
      "  --no-clips             要確認 take の切り出し WAV を書かない",
      ""
    ].join("\n"));
    return 0;
  }

  const ledgerFile = path.join(args.input, LEDGER_FILE);
  if (args.adjudicate.length) {
    runAdjudications(ledgerFile, args.adjudicate);
    process.stdout.write(`裁定を ${args.adjudicate.length} 件記録しました: ${ledgerFile}\n`);
  }

  const { recordings: paired, problems } = pairRecordings(listFilesRecursive(args.input));
  if (!paired.length) {
    process.stderr.write(`${args.input} に WAV と JSONL の組が見つかりません。\n`);
    for (const problem of problems) {
      process.stderr.write(`  - ${problem.file}: ${problem.reason}\n`);
    }
    return 1;
  }

  const ledger = loadLedger(ledgerFile);
  const baselineOptions = readOptionsFile(args.baseline);
  const candidateOptions = readOptionsFile(args.candidate);

  const evaluated = paired.map((entry) => evaluateRecording(entry, { engineOptions: candidateOptions || {} }));
  const rows = applyAdjudications(evaluated.flatMap((item) => item.rows), ledger);

  const generatedAt = jstTimestamp();
  const engineId = computeEngineId();
  const dirty = isWorktreeDirty();
  const outDir = path.join(REPORT_DIR, `${generatedAt}-${engineId}${dirty ? "-dirty" : ""}`);
  fs.mkdirSync(outDir, { recursive: true });

  const review = rows.filter((row) => row.needs_review);
  if (args.writeClips) {
    const clipDir = path.join(outDir, "review");
    for (const item of evaluated) {
      for (const row of review.filter((candidate) => candidate.session_id === item.session_id)) {
        row.clip = writeReviewClip(clipDir, row, item.samples, item.sample_rate, item.offset_ms);
      }
    }
  }

  const groups = summarizeGroups(rows);
  const summary = summarize(rows);
  const worst = worstGroups(groups, args.minimumScored);

  let comparison = null;
  if (args.baseline) {
    const baselineEvaluated = paired.map((entry) => evaluateRecording(entry, {
      engineOptions: baselineOptions || {},
      ignoreSessionOptions: true
    }));
    const baselineRows = applyAdjudications(baselineEvaluated.flatMap((item) => item.rows), ledger);
    comparison = compareRuns(baselineRows, rows);
  }

  const run = {
    generated_at: generatedAt,
    engine_id: engineId,
    dirty: dirty,
    ledger_file: ledgerFile,
    recordings: evaluated.map(({ samples, rows: _rows, ...rest }) => rest),
    summary: summary,
    groups: groups,
    worst: worst,
    review: review,
    disagreements: rows.filter((row) => !row.live_replay_agrees && !row.excluded_from_kpi),
    comparison: comparison,
    problems: problems,
    gate: {
      overall_ok: summary.exact_recall_pct !== null && summary.exact_recall_pct >= 99,
      groups_ok: worst.every((item) => (item.exact_recall_pct || 0) >= 95),
      octave_ok: summary.octave_error === 0
    }
  };

  fs.writeFileSync(path.join(outDir, "report.md"), buildMarkdown(run), "utf8");
  fs.writeFileSync(path.join(outDir, "rows.json"), `${JSON.stringify(rows, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify({ ...run, review: review.length }, null, 2)}\n`, "utf8");

  process.stdout.write([
    `録音 ${evaluated.length} 本 / 採点 ${summary.scored} 件`,
    `exact ${pct(summary.exact_recall_pct)} / octave ${summary.octave_error} / no_output ${summary.no_output}`,
    `要確認 ${review.length} 件`,
    `レポート: ${path.relative(REPO_ROOT, outDir)}`,
    ""
  ].join("\n"));

  return 0;
}

module.exports = {
  pairRecordings,
  expectedSoundedEvidence,
  expectedSoundedInWindow,
  expectedNotSounded,
  detectSequencePhase,
  EXPECTED_SOUNDED_MARGIN_DB,
  detectSystematicOffset,
  listFilesRecursive,
  replayStream,
  alignByWindow,
  alignByOrder,
  takeWindows,
  pickRepresentative,
  scorePair,
  looksLikeMishit,
  semitoneDistance,
  loadLedger,
  saveLedger,
  applyAdjudications,
  summarize,
  summarizeGroups,
  worstGroups,
  compareRuns,
  evaluateRecording,
  buildMarkdown,
  runAdjudications,
  ledgerKey,
  MATCH_TOLERANCE_MS,
  MISHIT_MAX_SEMITONES,
  VERDICTS
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
