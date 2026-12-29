// お問い合わせフォームの画面（ui/contact.js）を、contact.html の id だけを持つ小さな DOM の上で動かす。
//
// 守っていること: 誤りの欄を示して送らない、送れなかったら書いた内容を消さない、送れたら受付番号と返信先を出す、
// 二度押しで 2 件送らない、クッキーを付けない。

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

const REPO_DIR = path.join(__dirname, "..");
const HTML = fs.readFileSync(path.join(REPO_DIR, "contact.html"), "utf8");
const CONTACT_JS = pathToFileURL(path.join(REPO_DIR, "ui", "contact.js")).href;
let loads = 0;

function element() {
  const listeners = {};
  const attributes = {};
  return {
    value: "", textContent: "", hidden: false, disabled: false, children: [], attributes, focused: 0,
    classList: { toggle() {} },
    append(...items) { this.children.push(...items); },
    addEventListener(type, fn) { listeners[type] = fn; },
    fire: (type) => listeners[type]({ preventDefault() {} }),
    setAttribute(name, value) { attributes[name] = value; },
    removeAttribute(name) { delete attributes[name]; },
    focus() { this.focused += 1; }
  };
}

async function openPage(t, { search = "", respond }) {
  const byId = Object.fromEntries([...HTML.matchAll(/ id="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const el = (id) => {
    assert.ok(byId[id], `contact.html has no #${id}`);
    return byId[id];
  };
  const form = el("contact-form");
  const radios = () => el("contact-topics").children.map((label) => label.children[0]);
  form.querySelector = () => radios()[0];
  form.reset = () => { el("contact-email").value = ""; el("contact-body").value = ""; };
  const requests = [];
  const globals = {
    document: { getElementById: el, createElement: element },
    location: { search },
    FormData: class {
      get(name) {
        if (name === "topic") return radios().find((radio) => radio.checked)?.value ?? null;
        return { email: el("contact-email"), body: el("contact-body"), leave_empty: el("contact-trap") }[name].value;
      }
    },
    fetch: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      return respond();
    }
  };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, name, old); else delete globalThis[name]; });
  }
  loads += 1;
  await import(`${CONTACT_JS}?load=${loads}`);
  return { el, form, radios, requests, submit: () => form.fire("submit") };
}

const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

test("the form points at the wrong field, sends once, and shows the receipt", async (t) => {
  let release;
  const page = await openPage(t, { respond: () => new Promise((resolve) => { release = () => resolve(answer(201, { contact: { id: 12 } })); }) });
  assert.equal(page.form.hidden, false);
  assert.deepEqual(page.radios().map((radio) => [radio.value, radio.checked]), [["usage", false], ["privacy", false], ["other", false]]);

  await page.submit();
  assert.match(page.el("error-topic").textContent, /用件を選んで/);
  page.radios()[0].checked = true;
  await page.submit();
  assert.equal(page.el("error-topic").textContent, "");
  assert.match(page.el("error-email").textContent, /書いてください/);
  assert.equal(page.el("contact-email").attributes["aria-invalid"], "true");
  assert.equal(page.el("contact-email").focused, 1);
  page.el("contact-email").value = "ｐ@example.com";
  await page.submit();
  assert.match(page.el("error-body").textContent, /内容を書いて/);
  assert.equal(page.requests.length, 0);

  page.el("contact-body").value = " 🎹です ";
  page.el("contact-body").fire("input");
  assert.equal(page.el("contact-count").textContent, "3 / 2000");
  const first = page.submit();
  assert.equal(page.el("contact-send").disabled, true);
  await page.submit();
  assert.equal(page.requests.length, 1, "a second press sends nothing");
  release();
  await first;
  const { url, init, body } = page.requests[0];
  assert.equal(url, "./api/v1/contact");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(body, { topic: "usage", email: "p@example.com", body: "🎹です", leave_empty: "" });
  assert.equal(page.form.hidden, true);
  assert.equal(page.el("contact-done").hidden, false);
  assert.equal(page.el("contact-number").textContent, "12");
  assert.equal(page.el("contact-reply-to").textContent, "p@example.com");
});

test("when sending fails, what was written stays and the button works again", async (t) => {
  const replies = [
    () => { throw new TypeError("Failed to fetch"); },
    () => answer(429, { error: { code: "TOO_MANY_REQUESTS", message: "too many attempts", details: {} } }, { "Retry-After": "600" }),
    () => answer(500, { error: { code: "INTERNAL_ERROR", message: "unexpected server error", details: {} } }),
    () => new Response("<html>502</html>", { status: 502 }),
    () => answer(400, { error: { code: "INVALID_REQUEST", message: "email is not valid", details: { field: "email", reason: "invalid" } } })
  ];
  const expected = [/つながりませんでした/, /10 分ほど/, /少し時間をおいて/, /少し時間をおいて/];
  const page = await openPage(t, { search: "?topic=privacy", respond: () => replies.shift()() });
  assert.equal(page.radios()[1].checked, true, "the policy opens the form with its topic");
  page.el("contact-email").value = "p@example.com";
  page.el("contact-body").value = "消えてはいけない文";
  for (const pattern of expected) {
    await page.submit();
    assert.match(page.el("contact-failed").textContent, pattern);
    assert.doesNotMatch(page.el("contact-failed").textContent, /[A-Za-z]{4,}/);
    assert.equal(page.el("contact-body").value, "消えてはいけない文");
    assert.equal(page.el("contact-send").disabled, false);
    assert.equal(page.form.hidden, false);
  }
  await page.submit();
  assert.match(page.el("error-email").textContent, /形を確かめて/);
  assert.equal(page.el("contact-failed").textContent, "");
});
