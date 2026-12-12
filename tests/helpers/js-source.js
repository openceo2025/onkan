// app.js のようなブラウザ用のソースを、Node のテストから「読んで確かめる」ための小さな道具（WP-4a）。
//
// app.js は DOM を前提にしたモジュールで、そのまま Node では動かせない。守りの判定は ui/session.js に
// 寄せて直接呼ぶが、「app.js がその判定を正しい場所・正しい順で使っているか」はソースを見るしかない。
// ここでは、文字列・テンプレート・コメント・正規表現の中身を飛ばしながら括弧を数えて、
// (1) 名前で関数を 1 つ切り出す（vm で動かして振る舞いを確かめるため）、
// (2) モジュールの一番外側（読み込み時に走る文）で呼ばれている関数を順に並べる、
// (3) コメントを除いたソースを返す、の 3 つを行う。JavaScript の完全な構文解析ではない。
// 解析に失敗したら例外を投げる（黙って空を返すと、テストが何も見ずに通る）。

const REGEX_PREFIX = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do"]);

function previousToken(src, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(src[j])) j -= 1;
  if (j < 0) return { char: "", word: "" };
  if (/[A-Za-z_$]/.test(src[j])) {
    let k = j;
    while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k -= 1;
    return { char: src[j], word: src.slice(k + 1, j + 1) };
  }
  return { char: src[j], word: "" };
}

function isRegexStart(src, i) {
  const prev = previousToken(src, i);
  if (!prev.char) return true;
  if (prev.word) return REGEX_KEYWORDS.has(prev.word);
  return REGEX_PREFIX.has(prev.char);
}

function skipString(src, i, quote) {
  let k = i + 1;
  while (k < src.length) {
    const c = src[k];
    if (c === "\\") { k += 2; continue; }
    if (c === quote) return k + 1;
    if (c === "\n") break;
    k += 1;
  }
  throw new Error(`unterminated string at ${i}`);
}

function skipRegex(src, i) {
  let k = i + 1;
  let inClass = false;
  while (k < src.length) {
    const c = src[k];
    if (c === "\\") { k += 2; continue; }
    if (c === "\n") throw new Error(`unterminated regular expression at ${i}`);
    if (inClass) {
      if (c === "]") inClass = false;
    } else if (c === "[") {
      inClass = true;
    } else if (c === "/") {
      k += 1;
      while (k < src.length && /[a-z]/i.test(src[k])) k += 1;
      return k;
    }
    k += 1;
  }
  throw new Error(`unterminated regular expression at ${i}`);
}

function skipTemplate(src, i) {
  let k = i + 1;
  while (k < src.length) {
    const c = src[k];
    if (c === "\\") { k += 2; continue; }
    if (c === "`") return k + 1;
    if (c === "$" && src[k + 1] === "{") {
      k = skipBalanced(src, k + 1, "{", "}");
      continue;
    }
    k += 1;
  }
  throw new Error(`unterminated template at ${i}`);
}

// 文字列・テンプレート・コメント・正規表現でない位置なら、その中身を飛ばした先の位置を返す。
// 飛ばすものが無ければ -1。
function skipOpaque(src, i) {
  const c = src[i];
  if (c === "\"" || c === "'") return skipString(src, i, c);
  if (c === "`") return skipTemplate(src, i);
  if (c === "/" && src[i + 1] === "/") {
    const end = src.indexOf("\n", i);
    return end < 0 ? src.length : end;
  }
  if (c === "/" && src[i + 1] === "*") {
    const end = src.indexOf("*/", i + 2);
    if (end < 0) throw new Error(`unterminated comment at ${i}`);
    return end + 2;
  }
  if (c === "/" && isRegexStart(src, i)) return skipRegex(src, i);
  return -1;
}

// src[i] が open のとき、対応する close の次の位置を返す。
function skipBalanced(src, i, open, close) {
  if (src[i] !== open) throw new Error(`expected ${open} at ${i}`);
  let depth = 0;
  let k = i;
  while (k < src.length) {
    const skipped = skipOpaque(src, k);
    if (skipped >= 0) { k = skipped; continue; }
    const c = src[k];
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) return k + 1;
    }
    k += 1;
  }
  throw new Error(`unbalanced ${open}${close} from ${i}`);
}

/** `function name(...) { ... }`（async も）を切り出す。無ければ例外。 */
function extractFunction(src, name) {
  const match = new RegExp(`(^|\\n)((?:async\\s+)?function\\s+${name}\\s*)\\(`).exec(src);
  if (!match) throw new Error(`function ${name} was not found`);
  const start = match.index + match[1].length;
  const paramsAt = start + match[2].length;
  const afterParams = skipBalanced(src, paramsAt, "(", ")");
  let bodyAt = afterParams;
  while (/\s/.test(src[bodyAt])) bodyAt += 1;
  const end = skipBalanced(src, bodyAt, "{", "}");
  return src.slice(start, end);
}

/**
 * モジュールの一番外側（どの {} の中でもない所）で呼ばれている名前を、出てくる順に返す。
 * `function api(` のような宣言と、`x.y(` のようなメソッド呼び出しは含めない。
 */
function topLevelCalls(src) {
  const calls = [];
  let depth = 0;
  let k = 0;
  while (k < src.length) {
    const skipped = skipOpaque(src, k);
    if (skipped >= 0) { k = skipped; continue; }
    const c = src[k];
    if (c === "{") { depth += 1; k += 1; continue; }
    if (c === "}") { depth -= 1; k += 1; continue; }
    if (depth === 0 && /[A-Za-z_$]/.test(c) && !/[A-Za-z0-9_$.]/.test(src[k - 1] || "")) {
      let e = k;
      while (e < src.length && /[A-Za-z0-9_$]/.test(src[e])) e += 1;
      const word = src.slice(k, e);
      let p = e;
      while (src[p] === " ") p += 1;
      const prev = previousToken(src, k);
      if (src[p] === "(" && prev.word !== "function") calls.push({ name: word, index: k });
      k = e;
      continue;
    }
    k += 1;
  }
  if (depth !== 0) throw new Error(`unbalanced braces at the top level (${depth})`);
  return calls;
}

/** コメントを空白に置き換えたソース（文字列・テンプレート・正規表現はそのまま）。 */
function stripComments(src) {
  let out = "";
  let k = 0;
  while (k < src.length) {
    const c = src[k];
    if (c === "/" && (src[k + 1] === "/" || src[k + 1] === "*")) {
      const end = skipOpaque(src, k);
      out += src.slice(k, end).replace(/[^\n]/g, " ");
      k = end;
      continue;
    }
    const skipped = skipOpaque(src, k);
    if (skipped >= 0) {
      out += src.slice(k, skipped);
      k = skipped;
      continue;
    }
    out += c;
    k += 1;
  }
  return out;
}

module.exports = { extractFunction, topLevelCalls, stripComments };
