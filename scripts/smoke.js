#!/usr/bin/env node
// 公開先へ向けて流す、書き込みをしない検査（WP-5）。
//
//   node scripts/smoke.js https://<ドメイン>                本番（production）として確かめる
//   node scripts/smoke.js https://<ドメイン> --env staging   staging として確かめる
//
// 確かめること
//   1. health が 200 で、DB に届き（db: ok）、env が期待どおり。
//   2. 画面が使うファイル（鍵盤の音とフォントを含む）が 200、配ってはならないもの・開発用の画面（/pitch-lab/、
//      /legacy/original/）・閉じた API・デモログインが 200 でない（閉じた API とデモログインは 404）。
//   3. どの応答にも CSP・nosniff・Referrer-Policy・Permissions-Policy・HSTS（と、βの間は X-Robots-Tag）が付き、
//      静的ファイルに ETag と Cache-Control が付き、同じ ETag で聞き直すと 304。
//   4. https の URL なら、http で開くと https へ転送される（nginx の設定）。
//
// 一覧は scripts/server-checklist.js にあり、手元でサーバーを起動して確かめる scripts/verify_server.js と同じ
// ものを読む。データを書かない: POST は閉じた経路（404）と、断られるはずのデモログインにだけ送る。
// 終了コードは 0（全部合格）、1（失敗あり）、2（使い方の誤り）。

const checklist = require("./server-checklist");

function createChecker(log) {
  const failures = [];
  let checks = 0;
  return {
    check(ok, description, detail = "") {
      checks += 1;
      if (ok) return;
      const line = detail ? `${description} — ${detail}` : description;
      failures.push(line);
      log(`  FAIL ${line}`);
    },
    result: () => ({ checks, failures })
  };
}

// base は https://<ドメイン> のような origin。expectEnv は health の env と比べる値。
async function runSmoke(base, { expectEnv = "production", log = console.log, checkHttpRedirect = true } = {}) {
  const origin = new URL(base).origin;
  const { check, result } = createChecker(log);
  const get = (route, init = {}) => fetch(`${origin}${route}`, { redirect: "manual", ...init });

  log(`smoke: ${origin}（${expectEnv}）`);

  // 1. health
  let health = null;
  try {
    const response = await get("/api/v1/health");
    health = response.status === 200 ? await response.json() : null;
    check(response.status === 200, "health は 200", `実際は ${response.status}`);
  } catch (err) {
    check(false, "health に届く", err instanceof Error ? err.message : String(err));
    return result();
  }
  check(health?.status === "ok", "health の status は ok", `実際は ${health?.status}`);
  check(health?.db === "ok", "health の db は ok（DB に届く）", `実際は ${health?.db}`);
  check(health?.env === expectEnv, `health の env は ${expectEnv}`, `実際は ${health?.env}`);
  for (const flag of ["demo_login", "legacy_game_api", "legacy_app", "rhythm_arcade"]) {
    check(health?.features?.[flag] === false, `features.${flag} は false`, `実際は ${health?.features?.[flag]}`);
  }

  // 2. 配るもの・配らないもの・閉じた API
  for (const route of checklist.MUST_SERVE) {
    const response = await get(route);
    check(response.status === 200, `GET ${route} は 200`, `実際は ${response.status}`);
    const expectedBytes = checklist.FONT_BYTES[route];
    if (expectedBytes !== undefined && response.status === 200) {
      const bytes = (await response.arrayBuffer()).byteLength;
      check(bytes === expectedBytes, `${route} は ${expectedBytes} バイト`, `実際は ${bytes}`);
    } else {
      await response.arrayBuffer().catch(() => null);
    }
  }
  for (const route of checklist.MUST_NOT_SERVE) {
    const response = await get(route);
    await response.arrayBuffer().catch(() => null);
    // 3xx も通さない。閉じた場所への転送は、そこに何かがあると教える。
    check(response.status >= 400, `GET ${route} は配らない`, `実際は ${response.status}`);
  }
  for (const [method, route, body] of [...checklist.CLOSED_API, ...checklist.CLOSED_DEMO_LOGIN]) {
    const response = await get(route, {
      method,
      headers: { "Content-Type": "application/json", Origin: origin },
      body: body ? JSON.stringify(body) : undefined
    });
    await response.arrayBuffer().catch(() => null);
    const label = `${method} ${route}${body?.role ? `（${body.role}）` : ""}`;
    check(response.status === 404, `${label} は 404`, `実際は ${response.status}`);
    const setCookie = response.headers.getSetCookie?.() || [];
    check(setCookie.length === 0, `${label} はクッキーを出さない`);
  }

  // 3. 応答ヘッダー
  for (const route of checklist.HEADER_ROUTES) {
    const response = await get(route);
    await response.arrayBuffer().catch(() => null);
    for (const [name, expected] of checklist.REQUIRED_HEADERS) {
      const value = response.headers.get(name) || "";
      check(value.includes(expected), `GET ${route} の ${name} に「${expected}」`, value ? `実際は ${value}` : "無い");
    }
    if (health?.features?.noindex) {
      const [name, expected] = checklist.NOINDEX_HEADER;
      check((response.headers.get(name) || "").includes(expected), `GET ${route} の ${name} は ${expected}（βの間）`);
    }
    check(!response.headers.get("content-security-policy-report-only"), `GET ${route} の CSP は Report-Only でない`);
  }
  for (const [route, expected] of checklist.CACHE_EXPECTATIONS) {
    const response = await get(route);
    await response.arrayBuffer().catch(() => null);
    const cacheControl = response.headers.get("cache-control") || "";
    const etag = response.headers.get("etag");
    check(cacheControl.includes(expected), `GET ${route} の Cache-Control に「${expected}」`, `実際は ${cacheControl}`);
    check(Boolean(etag), `GET ${route} に ETag`);
    if (etag) {
      const again = await get(route, { headers: { "If-None-Match": etag } });
      await again.arrayBuffer().catch(() => null);
      check(again.status === 304, `GET ${route} を同じ ETag で聞き直すと 304`, `実際は ${again.status}`);
    }
  }
  const api = await get("/api/v1/health");
  await api.arrayBuffer().catch(() => null);
  check((api.headers.get("cache-control") || "").includes("no-store"), "API の応答は Cache-Control: no-store");

  // 4. http → https
  if (checkHttpRedirect && origin.startsWith("https://")) {
    const httpOrigin = origin.replace(/^https:/, "http:");
    try {
      const response = await fetch(`${httpOrigin}/`, { redirect: "manual" });
      const location = response.headers.get("location") || "";
      check(
        [301, 302, 307, 308].includes(response.status) && location.startsWith(`${origin}/`),
        "http で開くと https へ転送される",
        `実際は ${response.status} ${location}`
      );
    } catch (err) {
      check(false, "http で開くと https へ転送される", err instanceof Error ? err.message : String(err));
    }
  }

  return result();
}

function usage() {
  return "使い方: node scripts/smoke.js https://<ドメイン> [--env production|staging] [--no-http-redirect]";
}

async function main(argv) {
  const args = [...argv];
  let expectEnv = "production";
  let checkHttpRedirect = true;
  let base = null;
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--env") {
      expectEnv = args.shift();
      if (!["production", "staging", "development"].includes(expectEnv)) {
        console.error(usage());
        return 2;
      }
    } else if (arg === "--no-http-redirect") {
      checkHttpRedirect = false;
    } else if (!base && /^https?:\/\//.test(arg)) {
      base = arg;
    } else {
      console.error(usage());
      return 2;
    }
  }
  if (!base) {
    console.error(usage());
    return 2;
  }
  const { checks, failures } = await runSmoke(base, { expectEnv, checkHttpRedirect });
  if (failures.length > 0) {
    console.log(`\n${checks} 件中 ${failures.length} 件が失敗`);
    return 1;
  }
  console.log(`\n${checks} 件すべて合格`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}

module.exports = { runSmoke };
