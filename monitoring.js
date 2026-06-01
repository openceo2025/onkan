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

  function reportClientError(payload) {
    const body = JSON.stringify({
      ...payload,
      href: window.location.href,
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
