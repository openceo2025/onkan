(function () {
  const DEVICE_KEY = "onkan_device_id";

  function getDeviceId() {
    let value = localStorage.getItem(DEVICE_KEY);
    if (!value) {
      value = `dev_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_KEY, value);
    }
    return value;
  }

  // 送る URL から # 以降を落とす。参加リンク（#j=<コード>）や設定用リンク（#setup=<トークン>）を
  // 開いた直後にエラーが起きると、コードがそのままエラー報告に残るため。app.js も読んだ直後に
  // アドレスから消すが、それより前に起きたエラーもあるので、ここでも必ず落とす（二重の守り）。
  function pageHref() {
    const href = String(window.location.href || "");
    const i = href.indexOf("#");
    return i < 0 ? href : href.slice(0, i);
  }

  function reportClientError(payload) {
    const body = JSON.stringify({
      ...payload,
      href: pageHref(),
      user_agent: navigator.userAgent
    });

    if (navigator.sendBeacon) {
      const blob = new Blob([body], { type: "application/json" });
      navigator.sendBeacon("/api/v1/client-errors", blob);
      return;
    }

    fetch("/api/v1/client-errors", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Device-Id": getDeviceId()
      },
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
      message: event.reason ? String(event.reason) : "unknown"
    });
  });
})();
