// テストからサーバーを呼ぶための小さな道具（WP-3a）。
//
// - Node の fetch はクッキーを持ち回らない。Set-Cookie を受けて、次のリクエストへ付ける。
// - Node の fetch は Origin も Sec-Fetch-Site も付けない。ブラウザは状態を変えるリクエストに Origin を
//   付けるので、既定で Origin を付ける。付けないリクエストは { origin: null } で送る。
// - 本文は JSON にして Content-Type: application/json を付ける。別の形を送るときは rawBody と headers。

function parseSetCookie(line) {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  const attrs = {};
  for (const attribute of attributes) {
    const [key, ...rest] = attribute.trim().split("=");
    attrs[key.toLowerCase()] = rest.length ? rest.join("=") : true;
  }
  return { name, value, attrs };
}

function createHttpSession(base, { origin = base } = {}) {
  const jar = new Map();

  async function request(method, route, { body, rawBody, headers = {}, origin: requestOrigin = origin, cookies = true } = {}) {
    const sent = { ...headers };
    if (requestOrigin) sent.Origin = requestOrigin;
    if (cookies && jar.size > 0 && !("Cookie" in sent)) {
      sent.Cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    }
    let payload = rawBody;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      if (!Object.keys(sent).some((key) => key.toLowerCase() === "content-type")) sent["Content-Type"] = "application/json";
    }
    const response = await fetch(`${base}${route}`, { method, headers: sent, body: payload, redirect: "manual" });
    const setCookies = response.headers.getSetCookie();
    for (const line of setCookies) {
      const { name, value, attrs } = parseSetCookie(line);
      if (attrs["max-age"] !== undefined && Number(attrs["max-age"]) <= 0) jar.delete(name);
      else jar.set(name, value);
    }
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, body: json, text, setCookies };
  }

  return {
    base,
    request,
    get: (route, options) => request("GET", route, options),
    post: (route, body, options) => request("POST", route, { ...options, body }),
    patch: (route, body, options) => request("PATCH", route, { ...options, body }),
    // 名前を言わなければセッションのクッキー（HTTPS では __Host-onkan_sid、development の HTTP では onkan_sid）。
    cookie: (name) => (name ? jar.get(name) : jar.get("__Host-onkan_sid") ?? jar.get("onkan_sid")),
    setCookie: (name, value) => jar.set(name, value),
    clearCookies: () => jar.clear()
  };
}

module.exports = {
  createHttpSession,
  parseSetCookie
};
