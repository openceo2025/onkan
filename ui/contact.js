// お問い合わせフォーム（contact.html）の画面。入力の決まりと言葉は ui/contact-rules.js（サーバーと同じもの）。
//
// - ログインの有無に関わらず同じに動く。クッキーは送らない（credentials: "omit"）。だれが入っている端末から
//   送られたかを、問い合わせに結び付けないため。
// - 送れなかったときは、書いた内容を消さない。端末にも残さない（localStorage を使わない）。

import {
  CONTACT_BODY_MAX, CONTACT_TOPICS, checkContact, cleanBody, countChars, fieldErrorText, sendErrorText
} from "./contact-rules.js";

const SEND_TIMEOUT_MS = 15_000;
const FIELDS = ["topic", "email", "body"];

const $ = (id) => document.getElementById(id);
const form = $("contact-form");
const bodyInput = $("contact-body");
const emailInput = $("contact-email");
const button = $("contact-send");

function buildTopics() {
  // プライバシーポリシーからは「?topic=privacy」で開く。知らない値は無視する。
  const wanted = new URLSearchParams(location.search).get("topic");
  for (const { id, label } of CONTACT_TOPICS) {
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "topic";
    input.value = id;
    input.required = true;
    input.checked = id === wanted;
    const text = document.createElement("span");
    text.textContent = label;
    const wrap = document.createElement("label");
    wrap.append(input, text);
    $("contact-topics").append(wrap);
  }
}

function showCount() {
  const count = countChars(cleanBody(bodyInput.value));
  $("contact-count").textContent = `${count} / ${CONTACT_BODY_MAX}`;
  $("contact-count").classList.toggle("over", count > CONTACT_BODY_MAX);
}

function inputFor(field) {
  if (field === "topic") return form.querySelector("input[name=topic]");
  return field === "email" ? emailInput : bodyInput;
}

function clearErrors() {
  for (const field of FIELDS) {
    $(`error-${field}`).textContent = "";
    inputFor(field).removeAttribute("aria-invalid");
  }
  $("contact-failed").textContent = "";
}

function showFieldError(field, reason) {
  $(`error-${field}`).textContent = fieldErrorText(field, reason);
  const input = inputFor(field);
  input.setAttribute("aria-invalid", "true");
  input.focus();
}

async function send(payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch("./api/v1/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "omit",
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const answer = await response.json().catch(() => null);
    if (response.status === 201 && answer?.contact) return { ok: true, id: answer.contact.id };
    return {
      ok: false,
      status: response.status,
      code: answer?.error?.code || "",
      details: answer?.error?.details || {},
      retryAfter: Number(response.headers.get("retry-after")) || 0
    };
  } catch {
    return { ok: false, status: 0 };
  } finally {
    clearTimeout(timer);
  }
}

async function submit(event) {
  event.preventDefault();
  if (button.disabled) return;
  clearErrors();
  const data = new FormData(form);
  const checked = checkContact({ topic: data.get("topic"), email: data.get("email"), body: data.get("body") });
  if (!checked.ok) {
    showFieldError(checked.field, checked.reason);
    return;
  }
  button.disabled = true;
  button.textContent = "送っています…";
  const result = await send({ ...checked.value, leave_empty: String(data.get("leave_empty") || "") });
  button.disabled = false;
  button.textContent = "送る";
  if (result.ok) {
    $("contact-number").textContent = String(result.id);
    $("contact-reply-to").textContent = checked.value.email;
    form.reset();
    form.hidden = true;
    $("contact-done").hidden = false;
    $("contact-done").focus();
    return;
  }
  if (result.status === 400 && FIELDS.includes(result.details.field)) {
    showFieldError(result.details.field, result.details.reason);
    return;
  }
  $("contact-failed").textContent = sendErrorText(result);
}

buildTopics();
showCount();
bodyInput.addEventListener("input", showCount);
form.addEventListener("submit", submit);
form.hidden = false;
