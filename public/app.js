// app.js — runs in the visitor's browser. It never sees the API key; it only
// talks to our own server:
//   POST /api/session  start a chat session (the server keeps auth state)
//   POST /api/chat     send the conversation; Lumina replies, maybe with cards
//   POST /api/verify   the one-time code, straight from the secure form.
//                      It never goes into the chat history, so Lumina never sees it.

const GREETING = "Hi, I'm Lumina, Northlake Bank's virtual assistant. What can I help you with today?";
const QUICK_REPLIES = ["Check my balance", "Mortgage & home equity", "Questions about an account"];

// Hidden messages that tell Lumina what happened in the secure code form.
// (The server's verification status is what actually unlocks the account tools.)
const VERIFIED_NOTE = "(I entered the code in the secure form.)";
const LOCKED_NOTE = "(The secure form says verification is locked.)";

const messagesEl = document.getElementById("messages");
const form = document.getElementById("chat-form");
const input = document.getElementById("chat-input");
const sendBtn = document.getElementById("send-btn");
const panelEl = document.getElementById("panel");
const authEl = document.getElementById("auth");
const profileEl = document.getElementById("profile");
const activityEl = document.getElementById("activity");
const securePillEl = document.getElementById("secure-pill");
const btsCheckbox = document.getElementById("bts-checkbox");

// ---- Conversation state (all reset by "Start over") ----
let sessionId = null;
let history = []; // the conversation, sent to the server each time
let conversationId = 0; // bumps on Start over so late replies from an old chat are ignored
let lastAuth = null;
let shownActivity = 0; // how many activity lines are already on screen

// ---------------------------------------------------------------------------
// Small UI helpers
// ---------------------------------------------------------------------------

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// Make an element with a class and text. Text is always inserted as text,
// never as HTML, so nothing typed by anyone can inject HTML into the page.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function addBubble(text, kind) {
  const div = el("div", `bubble ${kind}`, text);
  messagesEl.appendChild(div);
  scrollToBottom();
  return div;
}

function showTyping() {
  const div = el("div", "bubble assistant typing");
  div.innerHTML = "<span></span><span></span><span></span>";
  messagesEl.appendChild(div);
  scrollToBottom();
  return div;
}

function setInputEnabled(enabled, placeholder = "Type a message…") {
  input.disabled = !enabled;
  sendBtn.disabled = !enabled;
  input.placeholder = placeholder;
  if (enabled) input.focus();
}

// Briefly highlight an element with a soft background flash.
function flash(node) {
  node.classList.remove("flash");
  void node.offsetWidth; // restart the animation if it's already running
  node.classList.add("flash");
}

const money = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const dateLabel = (iso) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Request failed");
  return data;
}

// ---------------------------------------------------------------------------
// Opening: greeting and quick replies
// ---------------------------------------------------------------------------

async function startChat() {
  const myConversation = conversationId;
  setInputEnabled(false, "Connecting…");
  try {
    const data = await postJson("/api/session", {});
    if (myConversation !== conversationId) return;
    sessionId = data.sessionId;
    renderAgentView(data.agent_view);
  } catch (err) {
    addBubble(`⚠️ ${err.message}`, "error");
    return;
  }
  // The API needs a user message first, so the greeting sits after a hidden "Hi!".
  history = [
    { role: "user", content: "Hi!" },
    { role: "assistant", content: GREETING },
  ];
  addBubble(GREETING, "assistant");
  showQuickReplies();
  setInputEnabled(true);
}

function showQuickReplies() {
  const wrap = el("div", "quick-replies");
  for (const label of QUICK_REPLIES) {
    const btn = el("button", "quick-reply", label);
    btn.type = "button";
    btn.addEventListener("click", () => sendUserMessage(label));
    wrap.append(btn);
  }
  messagesEl.appendChild(wrap);
  scrollToBottom();
}

function sendUserMessage(text) {
  messagesEl.querySelectorAll(".quick-replies").forEach((n) => n.remove());
  addBubble(text, "user");
  history.push({ role: "user", content: text });
  sendToAgent();
}

// ---------------------------------------------------------------------------
// Talking to Lumina
// ---------------------------------------------------------------------------

async function sendToAgent() {
  const myConversation = conversationId;
  setInputEnabled(false);
  const typing = showTyping();
  try {
    const data = await postJson("/api/chat", { sessionId, messages: history });
    if (myConversation !== conversationId) return; // visitor clicked Start over meanwhile
    typing.remove();
    history.push({ role: "assistant", content: data.reply });
    addBubble(data.reply, "assistant");
    for (const card of data.cards || []) addDataCard(card);
    if (data.otp) addOtpCard(data.otp);
    renderAgentView(data.agent_view);
  } catch (err) {
    if (myConversation !== conversationId) return;
    typing.remove();
    history.pop(); // drop the message that failed so the visitor can resend it
    addBubble(`⚠️ ${err.message}`, "error");
  } finally {
    if (myConversation === conversationId) setInputEnabled(true);
  }
}

// ---------------------------------------------------------------------------
// Secure one-time-code card. The code goes to /api/verify only.
// ---------------------------------------------------------------------------

function addOtpCard({ maskedEmail }) {
  // Only the newest code form is live.
  messagesEl.querySelectorAll(".otp-card form").forEach((f) => disableOtpForm(f));

  const card = el("div", "card otp-card");
  card.append(
    el("div", "card-eyebrow", "🔒 Secure verification"),
    el("div", "card-title", "Enter your 6-digit code"),
    el("div", "card-sub", `We sent a one-time code to ${maskedEmail}. It stays between you and the bank; Lumina never sees it.`)
  );

  const otpForm = el("form", "otp-form");
  const code = el("input", "otp-input");
  Object.assign(code, {
    type: "text",
    inputMode: "numeric",
    autocomplete: "one-time-code",
    maxLength: 6,
    placeholder: "••••••",
    required: true,
  });
  code.setAttribute("aria-label", "6-digit verification code");
  code.pattern = "\\d{6}";
  const btn = el("button", "primary-btn", "Verify");
  btn.type = "submit";
  const status = el("div", "otp-status");
  status.setAttribute("aria-live", "polite");
  otpForm.append(code, btn);
  card.append(otpForm, status);

  code.addEventListener("input", () => {
    code.value = code.value.replace(/\D/g, "").slice(0, 6);
    status.textContent = "";
    status.className = "otp-status";
  });

  otpForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!/^\d{6}$/.test(code.value)) {
      setOtpStatus(status, "Please enter all 6 digits.", "warn");
      return;
    }
    const myConversation = conversationId;
    btn.disabled = true;
    try {
      const data = await postJson("/api/verify", { sessionId, code: code.value });
      if (myConversation !== conversationId) return;
      code.value = "";
      renderAgentView(data.agent_view);
      if (data.status === "verified") {
        disableOtpForm(otpForm);
        setOtpStatus(status, "✓ Verified", "ok");
        card.classList.add("done");
        history.push({ role: "user", content: VERIFIED_NOTE });
        sendToAgent();
      } else if (data.status === "invalid") {
        const left = data.attemptsLeft;
        setOtpStatus(status, `That code didn't match. ${left} attempt${left === 1 ? "" : "s"} left.`, "warn");
        btn.disabled = false;
        code.focus();
      } else if (data.status === "locked") {
        disableOtpForm(otpForm);
        setOtpStatus(
          status,
          "Too many incorrect codes. For your security, verification is locked for this chat. A Northlake team member can help verify you another way.",
          "error"
        );
        history.push({ role: "user", content: LOCKED_NOTE });
        sendToAgent();
      } else {
        disableOtpForm(otpForm);
        setOtpStatus(status, "This code has expired. Ask Lumina to send a new one.", "warn");
      }
    } catch (err) {
      setOtpStatus(status, err.message, "error");
      btn.disabled = false;
    }
  });

  messagesEl.appendChild(card);
  scrollToBottom();
  code.focus();
}

function disableOtpForm(otpForm) {
  otpForm.querySelectorAll("input, button").forEach((n) => (n.disabled = true));
}

function setOtpStatus(node, text, kind) {
  node.textContent = text;
  node.className = `otp-status ${kind}`;
}

// ---------------------------------------------------------------------------
// Data connector cards. All values come from the bank's records (via the
// server), never from Lumina's text. Only the last 4 digits are ever shown.
// ---------------------------------------------------------------------------

function cardRow(label, value, sub) {
  const row = el("div", "acct-row");
  const left = el("div", "acct-left");
  left.append(el("div", "acct-name", label));
  if (sub) left.append(el("div", "acct-sub", sub));
  row.append(left, el("div", "acct-value", value));
  return row;
}

function statusBadge(text) {
  const ok = /current/i.test(text);
  return el("span", ok ? "badge in" : "badge out", text);
}

function addDataCard(card) {
  const node = el("div", "card data-card");
  if (card.kind === "accounts") {
    node.append(el("div", "card-eyebrow", "Northlake Bank · Deposit accounts"));
    for (const a of card.accounts) node.append(cardRow(a.name, money(a.balance), `•• ${a.last4}`));
    const total = card.accounts.reduce((s, a) => s + a.balance, 0);
    node.append(cardRow("Total", money(total)));
    node.lastChild.classList.add("total");
  } else if (card.kind === "lending") {
    node.append(el("div", "card-eyebrow", "Northlake Bank · Lending"));
    node.append(el("div", "card-section", "Mortgage"));
    const m = card.mortgage;
    if (m.status === "active_northlake") {
      const d = m.details;
      node.append(cardRow(d.product, money(d.balance), `•• ${d.last4} · balance`));
      node.append(cardRow("Estimated home value", money(d.estimatedHomeValue)));
      const pay = cardRow("Monthly payment", money(d.monthlyPayment), `Next due ${dateLabel(d.nextPaymentDue)}`);
      pay.querySelector(".acct-name").append(" ", statusBadge(d.paymentStatus));
      node.append(pay);
    } else if (m.status === "other_lender") {
      node.append(el("div", "card-note", "Held with another lender, so not serviced by Northlake."));
    } else {
      node.append(el("div", "card-note", "No mortgage on file."));
    }

    node.append(el("div", "card-section", "Loans"));
    if (card.loans.length === 0) node.append(el("div", "card-note", "No loans with Northlake."));
    for (const l of card.loans) {
      node.append(cardRow(l.name, money(l.balance), `•• ${l.last4} · balance`));
      node.append(cardRow("Payments made", `${l.paymentsMade} of ${l.termMonths}`, `${l.paymentsRemaining} remaining`));
      const pay = cardRow("Monthly payment", money(l.monthlyPayment), `Next due ${dateLabel(l.nextPaymentDue)}`);
      pay.querySelector(".acct-name").append(" ", statusBadge(l.paymentStatus));
      node.append(pay);
    }
  } else {
    return;
  }
  messagesEl.appendChild(node);
  scrollToBottom();
}

// ---------------------------------------------------------------------------
// Agent view panel: built entirely from server-side state (agent_view).
// ---------------------------------------------------------------------------

const AUTH_LABELS = {
  anonymous: ["Anonymous visitor", "Can answer FAQs. No account access.", "anon"],
  pending: ["Verification pending", "One-time code sent. Waiting for the customer.", "pending"],
  verified: ["Verified", "Identity confirmed by one-time code. Data connectors enabled.", "verified"],
  locked: ["Verification locked", "3 failed attempts. Data connectors stay disabled.", "locked"],
};

function renderAgentView(view) {
  if (!view) return;

  // Identity
  const [title, sub, kind] = AUTH_LABELS[view.auth] || AUTH_LABELS.anonymous;
  authEl.replaceChildren();
  const badge = el("div", `auth-badge ${kind}`);
  badge.append(el("span", "auth-dot"), el("span", null, view.auth === "verified" ? `Verified: ${view.name}` : title));
  authEl.append(badge, el("div", "auth-sub", sub));
  securePillEl.hidden = view.auth !== "verified";
  if (lastAuth !== null && lastAuth !== view.auth) flash(authEl.parentElement);

  // Profile
  profileEl.replaceChildren();
  if (view.profile) {
    const p = view.profile;
    for (const [label, value] of [
      ["Name", p.name],
      ["Email", p.email],
      ["Customer since", p.customerSince],
      ["Products", p.products],
      ["Mortgage", p.mortgage],
    ]) {
      const row = el("div", "profile-row");
      row.append(el("dt", null, label), el("dd", null, value));
      profileEl.append(row);
    }
    if (lastAuth !== "verified" && view.auth === "verified") flash(profileEl.parentElement);
  } else {
    profileEl.append(el("div", "placeholder", "Available after identity verification."));
  }
  lastAuth = view.auth;

  // Activity: redraw, flashing the lines that are new since last time.
  activityEl.replaceChildren();
  view.activity.forEach((item, i) => {
    const li = el("li", `activity-item ${item.status}`);
    const icon = { ok: "✓", fail: "✗", blocked: "⛔", info: "•" }[item.status] || "•";
    li.append(
      el("span", "activity-time", new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })),
      el("span", "activity-label", item.label),
      el("span", "activity-icon", icon)
    );
    activityEl.append(li);
    if (i >= shownActivity) flash(li);
  });
  shownActivity = view.activity.length;
  activityEl.parentElement.scrollTop = activityEl.parentElement.scrollHeight;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

form.addEventListener("submit", (event) => {
  event.preventDefault(); // stop the page from reloading
  const text = input.value.trim();
  if (!text || !sessionId) return;
  input.value = "";
  sendUserMessage(text);
});

// "Start over": new server session, clear everything, greet again.
document.getElementById("start-over").addEventListener("click", () => {
  conversationId++;
  sessionId = null;
  history = [];
  lastAuth = null;
  shownActivity = 0;
  messagesEl.replaceChildren();
  activityEl.replaceChildren();
  startChat();
});

// "Agent view" toggle: show or hide the panel. It stays as set across Start over.
btsCheckbox.addEventListener("change", () => (panelEl.hidden = !btsCheckbox.checked));

startChat();
