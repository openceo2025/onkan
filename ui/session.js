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
    toWelcome: err instanceof ApiError && err.status === 401,
    switched: isAccountMismatch(err)
  };
}

/**
 * 送った結果が「練習した生徒と、いま入っている生徒が違う」（409）で断られたか（WP-4b の F2）。結果を送って
 * いる間に、同じタブの参加リンクや別のタブでの参加で、クッキーが別の生徒に替わっている。結果は練習した生徒の
 * 置き場に残し（shouldKeepUnsent）、送り直しを止め、そのタブは入れ替わったものとして扱う。
 */
export function isAccountMismatch(err) {
  return err instanceof ApiError && err.status === 409;
}

/**
 * 読み出しや書き込みの失敗が、このタブのクッキーが別の人に替わったせい（入れ替わり）かもしれないか（WP-4b の F4）。
 * - `"switched"`: 入れ替わり。409 `ACCOUNT_MISMATCH` は、どのタブでも入れ替わり（サーバーは、練習した生徒・指定した
 *   生徒がセッションの生徒と違うときにだけ返す）。
 * - `"ask"`: 先生のタブの 403 `FORBIDDEN`。生徒が別のタブで入るとクッキーが生徒のものになり、生徒の一覧や書き込みが
 *   403 になる。本物の 403（扱えない生徒）と見分けるため、`/me` を聞き直す。
 * - `"no"`: それ以外。今までどおり言葉を出す。
 * ログインしていない（`account` が無い）ときは、いつも `"no"`。
 */
export function switchCheck(err, account) {
  if (!account || !(err instanceof ApiError)) return "no";
  if (isAccountMismatch(err)) return "switched";
  if (err.status === 403 && err.code === "FORBIDDEN" && account.role === "teacher") return "ask";
  return "no";
}

/**
 * タブが「自分は誰のつもりか」をサーバーへ伝えるヘッダー（WP-4b の F5）。サーバーは、書いてあってクッキーの本人と
 * 違えば、何もせずに 409 `ACCOUNT_MISMATCH` で断る。認証ではない（本人はクッキーだけで決まる）。同じブラウザの別の
 * タブでほかの人（先生 B など）が入り、クッキーが替わったことに、書き込む前に気づくためのもの。
 */
export const TAB_ACCOUNT_HEADER = "X-Onkan-Account";

/**
 * この呼び出しに付けるタブの本人のヘッダー。ログインしていないとき、ログインまわり（`/auth/*`）、いま誰が入って
 * いるかを聞く `/me`、`/health`、エラー報告（`sendBeacon` はヘッダーを付けられない）には付けない。
 */
export function tabAccountHeaders(path, account) {
  if (!account || !account.account_id) return {};
  const route = String(path || "").split("?")[0];
  if (route.startsWith("/auth/") || route === "/me" || route === "/health" || route === "/client-errors") return {};
  return { [TAB_ACCOUNT_HEADER]: account.account_id };
}

/**
 * 手帳を開くとき、別のタブの送り直しの順番を待つうちに締め切りが近づき、記録を読みに行けなかった（WP-4b の O6）。
 * つながらないのではないので、「インターネットを たしかめてね」とは言わない。
 */
export const NOTEBOOK_BUSY_TEXT = "記録を読み込めませんでした。すこし おいてから、もういちど ひらいてね。";

/**
 * 入れ替わりに気づいたときの言葉（`app.js` の `accountChanged`）。見ていた人に通じる言葉にする（WP-4b の F4）。
 * `signedIn` は、いまサーバーに誰かが入っているか（入っていれば、その人の画面を開く）。`viewer` はこのタブで
 * 見ていた人の役割、`now` はいま入っている人の役割。生徒のタブならひらがなの言葉で、練習した生徒の結果は、
 * その人がまた入ると先生に届くことを伝える。先生のタブなら先生向けの言葉で、どうすれば先生のノートに戻れるかを伝える。
 */
export function accountSwitchedNotice(signedIn, { viewer = "student", now = "student" } = {}) {
  if (viewer === "teacher") {
    if (!signedIn) return "別のタブでログアウトしたか、ほかの方が入ったため、先生のノートを閉じました。もう一度ログインしてください。";
    return now === "teacher"
      ? "別のタブでほかの先生として入ったため、この画面もその先生のノートに切り替えました。ご自分のノートに戻るには、ログインし直してください。"
      : "別のタブで生徒として入ったため、この画面もその生徒の手帳に切り替えました。先生のノートに戻るには、ログインし直してください。";
  }
  return signedIn
    ? "ほかの 人が はいったので、いまは その 人の 手帳です。まえの 人の れんしゅうは、その 人が はいりなおすと 先生に とどきます。"
    : "もういちど あいことばで はいってね。れんしゅうは この たんまつに のこっています。";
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
    case "ACCOUNT_MISMATCH":
      return student
        ? "ほかの 人が はいっています。もういちど あいことばで はいってね。"
        : "別の方がログインしています。もう一度ログインしてください。";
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
 * ログインが切れた・つながらない・サーバーの不調・練習した生徒といま入っている生徒が違う（409。送っている間に
 * 入れ替わった）は置く。値が不正（400 など）なものは送り直しても通らないので置かない。409 を捨てると、
 * 練習した生徒の結果が消える（WP-4b の F2）。
 */
export function shouldKeepUnsent(err) {
  if (!(err instanceof ApiError)) return true;
  return err.status === 401 || isAccountMismatch(err) || err.status === 429 || err.status >= 500;
}
