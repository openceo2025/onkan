// ログインまわりの小さな判定と言葉。DOM にも fetch にも触らないので、Node のテストから直接呼べる
// （tests/session-ui.test.js）。画面の組み立ては app.js にある。

/** API が返した失敗。`code` はサーバーの error.code、`retryAfter` は 429 の待ち秒数。 */
export class ApiError extends Error {
  constructor({ status = 0, code = "", details = {}, retryAfter = 0 } = {}) {
    super(code || `HTTP_${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details || {};
    this.retryAfter = retryAfter;
  }
}

/**
 * アドレスの `#` 以降から、参加リンク（`#j=<コード>`）と設定用リンク（`#setup=<トークン>`）を読む。
 * どちらでもなければ null。値の検査はサーバーが行うので、ここでは空でないことだけを見る。
 */
export function readLinkHash(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  const m = /^(j|setup)=(.+)$/.exec(raw);
  if (!m) return null;
  let value;
  try {
    value = decodeURIComponent(m[2]);
  } catch {
    value = m[2];
  }
  value = value.trim();
  if (!value) return null;
  return { kind: m[1] === "j" ? "join" : "setup", value };
}

/** 生徒へ渡す参加リンク。コードは `#` の後ろに置く（サーバーのログにも Referer にも残らない）。 */
export function joinLink(origin, code) {
  return `${String(origin).replace(/\/+$/, "")}/#j=${encodeURIComponent(code)}`;
}

/** 参加コードを読み上げやすく 5 文字ずつに区切る。区切りのハイフンはサーバーが読み飛ばす。 */
export function formatJoinCode(code) {
  const s = String(code || "");
  return s.length === 10 ? `${s.slice(0, 5)}-${s.slice(5)}` : s;
}

/** Retry-After（秒）を「少し」「N 分ほど」の言葉にする。 */
export function waitPhrase(seconds) {
  const s = Number(seconds) || 0;
  if (s <= 60) return "1 分ほど";
  return `${Math.ceil(s / 60)} 分ほど`;
}

const PLAN_NAMES = { free: "無料のプラン", beta: "β版のプラン", studio: "教室のプラン" };

/** 生徒の上限に当たったときの案内。`/me` の plan と student_limit を使う。 */
export function limitMessage(plan, limit) {
  const name = PLAN_NAMES[plan] || "いまのプラン";
  const n = Number(limit) > 0 ? `${Number(limit)} 人` : "決まった人数";
  return `${name}では、生徒は ${n}までです。練習をやめた生徒を名簿から外すと、その分を追加できます。`;
}

/**
 * 失敗を画面の言葉にする。サーバーの英語の message は出さない。
 * `who` は "student"（ひらがな多めで短く）か "teacher"。`context` は何をしようとしていたか。
 */
export function errorText(err, { who = "teacher", context = "", plan = "", limit = 0 } = {}) {
  const student = who === "student";
  if (!(err instanceof ApiError)) {
    return student
      ? "つながりませんでした。インターネットを たしかめてね。"
      : "サーバーにつながりませんでした。通信を確かめて、もう一度お試しください。";
  }
  switch (err.code) {
    case "INVALID_JOIN_CODE":
      return "あいことばが ちがうようです。先生に たしかめてね。";
    case "INVALID_CREDENTIALS":
      return "メールアドレスかパスワードがちがいます。";
    case "INVALID_SETUP_TOKEN":
      return "この設定用のリンクは使えません。使い終わったか、期限（7 日）が切れています。新しいリンクを運営にお願いしてください。";
    case "INVALID_PASSWORD": {
      const min = Number(err.details?.min_length) || 10;
      return `パスワードは ${min} 文字以上にしてください。`;
    }
    case "STUDENT_LIMIT_REACHED":
      return limitMessage(plan || err.details?.plan, limit || err.details?.limit);
    case "TOO_MANY_REQUESTS":
      return student
        ? `なんども ためしたので、すこし やすんでいます。${waitPhrase(err.retryAfter)} まってから、もういちど どうぞ。`
        : `続けて試したので、少し休んでいます。${waitPhrase(err.retryAfter)}おいて、もう一度お試しください。`;
    case "UNAUTHORIZED":
      return student
        ? "もういちど あいことばで はいってね。"
        : "ログインが切れました。もう一度ログインしてください。";
    default:
      break;
  }
  if (context === "demo" && err.status === 404) return "体験用のアカウントが見つかりませんでした。";
  return student
    ? "うまく いきませんでした。すこし まってから、もういちど どうぞ。"
    : "うまくいきませんでした。少しおいて、もう一度お試しください。";
}

/**
 * 送れなかった練習結果を端末に置いておくべきか（計画書 D5 の「送れなかった結果の置き場」）。
 * ログインが切れた・つながらない・サーバーの不調は置く。値が不正（400 など）なものは送り直しても
 * 通らないので置かない。
 */
export function shouldKeepUnsent(err) {
  if (!(err instanceof ApiError)) return true;
  return err.status === 401 || err.status === 429 || err.status >= 500;
}
