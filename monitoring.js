(function () {
  // 以前の版は端末を見分ける ID を作って送っていた。いまは作らず送らず、残っているものは消す
  // （プライバシーポリシー 1 章。WP-5 の確認の D1）。
  try {
    localStorage.removeItem("onkan_device_id");
  } catch {
    // 端末の保存領域を使えないブラウザでは、残ってもいない。
  }

  // 送る URL から # 以降を落とす。参加リンク（#j=<コード>）や設定用リンク（#setup=<トークン>）を
  // 開いた直後にエラーが起きると、コードがそのままエラー報告に残るため。app.js も読んだ直後に
  // アドレスから消すが、それより前に起きたエラーもあるので、ここでも必ず落とす（二重の守り）。
  function pageHref() {
    const href = String(window.location.href || "");
    const i = href.indexOf("#");
    return i < 0 ? href : href.slice(0, i);
  }

  // サーバーはエラー報告を 1 件 8KB（バイト）までしか受けない（WP-5）。長い文字列は切ってから送る。
  // 日本語（UTF-8 で 1 文字 3 バイト）でも収まる長さで切り、最後に JSON にした後のバイト数を確かめる。
  // 制御文字は JSON では 1 文字が 6 バイト（\u0000 の形）になるので、文字数だけでは守れない。
  const MAX_BYTES = 8 * 1024;
  const MESSAGE_CHARS = 1200;
  const FIELD_CHARS = 300;
  function clip(value, max) {
    const text = value === undefined || value === null ? value : String(value);
    return typeof text === "string" && text.length > max ? `${text.slice(0, max)}…` : text;
  }

  function buildBody(payload, scale) {
    const clipped = {};
    for (const [key, value] of Object.entries(payload)) {
      clipped[key] = typeof value === "string" ? clip(value, Math.floor((key === "message" ? MESSAGE_CHARS : FIELD_CHARS) * scale)) : value;
    }
    return JSON.stringify({
      ...clipped,
      href: clip(pageHref(), Math.floor(1000 * scale)),
      user_agent: clip(navigator.userAgent, Math.floor(400 * scale))
    });
  }

  // 投げられたものは何でもありうる。String() が例外を投げるもの（Object.create(null) など）でも報告を落とさない。
  function reasonText(reason) {
    if (!reason) return "unknown";
    try {
      return String(reason);
    } catch {
      return "unprintable reason";
    }
  }

  function reportClientError(payload) {
    let scale = 1;
    let body = buildBody(payload, scale);
    while (new Blob([body]).size > MAX_BYTES && scale > 0.01) {
      scale /= 2;
      body = buildBody(payload, scale);
    }

    if (navigator.sendBeacon) {
      const blob = new Blob([body], { type: "application/json" });
      navigator.sendBeacon("/api/v1/client-errors", blob);
      return;
    }

    fetch("/api/v1/client-errors", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true
    }).catch(() => {
      // ignore monitoring transport errors
    });
  }

  window.addEventListener("error", (event) => {
    reportClientError({
      type: "window_error",
      message: event.message,
      filename: event.filename,
      line: event.lineno,
      column: event.colno
    });
  });

  window.addEventListener("unhandledrejection", (event) => {
    reportClientError({
      type: "unhandled_rejection",
      message: reasonText(event.reason)
    });
  });
})();
