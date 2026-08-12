/**
 * pitch-lab/index.html を実際に読み、その id 集合だけを持つ最小 DOM を作る。
 *
 * ここは jsdom の代わりではなく、次の 2 点だけを保証するための足場である。
 * - app.js が参照する id が index.html に実在する。
 * - マイク開始から出題前進までを、表示 FPS から切り離して駆動できる。
 */
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const LAB_HTML = path.join(ROOT, "pitch-lab", "index.html");

function parseSelectValue(html, id) {
  const block = new RegExp(`<select[^>]*id="${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html);
  if (!block) return "";
  const options = [...block[1].matchAll(/<option value="([^"]*)"([^>]*)>/g)];
  if (!options.length) return "";
  const selected = options.find((option) => /\bselected\b/.test(option[2]));
  return (selected || options[0])[1];
}

function parseTag(html, id) {
  const match = new RegExp(`<(\\w+)[^>]*id="${id}"([^>]*)>`).exec(html);
  return match ? { tag: match[1].toUpperCase(), attrs: match[2] } : { tag: "DIV", attrs: "" };
}

function createContext2d() {
  const noop = () => {};
  return {
    save: noop,
    restore: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    stroke: noop,
    fill: noop,
    fillRect: noop,
    clearRect: noop,
    fillText: noop,
    createLinearGradient: () => ({ addColorStop: noop })
  };
}

function createElement(tag, id, html) {
  const listeners = new Map();
  const element = {
    id: id || "",
    tagName: tag,
    textContent: "",
    innerHTML: "",
    className: "",
    hidden: false,
    disabled: false,
    checked: false,
    value: "",
    width: 640,
    height: 120,
    style: {},
    children: [],
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(handler);
      if (index !== -1) list.splice(index, 1);
    },
    dispatch(type, event = {}) {
      for (const handler of listeners.get(type) || []) handler({ target: element, ...event });
    },
    click() {
      element.dispatch("click", { type: "click" });
    },
    setAttribute(name, val) {
      element[name] = val;
    },
    getAttribute(name) {
      return element[name];
    },
    appendChild(child) {
      element.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = element.children.indexOf(child);
      if (index !== -1) element.children.splice(index, 1);
      return child;
    },
    getContext: () => createContext2d()
  };

  if (html && id) {
    const { attrs } = parseTag(html, id);
    element.disabled = /\bdisabled\b/.test(attrs);
    element.hidden = /\bhidden\b/.test(attrs);
    if (tag === "SELECT") element.value = parseSelectValue(html, id);
    if (tag === "INPUT") {
      element.checked = /\bchecked\b/.test(attrs);
      const value = /value="([^"]*)"/.exec(attrs);
      element.value = value ? value[1] : "";
    }
  }
  return element;
}

/**
 * index.html に実在する id だけを引ける document を返す。
 * 未知の id は null になるので、app.js の参照漏れがそのまま失敗になる。
 */
function createLabDocument() {
  const html = fs.readFileSync(LAB_HTML, "utf8");
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]);
  const elements = new Map();
  for (const id of ids) {
    const { tag } = parseTag(html, id);
    elements.set(id, createElement(tag, id, html));
  }

  const documentListeners = new Map();
  const body = createElement("BODY", "", null);
  const requestedIds = [];

  const document = {
    readyState: "complete",
    body,
    getElementById(id) {
      requestedIds.push(id);
      return elements.get(id) || null;
    },
    createElement(tag) {
      return createElement(String(tag).toUpperCase(), "", null);
    },
    addEventListener(type, handler) {
      if (!documentListeners.has(type)) documentListeners.set(type, []);
      documentListeners.get(type).push(handler);
    },
    dispatch(type, event = {}) {
      for (const handler of documentListeners.get(type) || []) handler({ target: body, ...event });
    }
  };

  return { document, elements, requestedIds, scriptSources: [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]) };
}

module.exports = { createLabDocument, createContext2d };
