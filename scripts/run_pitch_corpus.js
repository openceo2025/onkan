"use strict";

/**
 * T-604: 外部コーパスの決定的リプレイ。
 *
 * 設計の要点は4つある。
 *
 * 1. 台帳が唯一の入口である。`data/pitch-eval/sources.json` に必須項目を満たす
 *    エントリが無い音源は1バイトも読まない。checksum が合わない書庫も読まない。
 * 2. 判定器を新設しない。`OnkanPitchEngine.createProcessor` をそのまま使い、
 *    採点語彙は `pitch-lab/core.js` の classifyDetection を共有する。
 *    ここに二つ目の判定器を作ると、lab の数字と report の数字が別物になる。
 * 3. train / holdout は録音・楽器の単位でだけ切る。フレーム単位で切ると
 *    同じ録音の別フレームが両側に出て、holdout が holdout でなくなる。
 * 4. レポート名は timestamp + engine ID + dirty marker にする。同日に2回
 *    走らせても上書きされないので、係数を動かした前後を並べて見られる。
 *
 * 生コーパスは再配布を避けるため Git に入れない。よって本スクリプトの実行は
 * ローカル評価であり、CI のゲートではない。CI が守るのはここのロジックを
 * 検証する `tests/corpus.test.js` の方である。
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");


const { OnkanPitchEngine } = require("../pitch-engine.js");
const core = require("../pitch-lab/core.js");

const REPO_ROOT = path.join(__dirname, "..");
const LEDGER_PATH = path.join(REPO_ROOT, "data", "pitch-eval", "sources.json");
const WORK_DIR = path.join(REPO_ROOT, "data", "pitch-eval", "work");
const RAW_DIR = path.join(REPO_ROOT, "data", "pitch-eval", "raw");
const REPORT_DIR = path.join(REPO_ROOT, "reports", "corpus");
const ENGINE_PATH = path.join(REPO_ROOT, "pitch-engine.js");

// docs/LICENSE_POLICY.md「Pitch Evaluation Corpora」の必須項目。
// ここを緩めると台帳が証拠として機能しなくなるので、1つでも欠けたら読み込みを止める。
const REQUIRED_FIELDS = [
  "source_id",
  "title",
  "source_url",
  "version",
  "downloaded_at",
  "sha256",
  "license_id",
  "license_version",
  "license_url",
  "license_proof_path",
  "license_proof_captured_at",
  "attribution_text",
  "attribution_display_location",
  "modification_notice",
  "commercial_use_allowed",
  "redistribution_allowed",
  "derivatives_allowed",
  "usage_scope",
  "conversion_notes",
  "additional_restrictions_added"
];

const USAGE_SCOPES = ["ci_fixture", "local_evaluation", "reference_only"];

// ---------------------------------------------------------------------------
// 台帳
// ---------------------------------------------------------------------------

function validateEntry(entry) {
  if (!entry || typeof entry !== "object") {
    throw new Error("ledger entry must be an object");
  }
  const id = entry.source_id || "(no source_id)";

  for (const field of REQUIRED_FIELDS) {
    const value = entry[field];
    const missing = value === undefined || value === null ||
      (typeof value === "string" && value.trim() === "");
    if (missing) {
      throw new Error(`${id}: required ledger field "${field}" is missing`);
    }
  }

  if (entry.additional_restrictions_added !== false) {
    throw new Error(
      `${id}: additional_restrictions_added must be false for Creative Commons material`
    );
  }

  if (!USAGE_SCOPES.includes(entry.usage_scope)) {
    throw new Error(
      `${id}: usage_scope must be one of ${USAGE_SCOPES.join(", ")}, got "${entry.usage_scope}"`
    );
  }

  // 公開test fixtureとブラウザ配信は再配布にあたる (docs/LICENSE_POLICY.md)。
  if (entry.usage_scope === "ci_fixture" && entry.redistribution_allowed !== true) {
    throw new Error(
      `${id}: usage_scope "ci_fixture" requires redistribution_allowed to be true`
    );
  }

  // 非商用限定データは、明示許諾なしに tuning / gate / CI / 公表主張へ使わない。
  // 実務上の歯止めとして reference_only 以外を拒否する。
  const nonCommercial = entry.commercial_use_allowed !== true ||
    /(^|[-_])NC([-_]|$)/i.test(String(entry.license_id));
  if (nonCommercial && entry.usage_scope !== "reference_only") {
    throw new Error(
      `${id}: non-commercial source may only be used with usage_scope "reference_only"`
    );
  }

  return entry;
}

function loadLedger(ledgerPath) {
  const file = ledgerPath || LEDGER_PATH;
  if (!fs.existsSync(file)) {
    throw new Error(`ledger not found: ${file}. No audio is read without a ledger.`);
  }
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  const sources = Array.isArray(parsed.sources) ? parsed.sources : [];
  if (!sources.length) {
    throw new Error(`ledger ${file} lists no sources`);
  }

  const seen = new Set();
  for (const entry of sources) {
    validateEntry(entry);
    if (seen.has(entry.source_id)) {
      throw new Error(`duplicate source_id in ledger: ${entry.source_id}`);
    }
    seen.add(entry.source_id);
  }
  return sources;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function verifySourceFile(entry, filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${entry.source_id}: archive not found at ${filePath}`);
  }
  const actual = sha256File(filePath);
  if (actual !== entry.sha256) {
    throw new Error(
      `${entry.source_id}: sha256 mismatch. ledger ${entry.sha256}, file ${actual}. Refusing to read.`
    );
  }
  return actual;
}

// ---------------------------------------------------------------------------
// train / holdout
// ---------------------------------------------------------------------------

/** 分割の単位となるキー。フレームではなく録音・楽器の識別子を返す。 */
function groupKey(item, policy) {
  const unit = policy && policy.unit ? policy.unit : "instrument";
  const value = item[unit];
  if (value === undefined || value === null || value === "") {
    throw new Error(`item ${item.item_id} has no "${unit}" to split on`);
  }
  return String(value);
}

function assignSplit(item, policy) {
  const holdout = (policy && policy.holdout) || [];
  return holdout.includes(groupKey(item, policy)) ? "holdout" : "train";
}

/**
 * holdout に書いた名前が実際のグループに1つも当たらないと、綴り間違いのまま
 * 「holdout 100%」が出てしまう。台帳側の誤りとして落とす。
 */
function checkSplitPolicy(items, policy) {
  const present = new Set(items.map((item) => groupKey(item, policy)));
  const holdout = (policy && policy.holdout) || [];
  const unmatched = holdout.filter((name) => !present.has(name));
  if (unmatched.length) {
    throw new Error(
      `split policy holdout names match no recording group: ${unmatched.join(", ")}`
    );
  }
  if (!holdout.length) {
    throw new Error("split policy must name at least one holdout group");
  }
  return true;
}

// ---------------------------------------------------------------------------
// レポート命名
// ---------------------------------------------------------------------------

function computeEngineId(enginePath) {
  const file = enginePath || ENGINE_PATH;
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex").slice(0, 12);
}

/**
 * dirty marker が答えるのは「このレポートを作ったコードはコミット済みか」である。
 * レポート自体は出力であって入力ではないので `reports/` は判定から外す。
 * これを外さないと、1回レポートを書いた時点で次のレポートが必ず dirty になる。
 */
function isWorktreeDirty() {
  try {
    const out = execFileSync("git", ["status", "--porcelain"], {
      cwd: REPO_ROOT,
      encoding: "utf8"
    });
    return out.split(/\r?\n/).some((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      const filePath = trimmed.slice(trimmed.indexOf(" ") + 1).replace(/^"|"$/g, "");
      return !filePath.startsWith("reports/");
    });
  } catch (error) {
    // git が無い環境では「汚れているかもしれない」側へ倒す。
    return true;
  }
}

function jstTimestamp(date) {
  const now = date || new Date();
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).formatToParts(now).reduce((acc, part) => {
    acc[part.type] = part.value;
    return acc;
  }, {});
  return `${parts.year}${parts.month}${parts.day}T${parts.hour}${parts.minute}${parts.second}`;
}

function buildReportBaseName(meta) {
  const dirty = meta.dirty ? "-dirty" : "";
  return `pitch-corpus-${meta.timestamp}-${meta.engineId}${dirty}`;
}

// ---------------------------------------------------------------------------
// WAV
// ---------------------------------------------------------------------------

/** 16-bit PCM の RIFF/WAVE だけを読む。他は明示エラーにする。 */
function decodeWav(buffer) {
  if (buffer.length < 44) throw new Error("wav too short");
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }

  let offset = 12;
  let fmt = null;
  let dataStart = -1;
  let dataLength = 0;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14)
      };
    } else if (id === "data") {
      dataStart = body;
      dataLength = Math.min(size, buffer.length - body);
    }
    offset = body + size + (size % 2);
  }

  if (!fmt) throw new Error("wav has no fmt chunk");
  // 16bit PCM は外部コーパス、32bit float は lab の録音 export。両方読めないと
  // 同じレポートで外部音源と自前録音を並べられない。
  const isPcm16 = fmt.format === 1 && fmt.bitsPerSample === 16;
  const isFloat32 = fmt.format === 3 && fmt.bitsPerSample === 32;
  if (!isPcm16 && !isFloat32) {
    throw new Error(
      `wav must be 16-bit pcm or 32-bit float, got format ${fmt.format} / ${fmt.bitsPerSample} bit`
    );
  }
  if (dataStart < 0) throw new Error("wav has no data chunk");

  const bytesPerSample = isFloat32 ? 4 : 2;
  const channels = Math.max(1, fmt.channels);
  const frames = Math.floor(dataLength / bytesPerSample / channels);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    // 複数chはmonoへ落とす。位相の違う2本を足すと弱い基音がさらに消えるので平均を取る。
    let sum = 0;
    for (let c = 0; c < channels; c += 1) {
      const at = dataStart + (i * channels + c) * bytesPerSample;
      sum += isFloat32 ? buffer.readFloatLE(at) : buffer.readInt16LE(at) / 32768;
    }
    samples[i] = sum / channels;
  }
  return {
    sampleRate: fmt.sampleRate,
    channels: channels,
    bits_per_sample: fmt.bitsPerSample,
    sample_format: isFloat32 ? "float32" : "pcm16",
    samples: samples
  };
}

// ---------------------------------------------------------------------------
// item の収集
// ---------------------------------------------------------------------------

const NOTE_INDEX = { C: 0, "C#": 1, D: 2, "D#": 3, E: 4, F: 5, "F#": 6, G: 7, "G#": 8, A: 9, "A#": 10, B: 11 };

function noteNameToMidi(name) {
  const match = /^([A-G]#?)(-?\d+)$/.exec(String(name).trim());
  if (!match) return null;
  const index = NOTE_INDEX[match[1]];
  if (index === undefined) return null;
  return index + (Number(match[2]) + 1) * 12;
}

function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const header = lines[0].split(",");
  return lines.slice(1).map((line) => {
    const cells = line.split(",");
    const row = {};
    header.forEach((key, i) => { row[key] = cells[i]; });
    return row;
  });
}

/** TinySOL: 単音WAVがそのまま入っている。楽器単位で分割する。 */
function collectTinySol(entry, workDir) {
  const audioRoot = path.join(workDir, entry.corpus.audio_root);
  const metadataFile = path.join(RAW_DIR, entry.corpus.metadata_file);
  if (!fs.existsSync(audioRoot)) {
    throw new Error(`${entry.source_id}: corpus not prepared. Missing ${audioRoot}`);
  }
  if (!fs.existsSync(metadataFile)) {
    throw new Error(`${entry.source_id}: corpus not prepared. Missing ${metadataFile}`);
  }

  const rows = parseCsv(fs.readFileSync(metadataFile, "utf8"));
  const items = [];
  for (const row of rows) {
    if (row["Technique (abbr.)"] !== "ord") continue;
    const midi = noteNameToMidi(row.Pitch);
    if (midi === null || midi < core.TARGET_MIN_MIDI || midi > core.TARGET_MAX_MIDI) continue;
    const file = path.join(audioRoot, row.Path.split("/").join(path.sep));
    if (!fs.existsSync(file)) continue;
    items.push({
      item_id: `tinysol:${row.Path}`,
      source_id: entry.source_id,
      file: file,
      expected_midi: midi,
      expected_note: core.midiToNote(midi),
      instrument: row["Instrument (in full)"],
      dynamics: row.Dynamics,
      retuned: String(row["Needed digital retuning"]).toUpperCase() === "TRUE"
    });
  }
  return items;
}

/**
 * Salamander: Yamaha C5 の実録音。最低Aから短3度間隔で採られているので、
 * C4-E5 に実在する録音キーは C4/D#4/F#4/A4/C5/D#5 の6鍵だけである。
 * 残り11半音を埋めるにはSFZ移調が要るが、それは派生音であって実録音の証拠に
 * ならないので作らない。報告側の限界として明記する。
 *
 * 44.1kHz16bit 版は WAV で配布されているため、復号も再標本化も挟まない。
 * ファイル名は <note><octave>v<velocity layer>.wav。rel / harmS / pedal の
 * 各サンプルは打鍵ではないので、この正規表現で自然に外れる。
 */
function collectSalamander(entry, workDir) {
  const audioRoot = path.join(workDir, entry.corpus.audio_root);
  if (!fs.existsSync(audioRoot)) {
    throw new Error(`${entry.source_id}: corpus not prepared. Missing ${audioRoot}`);
  }

  const items = [];
  for (const name of fs.readdirSync(audioRoot).sort()) {
    const match = /^([A-G]#?)(\d)v(\d+)\.wav$/.exec(name);
    if (!match) continue;
    const midi = noteNameToMidi(`${match[1]}${match[2]}`);
    if (midi === null || midi < core.TARGET_MIN_MIDI || midi > core.TARGET_MAX_MIDI) continue;
    const layer = Number(match[3]);

    items.push({
      item_id: `salamander:${name}`,
      source_id: entry.source_id,
      file: path.join(audioRoot, name),
      expected_midi: midi,
      expected_note: core.midiToNote(midi),
      instrument: "Yamaha C5 grand piano",
      velocity_layer: `v${layer}`,
      dynamics: layer <= 5 ? "pp" : (layer <= 11 ? "mf" : "ff"),
      retuned: false
    });
  }
  return items;
}

const COLLECTORS = {
  tinysol: collectTinySol,
  salamander: collectSalamander
};

function collectItems(sources, options) {
  const opts = options || {};
  const workDir = opts.workDir || WORK_DIR;
  const collected = [];

  for (const entry of sources) {
    if (entry.usage_scope === "reference_only") continue;
    const kind = entry.corpus && entry.corpus.kind;
    const collector = COLLECTORS[kind];
    if (!collector) {
      throw new Error(`${entry.source_id}: unknown corpus kind "${kind}"`);
    }
    const items = collector(entry, workDir);
    if (!items.length) {
      throw new Error(`${entry.source_id}: corpus not prepared or produced no C4-E5 items`);
    }
    const policy = entry.corpus.split_policy;
    checkSplitPolicy(items, policy);
    for (const item of items) {
      item.split = assignSplit(item, policy);
      item.group = groupKey(item, policy);
      collected.push(item);
    }
  }
  return collected;
}

// ---------------------------------------------------------------------------
// 評価
// ---------------------------------------------------------------------------

// 助走区間。コーパスのWAVは打鍵の瞬間から始まるが、実機のマイクは打鍵より前から
// 開いている。助走なしで流すと起動直後 750ms の静音校正がその音自体をノイズフロアと
// して学習し、ゲートが自分で自分を埋めて全件 no-output になる。これは検出器の欠陥では
// なく、リプレイ手順が実機の条件を再現していないだけなので、runner 側で埋める。
// エンジンの係数は動かさない (T-604 の作業境界)。
const LEAD_IN_MS = 1200;          // 静音校正 750ms より確実に長く取る
const LEAD_IN_AMPLITUDE = 0.0004; // 静かな室内のマイク暗騒音に相当する振幅
const LEAD_IN_SEED = 20260812;

// 解析長の上限。terminal pitch は attack から pitchDecisionDeadlineMs 以内に必ず
// 確定するので、15秒の減衰まで流しても判定は変わらず時間だけが増える。上限なしだと
// 全量1回に90分かかり、baseline と candidate を「同じ分割で比べる」という T-604 の
// 目的そのものが実行不能になる。よって打鍵後 ANALYSIS_SECONDS で切る。
// 切り口のクリックが偽のattackを生まないよう、切る場合だけ短いfade-outを掛ける。
// 減衰末尾の挙動 (noteoff の遅れなど) はここでは測らない。T-607 の減衰シーンと
// T-609 の実機収録が担当する。
const ANALYSIS_SECONDS = 4.0;
const CUT_FADE_MS = 30;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 助走区間 + 元PCM の連続バッファを作る。seed が固定なので、同じWAVからは
 * 常に同じ入力ができる。baseline と candidate を比べられるのはこの決定性による。
 */
function withLeadIn(samples, sampleRate, leadInMs, analysisSeconds) {
  const lead = Math.round((sampleRate * (leadInMs === undefined ? LEAD_IN_MS : leadInMs)) / 1000);
  const limit = Math.round(sampleRate * (analysisSeconds === undefined ? ANALYSIS_SECONDS : analysisSeconds));
  const used = Math.min(samples.length, limit);
  const truncated = used < samples.length;

  const random = mulberry32(LEAD_IN_SEED);
  const buffer = new Float32Array(lead + used);
  for (let i = 0; i < lead; i += 1) {
    buffer[i] = (random() * 2 - 1) * LEAD_IN_AMPLITUDE;
  }
  buffer.set(samples.subarray(0, used), lead);

  if (truncated) {
    // 途中で切ると段差がクリックになり、偽の attack を1件生む。切った場合だけ均す。
    const fade = Math.min(used, Math.round((sampleRate * CUT_FADE_MS) / 1000));
    for (let i = 0; i < fade; i += 1) {
      buffer[buffer.length - fade + i] *= 1 - (i + 1) / fade;
    }
  }
  return { buffer: buffer, leadSamples: lead, truncated: truncated, usedSamples: used };
}

/**
 * engine の terminal pitch (camelCase) を lab が採点できる形 (snake_case) へ写す。
 * 命名は detector.js の toPitchPayload / toEventPayload と同じにしてある。
 * ここで独自の採点をせず lab の classifyDetection に渡すのは、/pitch-lab/ が出す
 * 数字と本レポートの数字を同一の定義に保つためである。
 */
function toLabPitchEvent(pitch) {
  if (!pitch) return null;
  return {
    raw_note: pitch.rawNote || null,
    raw_midi: typeof pitch.rawMidi === "number" ? pitch.rawMidi : null,
    effective_note: pitch.effectiveNote || null,
    raw_in_target_range: !!pitch.rawInTargetRange,
    reject_reason: pitch.rejectReason || null,
    ambiguous: !!pitch.ambiguous,
    clipping: !!pitch.clipping,
    status: pitch.status,
    latency_ms: pitch.latencyMs
  };
}

/**
 * 1 item を createProcessor へ流し、terminal pitch を lab の語彙で採点する。
 * 期待音は検出器へ渡さない。渡した瞬間にこの評価は意味を失う。
 */
function evaluateItem(item, options) {
  const opts = options || {};
  const decoded = decodeWav(fs.readFileSync(item.file));
  const prepared = withLeadIn(decoded.samples, decoded.sampleRate, opts.leadInMs, opts.analysisSeconds);
  const events = [];
  const processor = OnkanPitchEngine.createProcessor({
    sampleRate: decoded.sampleRate,
    twoStage: true,
    emitObservations: false,
    onEvent: (event) => { events.push(event); }
  });

  const chunk = opts.chunkSize || 4096;
  for (let offset = 0; offset < prepared.buffer.length; offset += chunk) {
    processor.pushSamples(prepared.buffer.subarray(offset, Math.min(offset + chunk, prepared.buffer.length)), offset);
  }
  processor.flush();

  const pitches = events.filter((event) => event.type === "pitch");
  const attacks = events.filter((event) => event.type === "attack");
  const primary = pitches[0] || null;

  const result = core.classifyDetection(item.expected_note, toLabPitchEvent(primary));

  return {
    item_id: item.item_id,
    source_id: item.source_id,
    group: item.group,
    split: item.split,
    instrument: item.instrument,
    dynamics: item.dynamics,
    expected_note: item.expected_note,
    detected_note: primary ? (primary.rawNote || null) : null,
    result: result,
    attacks: attacks.length,
    extra_pitches: Math.max(0, pitches.length - 1),
    sample_rate: decoded.sampleRate,
    truncated: prepared.truncated,
    latency_ms: primary && typeof primary.latencyMs === "number" ? Math.round(primary.latencyMs * 10) / 10 : null
  };
}

function summarize(rows) {
  const counts = {};
  for (const name of core.RESULTS) counts[name] = 0;
  for (const row of rows) {
    if (counts[row.result] === undefined) counts[row.result] = 0;
    counts[row.result] += 1;
  }
  const scored = rows.length;
  const accepted = counts.exact + counts.octave_error + counts.other_error;
  return {
    scored: scored,
    counts: counts,
    exact_recall: scored ? Number((counts.exact / scored).toFixed(4)) : null,
    octave_error_rate: scored ? Number((counts.octave_error / scored).toFixed(4)) : null,
    coverage: scored ? Number((accepted / scored).toFixed(4)) : null,
    accepted_accuracy: accepted ? Number((counts.exact / accepted).toFixed(4)) : null
  };
}

function summarizeGroups(rows) {
  const byGroup = new Map();
  for (const row of rows) {
    if (!byGroup.has(row.group)) byGroup.set(row.group, []);
    byGroup.get(row.group).push(row);
  }
  return [...byGroup.entries()]
    .map(([group, groupRows]) => Object.assign({ group: group, split: groupRows[0].split }, summarize(groupRows)))
    .sort((a, b) => a.exact_recall - b.exact_recall);
}

// ---------------------------------------------------------------------------
// baseline との比較
// ---------------------------------------------------------------------------

function buildConfusion(rows) {
  const confusion = {};
  for (const row of rows) {
    const expected = row.expected_note;
    const detected = row.detected_note || "(none)";
    if (!confusion[expected]) confusion[expected] = {};
    confusion[expected][detected] = (confusion[expected][detected] || 0) + 1;
  }
  return confusion;
}

const RESULT_RANK = { exact: 0, octave_error: 1, other_error: 2, ambiguous: 3, out_of_range: 3, clipped: 3, no_output: 4, invalid: 5 };

function compareRuns(baseline, candidate) {
  const base = new Map((baseline.items || []).map((row) => [row.item_id, row]));
  const cand = new Map((candidate.items || []).map((row) => [row.item_id, row]));

  if (base.size !== cand.size || [...base.keys()].some((id) => !cand.has(id))) {
    throw new Error(
      "item set differs between baseline and candidate; the runs are not comparable"
    );
  }

  const regressions = [];
  const improvements = [];
  for (const [id, before] of base) {
    const after = cand.get(id);
    const rankBefore = RESULT_RANK[before.result];
    const rankAfter = RESULT_RANK[after.result];
    if (rankAfter > rankBefore) {
      regressions.push({ item_id: id, group: after.group, from: before.result, to: after.result });
    } else if (rankAfter < rankBefore) {
      improvements.push({ item_id: id, group: after.group, from: before.result, to: after.result });
    }
  }

  const groups = summarizeGroups([...cand.values()]);
  return {
    regressions: regressions,
    improvements: improvements,
    worst_group: groups[0] || null,
    confusion: buildConfusion([...cand.values()])
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { split: "all", baseline: null, limit: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--split") args.split = argv[++i];
    else if (arg === "--baseline") args.baseline = argv[++i];
    else if (arg === "--limit") args.limit = Number(argv[++i]) || 0;
    else if (arg === "--help") args.help = true;
  }
  return args;
}

function renderMarkdown(run, diff) {
  const lines = [
    "# Pitch Corpus Replay Report",
    "",
    `- Run: ${run.timestamp} JST`,
    `- Engine: \`pitch-engine.js\` sha256 ${run.engine_id}${run.dirty ? " (**worktree dirty**)" : ""}`,
    `- Detector: \`OnkanPitchEngine.createProcessor({ twoStage: true })\``,
    `- Scoring: \`pitch-lab/core.js\` classifyDetection (same vocabulary as /pitch-lab/)`,
    `- Items: ${run.items.length} (${run.splits.train.scored} train, ${run.splits.holdout.scored} holdout)`,
    `- Lead-in: ${run.replay.lead_in_ms} ms of deterministic ${run.replay.lead_in_amplitude} noise (seed ${run.replay.lead_in_seed}) before every file`,
    "",
    "The lead-in is part of the replay protocol, not a corpus edit. These files begin on the " +
    "onset, but a real microphone is open before the strike. Without a lead-in the engine's " +
    "750 ms startup calibration learns the note itself as the noise floor and every item " +
    "returns no-output. The lead-in is deterministic, so baseline and candidate runs stay comparable.",
    "",
    `Each item is analysed for ${run.replay.analysis_seconds}s after the lead-in ` +
    `(${run.replay.truncated_items} of ${run.items.length} items were longer and were cut, ` +
    `with a ${run.replay.cut_fade_ms} ms fade so the cut cannot fake an attack). The terminal ` +
    "pitch resolves within the decision deadline, so the decay tail cannot change the score — " +
    "it only changes the runtime. Late-decay behaviour is measured by the T-607 decay scenes " +
    "and by the T-609 device matrix, not here.",
    ""
  ];

  if (run.dirty) {
    lines.push(
      "> The worktree was dirty at run time, so this report does not identify a committed state.",
      "> Treat it as a working measurement, not as release evidence.",
      ""
    );
  }

  lines.push("## Sources", "");
  lines.push("| source | license | scope | redistribution | items |");
  lines.push("|---|---|---|---|---:|");
  for (const source of run.sources) {
    lines.push(
      `| ${source.title} | ${source.license_id} | ${source.usage_scope} | ` +
      `${source.redistribution_allowed ? "allowed" : "no"} | ${source.items} |`
    );
  }
  lines.push("");
  for (const source of run.sources) {
    lines.push(`- ${source.attribution_text} — ${source.source_url}`);
  }
  lines.push("", "## Split", "");
  lines.push("| split | items | exact recall | octave error | coverage | accepted accuracy |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const name of ["train", "holdout"]) {
    const s = run.splits[name];
    lines.push(
      `| ${name} | ${s.scored} | ${pct(s.exact_recall)} | ${pct(s.octave_error_rate)} | ` +
      `${pct(s.coverage)} | ${pct(s.accepted_accuracy)} |`
    );
  }
  lines.push(
    "",
    "Split unit is the recording group (instrument for TinySOL, velocity layer for Salamander). " +
    "No frame of a group appears on both sides.",
    "",
    "## Worst groups",
    "",
    "| group | split | items | exact recall | octave error | no output |",
    "|---|---|---:|---:|---:|---:|"
  );
  for (const group of run.groups.slice(0, 8)) {
    lines.push(
      `| ${group.group} | ${group.split} | ${group.scored} | ${pct(group.exact_recall)} | ` +
      `${pct(group.octave_error_rate)} | ${group.counts.no_output} |`
    );
  }

  lines.push("", "## Confusion (expected -> detected, non-exact only)", "");
  const confusion = buildConfusion(run.items);
  const rows = [];
  for (const expected of Object.keys(confusion).sort()) {
    for (const detected of Object.keys(confusion[expected])) {
      if (detected === expected) continue;
      rows.push(`| ${expected} | ${detected} | ${confusion[expected][detected]} |`);
    }
  }
  if (rows.length) {
    lines.push("| expected | detected | count |", "|---|---|---:|", ...rows);
  } else {
    lines.push("Every scored item matched its label exactly.");
  }

  if (diff) {
    lines.push(
      "",
      "## Against baseline",
      "",
      `- Baseline: ${diff.baseline_name}`,
      `- Regressions: **${diff.regressions.length}**`,
      `- Improvements: ${diff.improvements.length}`,
      ""
    );
    if (diff.regressions.length) {
      lines.push("| item | group | before | after |", "|---|---|---|---|");
      for (const row of diff.regressions.slice(0, 20)) {
        lines.push(`| ${row.item_id} | ${row.group} | ${row.from} | ${row.to} |`);
      }
      lines.push("");
    }
  }

  lines.push(
    "",
    "## Limitations",
    "",
    "- These are studio single-note recordings. Household noise, room reverb and the user's own " +
    "device chain are still a T-609 measurement.",
    "- Salamander is sampled in minor thirds, so only C4/D#4/F#4/A4/C5/D#5 are real recorded keys. " +
    "No transposition was applied; the other 11 semitones are not covered by piano audio here.",
    "- Raw corpora stay out of Git. Re-running this report requires re-downloading the archives " +
    "listed in `data/pitch-eval/sources.json` and matching their sha256.",
    ""
  );
  return lines.join("\n");
}

function pct(value) {
  if (value === null || value === undefined) return "n/a";
  return `${(value * 100).toFixed(1)}%`;
}

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log("usage: node scripts/run_pitch_corpus.js [--split train|holdout|all] [--baseline <run.json>] [--limit N]");
    return;
  }

  const sources = loadLedger();
  for (const entry of sources) {
    if (entry.archive_file) {
      verifySourceFile(entry, path.join(RAW_DIR, entry.archive_file));
    }
  }

  let items = collectItems(sources);
  if (args.split !== "all") {
    items = items.filter((item) => item.split === args.split);
  }
  if (args.limit > 0) items = items.slice(0, args.limit);

  const rows = [];
  for (let i = 0; i < items.length; i += 1) {
    rows.push(evaluateItem(items[i]));
    if ((i + 1) % 50 === 0) console.log(`  ${i + 1}/${items.length}`);
  }

  const engineId = computeEngineId();
  const dirty = isWorktreeDirty();
  const timestamp = jstTimestamp();
  const run = {
    timestamp: timestamp,
    engine_id: engineId,
    dirty: dirty,
    replay: {
      lead_in_ms: LEAD_IN_MS,
      lead_in_amplitude: LEAD_IN_AMPLITUDE,
      lead_in_seed: LEAD_IN_SEED,
      analysis_seconds: ANALYSIS_SECONDS,
      cut_fade_ms: CUT_FADE_MS,
      truncated_items: rows.filter((row) => row.truncated).length,
      chunk_samples: 4096,
      two_stage: true
    },
    sources: sources
      .filter((entry) => entry.usage_scope !== "reference_only")
      .map((entry) => ({
        source_id: entry.source_id,
        title: entry.title,
        source_url: entry.source_url,
        license_id: entry.license_id,
        usage_scope: entry.usage_scope,
        redistribution_allowed: entry.redistribution_allowed,
        attribution_text: entry.attribution_text,
        items: rows.filter((row) => row.source_id === entry.source_id).length
      })),
    splits: {
      train: summarize(rows.filter((row) => row.split === "train")),
      holdout: summarize(rows.filter((row) => row.split === "holdout"))
    },
    overall: summarize(rows),
    groups: summarizeGroups(rows),
    items: rows
  };

  let diff = null;
  if (args.baseline) {
    const baseline = JSON.parse(fs.readFileSync(args.baseline, "utf8"));
    diff = compareRuns(baseline, run);
    diff.baseline_name = path.basename(args.baseline);
  }

  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const base = buildReportBaseName({ timestamp: timestamp, engineId: engineId, dirty: dirty });
  const jsonPath = path.join(REPORT_DIR, `${base}.json`);
  const mdPath = path.join(REPORT_DIR, `${base}.md`);
  fs.writeFileSync(jsonPath, JSON.stringify(run, null, 2), "utf8");
  fs.writeFileSync(mdPath, renderMarkdown(run, diff), "utf8");

  console.log(`items: ${rows.length}`);
  console.log(`train  exact recall: ${pct(run.splits.train.exact_recall)}`);
  console.log(`holdout exact recall: ${pct(run.splits.holdout.exact_recall)}`);
  console.log(`worst group: ${run.groups[0] ? `${run.groups[0].group} ${pct(run.groups[0].exact_recall)}` : "n/a"}`);
  if (diff) console.log(`regressions vs baseline: ${diff.regressions.length}`);
  console.log(`report: ${mdPath}`);
}

module.exports = {
  validateEntry: validateEntry,
  loadLedger: loadLedger,
  verifySourceFile: verifySourceFile,
  groupKey: groupKey,
  assignSplit: assignSplit,
  checkSplitPolicy: checkSplitPolicy,
  computeEngineId: computeEngineId,
  buildReportBaseName: buildReportBaseName,
  jstTimestamp: jstTimestamp,
  isWorktreeDirty: isWorktreeDirty,
  decodeWav: decodeWav,
  collectItems: collectItems,
  evaluateItem: evaluateItem,
  summarize: summarize,
  summarizeGroups: summarizeGroups,
  buildConfusion: buildConfusion,
  compareRuns: compareRuns,
  withLeadIn: withLeadIn,
  toLabPitchEvent: toLabPitchEvent,
  LEAD_IN_MS: LEAD_IN_MS,
  LEAD_IN_AMPLITUDE: LEAD_IN_AMPLITUDE,
  ANALYSIS_SECONDS: ANALYSIS_SECONDS
};

if (require.main === module) {
  main(process.argv.slice(2));
}
