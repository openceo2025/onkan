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

/**
 * いまのアドレス（`location` の hash・pathname・search）から参加リンクか設定用リンクを取り出し、
 * コードやトークンを消したアドレス（`cleanUrl`）を返す。`#j=` / `#setup=` で始まらなければ null。
 * 値が空のリンク（`#j=` だけ）でも、アドレスからは消す（`link` が null になる）。
 *
 * app.js はこれを読み込みの最初（通信より前）と hashchange で呼び、返った `cleanUrl` で
 * history.replaceState する（tests/app-guards.test.js がソースと動きの両方で確かめる）。
 */
export function takeLinkFromLocation(location) {
  const hash = String(location?.hash || "");
  if (!/^#(j|setup)=/.test(hash)) return null;
  return {
    link: readLinkHash(hash),
    cleanUrl: `${location?.pathname || "/"}${location?.search || ""}`
  };
}

/**
 * API が 401 を返したときに、ようこそ画面へ戻すか。ログインしていて、ログインの経路（/auth/...）の
 * 失敗でなく、呼び出し側が自分で後始末をする（keepOn401）のでもないときだけ戻す。
 * /auth/ の 401 は「あいことばが違う」「パスワードが違う」で、ログイン中の人を追い出す理由にならない。
 */
export function shouldEndSession({ status, signedIn, path, keepOn401 } = {}) {
  return status === 401 && Boolean(signedIn) && !String(path || "").startsWith("/auth/") && !keepOn401;
}

/**
 * 送れなかった練習結果を置いておく持ち主（端末の置き場のキー）。ログインしている本人の ID で、
 * ログインしていなければ null。**送る前に**取っておくこと: 送っている間にログインが切れたり
 * 別の人に入れ替わったりすると、送った後の本人は結果の持ち主ではない。送り直しも、この ID の置き場だけを送る。
 */
export function unsentOwnerId(account) {
  const id = account && typeof account.account_id === "string" ? account.account_id : "";
  return id || null;
}

/**
 * 練習結果を送れなかったときの判断。`keep` は端末の置き場へ入れるか（shouldKeepUnsent）、
 * `toWelcome` はようこそ画面へ戻すか（ログインが切れた 401 だけ）。
 */
export function sendFailurePlan(err) {
  return {
    keep: shouldKeepUnsent(err),
    toWelcome: err instanceof ApiError && err.status === 401
  };
}

/** 練習の終わりにログインが切れていたときの、ようこそ画面の言葉。置き場へ入れられたかで変える。 */
export function unsentNotice(kept) {
  return kept
    ? "もういちど あいことばで はいってね。さっきの れんしゅうは この たんまつに のこっています。"
    : "もういちど あいことばで はいってね。";
}

/**
 * マイクを使えなかったときの言葉。ブラウザや検出器の例外の文（英語のことがある）はそのまま出さず、
 * 決まった文の中から選ぶ。どれにも当たらなければ一般的な文にする。
 */
export function micErrorText(err) {
  const name = String(err?.name || "");
  const text = String(err?.message || "");
  if (/HTTP|対応していません/.test(text)) {
    return "このブラウザでは、マイクを使えません。画面の鍵盤で答えてください。";
  }
  if (name === "NotAllowedError" || name === "SecurityError" || /許可/.test(text)) {
    return "マイクを使うことが許可されていません。ブラウザの設定でこのページのマイクを許可してから、もう一度おしてください。";
  }
  if (name === "NotFoundError" || /見つかりません/.test(text)) {
    return "マイクが見つかりませんでした。マイクのある端末で開くか、画面の鍵盤で答えてください。";
  }
  if (name === "NotReadableError" || /他のアプリ/.test(text)) {
    return "マイクを開けませんでした。ほかのアプリがマイクを使っていないか、たしかめてください。";
  }
  return "マイクを使えませんでした。もう一度おすか、画面の鍵盤で答えてください。";
}

/**
 * マイクの聴き取り方の知らせ。二段階の聴き取り（full）を始められなかった端末では、そのことを
 * 画面に出す（AGENTS.md 2 章: 黙って劣化させない）。検出器の文（理由の英語を含む）は出さない。
 */
export function micModeNotice(capability) {
  if (capability && capability.mode === "legacy_pitch_only") {
    return "この端末では、かんたんな聴き取り方で動いています。聴き取りにくいときは、画面の鍵盤でも答えられます。";
  }
  return "";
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
