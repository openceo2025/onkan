// お問い合わせフォーム（contact.html）の入力の決まりと言葉。
//
// 画面（ui/contact.js）とサーバー（server/server.js が起動時に動的 import する）が同じものを使う。決まりを
// 2 か所に書かない（片方だけ直すと、画面では通るのにサーバーが断る、が起きる）。
// DOM も localStorage も触らない（Node から読み込むため）。

/** 用件。id は DB の contact_messages.topic に残るので変えない（変えるなら移し替えのマイグレーションを書く）。 */
export const CONTACT_TOPICS = [
  { id: "usage", label: "使い方・不具合" },
  { id: "privacy", label: "記録の開示・訂正・削除" },
  { id: "other", label: "その他" }
];

/** 本文の上限。文字（コードポイント）で数える。絵文字は、UTF-16 で 2 単位でも 1 文字。 */
export const CONTACT_BODY_MAX = 2000;

/** メールアドレスの上限（RFC 5321。server/auth.js の EMAIL_MAX_LENGTH と同じことをテストで確かめる）。 */
export const CONTACT_EMAIL_MAX = 254;

// 改行（\n）とタブを除く制御文字と、文字の並びを逆にする書式文字。ログインしていない誰でも送れる文を、
// 運営者が端末（scripts/admin.js contact）で読むので、画面を書き換える命令（ESC など）を残さない。
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function countChars(text) {
  return [...String(text)].length;
}

/** 本文を整える: 改行を \n に揃え、制御文字を除き、前後の空白を落とす。 */
export function cleanBody(value) {
  return String(value).replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, "").trim();
}

// 幅の無い文字。写して貼り付けたメールアドレスに紛れ込み、見た目は正しいのに届かない。
const INVISIBLE_CHARS = /[\u200b-\u200f\u2060\ufeff]/g;

/** 返信先を整える: 日本語入力のままの全角（ａ＠ｂ．ｃ）を半角へ寄せ、見えない文字と前後の空白を落とす。 */
export function cleanEmail(value) {
  return String(value).normalize("NFKC").replace(CONTROL_CHARS, "").replace(INVISIBLE_CHARS, "").trim();
}

// 届くかどうかは送ってみないと分からないので、形だけを見る。「@」が 1 つ、後ろに「.」があり、空白・制御文字・
// 宛先を 2 つに分ける記号（, ; < > など）が無いこと。
export function isEmailShaped(email) {
  return email.length <= CONTACT_EMAIL_MAX
    && /^[^\s@,;:<>()[\]\\"\u0000-\u001f\u007f-\u009f]+@[^\s@,;:<>()[\]\\"\u0000-\u001f\u007f-\u009f]+$/.test(email)
    && /^[^.]+(\.[^.]+)+$/.test(email.slice(email.indexOf("@") + 1));
}

/**
 * 入力を検査する。正しければ { ok: true, value: { topic, email, body } }（整えた値）、誤りなら最初に誤っていた
 * 項目の { ok: false, field, reason }。reason は required / invalid / too_long。画面の並び（用件 → 返信先 → 本文）で見る。
 */
export function checkContact(input) {
  const { topic, email, body } = input || {};
  if (!CONTACT_TOPICS.some((item) => item.id === topic)) return { ok: false, field: "topic", reason: "required" };

  const address = typeof email === "string" ? cleanEmail(email) : "";
  if (!address) return { ok: false, field: "email", reason: "required" };
  if (!isEmailShaped(address)) return { ok: false, field: "email", reason: "invalid" };

  const text = typeof body === "string" ? cleanBody(body) : "";
  if (!text) return { ok: false, field: "body", reason: "required" };
  if (countChars(text) > CONTACT_BODY_MAX) return { ok: false, field: "body", reason: "too_long" };

  return { ok: true, value: { topic, email: address, body: text } };
}

/** 欄の誤りを伝える言葉。 */
export function fieldErrorText(field, reason) {
  if (field === "topic") return "用件を選んでください。";
  if (field === "email") {
    return reason === "required"
      ? "返信先のメールアドレスを書いてください。"
      : "メールアドレスの形を確かめてください（例: name@example.com）。";
  }
  if (field === "body") {
    return reason === "too_long"
      ? `内容は ${CONTACT_BODY_MAX} 文字までです。`
      : "内容を書いてください。";
  }
  return "";
}

/**
 * 送れなかったときの言葉。サーバーの英語の error.message は出さない（AGENTS.md 10 章「画面のログイン」と同じ決まり）。
 * status が 0 なら、サーバーに届いたかどうか分からない（つながらない・時間切れ）。
 */
export function sendErrorText({ status = 0, code = "", retryAfter = 0 } = {}) {
  const kept = "書いた内容は、この画面に残っています。";
  if (status === 429) {
    const minutes = Math.max(1, Math.ceil((Number(retryAfter) || 60) / 60));
    return `いまは続けて受け付けられません。${minutes} 分ほどおいてから、もう一度送ってください。${kept}`;
  }
  if (code === "CONTACT_REJECTED") {
    return `自動の書き込みと見分けられなかったため、送れませんでした。ページを開き直して、もう一度書いてください。開き直す前に、書いた内容を写しておいてください。`;
  }
  if (status === 0) return `つながりませんでした。インターネットの接続を確かめて、もう一度送ってください。${kept}`;
  if (status === 400 || status === 413) return `送れませんでした。書いた内容を確かめてください。${kept}`;
  return `送れませんでした。少し時間をおいて、もう一度送ってください。${kept}`;
}
