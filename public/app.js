// app.js — runs in the visitor's browser. It never sees the API key; it only
// talks to our own server:
//   POST /api/session  start a chat session (the server keeps auth state)
//   POST /api/chat     send the conversation; Lumina replies, maybe with cards
//   POST /api/verify   the one-time code, straight from the secure form.
//                      It never goes into the chat history, so Lumina never sees it.
//   POST /api/appointment  a slot clicked in the appointment card
//   POST /api/callback     "just call me" clicked in the appointment card (no slot)
//   GET  /api/procedures   the procedure configs (Demo controls)
//   GET  /api/session/:id/events  what the human agent did (polled only while a human has the chat)

const GREETING = "Hi, I'm Lumina, Northlake Bank's virtual assistant. What can I help you with today?";
const QUICK_REPLIES = ["Check my balance", "Mortgage & home equity", "Questions about an account"];

// Hidden messages that tell Lumina what happened in the secure forms.
// (The server's session state is what actually unlocks anything.)
const VERIFIED_NOTE = "(I entered the code in the secure form.)";
const LOCKED_NOTE = "(The secure form says verification is locked.)";
const bookedNote = (label) => `(I booked ${label} in the appointment card.)`;
const CALLBACK_NOTE = "(I chose \"Just call me\" in the appointment card instead of picking a time.)";

const agentSaidNote = (e) => `(${e.agent}, a Northlake specialist, said: ${e.text.slice(0, 3800)})`;
const agentLeftNote = (e) =>
  e.type === "handed_back" ? `(${e.agent} handed the chat back to Lumina.)` : `(${e.agent} closed the live chat.)`;

const POLL_MS = 2000; // how often to check for messages from a human agent

const PERSONAS = [
  ["dana.morgan@example.com", "Homeowner → HELOC / refi"],
  ["sam.rivera@example.com", "Renter, big savings → CD, mortgage pre-qual"],
  ["chris.lee@example.com", "Auto loan, mortgage elsewhere → refi"],
];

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
const eligibilityEl = document.getElementById("eligibility");
const procedureEl = document.getElementById("procedure");
const handoffsEl = document.getElementById("handoffs");
const procDialog = document.getElementById("proc-dialog");
const procListEl = document.getElementById("proc-list");

// ---- Conversation state (all reset by "Start over") ----
let sessionId = null;
let history = []; // the conversation, sent to the server each time
let conversationId = 0; // bumps on Start over so late replies from an old chat are ignored
let lastAuth = null;
let shownActivity = 0; // how many activity lines are already on screen
let live = false; // true while a human agent has the chat
let lastEvent = 0; // the last human agent event we've shown
let sending = false; // a message is on its way to the server
let pollTimer = null;
let lastView = ""; // the Agent view as last drawn while polling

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

// A hidden note about something done in a card. Lumina reacts to it; a human agent
// doesn't need it, because the server updates their context panel.
function sendNote(content) {
  history.push({ role: "user", content });
  if (!live) sendToAgent();
}

async function sendToAgent() {
  const myConversation = conversationId;
  sending = true;
  setInputEnabled(false);
  const typing = live ? el("div") : showTyping(); // a person doesn't answer instantly
  try {
    const data = await postJson("/api/chat", { sessionId, messages: history });
    if (myConversation !== conversationId) return; // visitor clicked Start over meanwhile
    typing.remove();
    if (data.relayed) {
      renderAgentView(data.agent_view);
      return;
    }
    // Lumina answered, so the human has left. Show what they did before the reply.
    if (live) await pollEvents(true);
    if (myConversation !== conversationId) return;
    history.push({ role: "assistant", content: data.reply });
    addBubble(data.reply, "assistant");
    for (const card of data.cards || []) addDataCard(card);
    if (data.otp) addOtpCard(data.otp);
    if (data.appointment) addAppointmentCard(data.appointment);
    if (data.booking) markBooked(data.booking); // booked by telling Lumina instead of clicking
    if (data.callback) markCallback(); // asked Lumina for a call instead of a time
    if (data.escalation === "live") addBubble("Connecting you to a Northlake specialist…", "system");
    else if (data.escalation === "offline") addBubble("Live chat isn't available right now", "system");
    else if (data.escalation) addBubble("Connecting you to a Northlake specialist… (demo)", "system");
    renderAgentView(data.agent_view);
  } catch (err) {
    if (myConversation !== conversationId) return;
    typing.remove();
    history.pop(); // drop the message that failed so the visitor can resend it
    addBubble(`⚠️ ${err.message}`, "error");
  } finally {
    if (myConversation === conversationId) {
      sending = false;
      setInputEnabled(true);
    }
  }
}

// ---------------------------------------------------------------------------
// Live chat with a human agent. The server relays what we send; their replies
// are picked up here. Polling only runs while a human has the chat.
// ---------------------------------------------------------------------------

function startLive() {
  live = true;
  pollLoop();
}

function stopLive() {
  live = false;
  clearTimeout(pollTimer);
}

async function pollLoop() {
  const myConversation = conversationId;
  await pollEvents();
  if (live && myConversation === conversationId) pollTimer = setTimeout(pollLoop, POLL_MS);
}

// answered: Lumina has already replied to the customer's latest message.
async function pollEvents(answered = false) {
  const myConversation = conversationId;
  let res, data;
  try {
    res = await fetch(`/api/session/${sessionId}/events?after=${lastEvent}`);
    data = await res.json();
  } catch {
    return; // connection blip: the next poll tries again
  }
  // While a message is on its way, leave this for the next poll so the history stays in order.
  if (myConversation !== conversationId || !live || (sending && !answered)) return;
  if (!res.ok) {
    stopLive();
    addBubble(`⚠️ ${data.error}`, "error");
    return;
  }

  let handedBack = false;
  for (const event of data.events) {
    if (event.seq <= lastEvent) continue;
    lastEvent = event.seq;
    if (event.type === "message") {
      addAgentBubble(event);
      history.push({ role: "user", content: agentSaidNote(event) });
      continue;
    }
    const text = {
      resolved: `${event.agent} has closed this chat`,
      handed_back: `${event.agent} handed you back to Lumina`,
      closed: "The live chat has ended",
    }[event.type];
    addBubble(text, "system");
    history.push({ role: "user", content: agentLeftNote(event) });
    handedBack = event.type === "handed_back";
  }

  if (data.mode !== "human") stopLive();
  const view = JSON.stringify(data.agent_view);
  if (view !== lastView) renderAgentView(data.agent_view);
  lastView = view;
  if (handedBack && !live && !answered) sendToAgent(); // Lumina picks up where the human left off
}

function addAgentBubble({ agent, text }) {
  const bubble = addBubble("", "human");
  bubble.append(el("div", "human-name", agent), el("div", null, text));
  scrollToBottom();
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
        sendNote(VERIFIED_NOTE);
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
        sendNote(LOCKED_NOTE);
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
// Appointment card: shown after the customer consents to a specialist follow-up.
// ---------------------------------------------------------------------------

function addAppointmentCard({ procedure, specialist, slots }) {
  const card = el("div", "card appt-card");
  card.append(el("div", "card-eyebrow", `📅 Book a call · ${procedure}`));
  const who = el("div", "appt-who");
  who.append(el("div", "appt-avatar", specialist.name.split(" ").map((w) => w[0]).join("")));
  const text = el("div");
  text.append(
    el("div", "card-title", specialist.name),
    el("div", "card-sub", [specialist.title, specialist.credential].filter(Boolean).join(" · "))
  );
  who.append(text);
  card.append(who);

  const list = el("div", "slots");
  for (const slot of slots) {
    const btn = el("button", "slot-btn", slot.label);
    btn.type = "button";
    btn.dataset.slotId = slot.slot_id;
    btn.addEventListener("click", () => pickSlot(card, slot));
    list.append(btn);
  }
  const callBtn = el("button", "link-btn dark callback-btn", "None of these work? Just call me");
  callBtn.type = "button";
  callBtn.addEventListener("click", () => chooseCallback(card));
  list.append(callBtn);
  const status = el("div", "otp-status");
  status.setAttribute("aria-live", "polite");
  card.append(list, status);
  messagesEl.appendChild(card);
  scrollToBottom();
}

async function pickSlot(card, slot) {
  const myConversation = conversationId;
  card.querySelectorAll(".slot-btn, .callback-btn").forEach((b) => (b.disabled = true));
  // Booking also writes the specialist's summary, which takes a few seconds.
  setOtpStatus(card.querySelector(".otp-status"), `Booking ${slot.label}…`, "warn");
  setInputEnabled(false, "Booking your appointment…");
  try {
    const data = await postJson("/api/appointment", { sessionId, slotId: slot.slot_id });
    if (myConversation !== conversationId) return;
    setInputEnabled(true);
    renderAgentView(data.agent_view);
    if (data.status === "booked" || data.status === "already_booked") {
      markBooked(data.appointment);
      if (data.status === "booked") {
        sendNote(bookedNote(slot.label));
      }
    } else {
      setOtpStatus(card.querySelector(".otp-status"), "That time isn't available any more. Ask Lumina for help.", "warn");
    }
  } catch (err) {
    if (myConversation !== conversationId) return;
    setInputEnabled(true);
    setOtpStatus(card.querySelector(".otp-status"), err.message, "error");
    card.querySelectorAll(".slot-btn, .callback-btn").forEach((b) => (b.disabled = false));
  }
}

async function chooseCallback(card) {
  const myConversation = conversationId;
  card.querySelectorAll(".slot-btn, .callback-btn").forEach((b) => (b.disabled = true));
  setOtpStatus(card.querySelector(".otp-status"), "Requesting a call…", "warn");
  setInputEnabled(false, "Requesting a call…");
  try {
    const data = await postJson("/api/callback", { sessionId });
    if (myConversation !== conversationId) return;
    setInputEnabled(true);
    renderAgentView(data.agent_view);
    if (data.status === "callback_requested" || data.status === "callback_already_requested") {
      markCallback();
      if (data.status === "callback_requested") {
        sendNote(CALLBACK_NOTE);
      }
    } else {
      setOtpStatus(card.querySelector(".otp-status"), "Something changed. Ask Lumina for help.", "warn");
    }
  } catch (err) {
    if (myConversation !== conversationId) return;
    setInputEnabled(true);
    setOtpStatus(card.querySelector(".otp-status"), err.message, "error");
    card.querySelectorAll(".slot-btn, .callback-btn").forEach((b) => (b.disabled = false));
  }
}

// The newest appointment card, closed out as a callback request (no time booked).
function markCallback() {
  const card = [...messagesEl.querySelectorAll(".appt-card")].at(-1);
  if (!card) return;
  card.classList.add("done");
  card.querySelectorAll(".slot-btn, .callback-btn").forEach((b) => (b.disabled = true));
  setOtpStatus(card.querySelector(".otp-status"), "✓ A specialist will call you", "ok");
}

// Show the booked slot on the newest appointment card.
function markBooked(appointment) {
  const card = [...messagesEl.querySelectorAll(".appt-card")].at(-1);
  if (!card || !appointment) return;
  card.classList.add("done");
  card.querySelector(".callback-btn")?.setAttribute("disabled", "");
  card.querySelectorAll(".slot-btn").forEach((b) => {
    b.disabled = true;
    b.classList.toggle("picked", b.dataset.slotId === appointment.slot_id);
  });
  setOtpStatus(card.querySelector(".otp-status"), `✓ Confirmed: ${appointment.label}`, "ok");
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
  if (view.human) {
    authEl.append(el("div", "human-line", view.human.agent ? `With human agent: ${view.human.agent}` : "Waiting for a human agent"));
    if (!live) startLive();
  }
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

  renderEligibility(view.eligibility);
  renderProcedure(view.procedure, view.offers);
  renderHandoffs(view.handoffs);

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
  activityEl.scrollTop = activityEl.scrollHeight;
}

function renderEligibility(results) {
  eligibilityEl.replaceChildren();
  if (!results) {
    eligibilityEl.append(el("li", "placeholder", "Checked after verification."));
    return;
  }
  for (const r of results) {
    const li = el("li", `elig-item ${r.eligible ? "yes" : "no"}`);
    const head = el("div", "elig-head");
    head.append(el("span", "elig-icon", r.eligible ? "✓" : "✗"), el("span", "elig-name", r.id));
    li.append(head, el("div", "elig-detail", r.checks.map((c) => c.label).join(" · ")));
    eligibilityEl.append(li);
  }
}

const RUN_STATUS = {
  active: "In progress",
  completed: "Completed",
  completed_no_consent: "Ended: no consent",
  escalated: "Escalated to a person",
  switched: "Stopped",
};
let lastProcedureKey = "";

function renderProcedure(proc, offers) {
  procedureEl.replaceChildren();
  if (offers?.length) {
    const list = el("div", "offers");
    for (const o of offers) list.append(el("span", `offer-chip ${o.outcome}`, `Offer ${o.outcome}: ${o.procedure}`));
    procedureEl.append(list);
  }
  if (!proc) {
    procedureEl.append(el("div", "placeholder", "No procedure running."));
    return;
  }
  const box = el("div", "proc-box");
  const head = el("div", "proc-head");
  head.append(el("span", "proc-name", proc.name), el("span", `proc-status ${proc.status}`, RUN_STATUS[proc.status] || proc.status));
  box.append(head);
  const stepText = proc.step
    ? `${proc.id}: step ${proc.step.number} of ${proc.step.total} (${proc.step.id})`
    : `${proc.id}: ${proc.status === "completed" ? `all ${proc.total} steps done` : "stopped"}`;
  box.append(el("div", "proc-step", stepText));
  const bar = el("div", "proc-bar");
  const done = proc.step ? proc.step.number - 1 : proc.status === "completed" ? proc.total : proc.step?.number ?? 0;
  const fill = el("div", "proc-fill");
  fill.style.width = `${Math.round((done / proc.total) * 100)}%`;
  bar.append(fill);
  box.append(bar);

  const dl = el("dl", "profile");
  const rows = Object.entries(proc.answers);
  if (proc.consent !== null) rows.push(["consent", proc.consent ? "yes" : "no"]);
  if (proc.appointment) rows.push(["appointment", proc.appointment.label]);
  if (proc.callback) rows.push(["appointment", "none, callback requested"]);
  for (const [k, v] of rows) {
    const row = el("div", "profile-row");
    row.append(el("dt", null, k), el("dd", null, v));
    dl.append(row);
  }
  box.append(dl);
  procedureEl.append(box);

  const key = `${proc.id}:${proc.status}:${proc.step?.number}`;
  if (key !== lastProcedureKey) flash(box);
  lastProcedureKey = key;
}

const openJson = new Set(); // handoff cards whose JSON is expanded (by index)
let shownHandoffs = 0;

function renderHandoffs(handoffs) {
  handoffsEl.replaceChildren();
  if (!handoffs?.length) {
    handoffsEl.append(el("div", "placeholder", "No lead or handoff yet."));
    shownHandoffs = 0;
    return;
  }
  handoffs.forEach(({ kind, data, crm }, i) => {
    const card = el("div", `handoff-card ${kind}`);
    if (crm) card.append(crmBadge(crm));
    if (kind === "lead") {
      card.append(el("div", "handoff-type", "Salesforce Lead"));
      card.append(el("div", "handoff-title", `${data.FirstName} ${data.LastName} · ${data.Product_Interest__c}`));
      const callback = data.Status === "Open - Callback Requested";
      card.append(el("div", `lead-status${callback ? " callback" : ""}`, data.Status));
      const meta = [
        `Consent: ${data.Contact_Consent__c ? "yes" : "no"}`,
        data.Appointment__c
          ? `Appointment: ${data.Appointment__c.Label} with ${data.Appointment__c.Specialist}`
          : "Appointment: none (callback requested)",
        data.Preferred_Contact__c && `Contact: ${data.Preferred_Contact__c}`,
      ];
      for (const m of meta.filter(Boolean)) card.append(el("div", "handoff-meta", m));
    } else {
      card.append(el("div", "handoff-type", "Service escalation"));
      card.append(el("div", "handoff-title", `${data.Customer__c} · ${data.Verified__c ? "✓ verified" : "not verified"}`));
      card.append(el("div", "handoff-meta", `Status: ${data.Status}`));
      if (data.Active_Procedure__c) {
        card.append(el("div", "handoff-meta", `Mid-procedure: ${data.Active_Procedure__c.procedure} (at ${data.Active_Procedure__c.step ?? "end"})`));
      }
    }
    card.append(el("div", "handoff-desc", data.Description));

    const toggle = el("button", "link-btn dark", openJson.has(i) ? "Hide JSON" : "View JSON");
    toggle.type = "button";
    const pre = el("pre", "handoff-json", JSON.stringify(data, null, 2));
    pre.hidden = !openJson.has(i);
    toggle.addEventListener("click", () => {
      pre.hidden = !pre.hidden;
      toggle.textContent = pre.hidden ? "View JSON" : "Hide JSON";
      if (pre.hidden) openJson.delete(i);
      else openJson.add(i);
    });
    card.append(toggle, pre);
    handoffsEl.append(card);
    if (i >= shownHandoffs) flash(card);
  });
  shownHandoffs = handoffs.length;
}

// Where the lead/escalation went: synced to the CRM (ID + link) or saved locally.
function crmBadge(crm) {
  const box = el("div", `crm-sync ${crm.status}`);
  if (crm.status === "synced") {
    box.append(el("span", "crm-badge", `✓ Synced to ${crm.system}`), el("span", "crm-id", crm.id));
    const link = el("a", "crm-link", "Open record ↗");
    link.href = crm.url;
    link.target = "_blank";
    link.rel = "noopener";
    box.append(link);
  } else {
    box.append(el("span", "crm-badge", "⚠ CRM sync failed, saved locally"));
    box.title = crm.error || "";
  }
  return box;
}

// ---------------------------------------------------------------------------
// Demo controls
// ---------------------------------------------------------------------------

function renderPersonas() {
  const ul = document.getElementById("personas");
  for (const [email, note] of PERSONAS) {
    const li = el("li");
    const btn = el("button", "persona-email", email);
    btn.type = "button";
    btn.title = "Put this email in the message box";
    btn.addEventListener("click", () => {
      input.value = email;
      input.focus();
    });
    li.append(btn, el("span", "persona-note", note));
    ul.append(li);
  }
}

async function showProcedures() {
  procListEl.replaceChildren(el("div", "placeholder", "Loading…"));
  procDialog.showModal();
  try {
    const res = await fetch("/api/procedures");
    const { procedures } = await res.json();
    procListEl.replaceChildren();
    for (const p of procedures) {
      const item = el("details", "proc-item");
      const summary = el("summary");
      summary.append(el("strong", null, p.id), el("span", null, ` · ${p.name}`));
      const info = el("div", "proc-info");
      info.append(
        el("div", null, `Eligibility: ${p.trigger.eligibility.description}`),
        el("div", null, `Steps: ${p.steps.map((s) => s.id).join(" → ")}`),
        el("div", null, `Handoff: ${p.outcome.handoff_target.name}, ${p.outcome.handoff_target.title}`)
      );
      item.append(summary, info, el("pre", "handoff-json", JSON.stringify(p, null, 2)));
      procListEl.append(item);
    }
  } catch (err) {
    procListEl.replaceChildren(el("div", "placeholder", `Couldn't load procedures: ${err.message}`));
  }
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

// "Start over" / "New session": a brand-new server session (auth, procedure,
// offers and handoffs all start fresh), cleared chat and panel, greeting again.
function newSession() {
  conversationId++;
  stopLive();
  lastEvent = 0;
  lastView = "";
  sending = false;
  sessionId = null;
  history = [];
  lastAuth = null;
  shownActivity = 0;
  lastProcedureKey = "";
  openJson.clear();
  shownHandoffs = 0;
  messagesEl.replaceChildren();
  activityEl.replaceChildren();
  startChat();
}
document.getElementById("start-over").addEventListener("click", newSession);
document.getElementById("new-session").addEventListener("click", newSession);
document.getElementById("show-procedures").addEventListener("click", showProcedures);
document.getElementById("close-procedures").addEventListener("click", () => procDialog.close());

// "Agent view" toggle: show or hide the panel. It stays as set across Start over.
btsCheckbox.addEventListener("change", () => (panelEl.hidden = !btsCheckbox.checked));

renderPersonas();
startChat();
