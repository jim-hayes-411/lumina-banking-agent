// server.js — the back end. Runs on your computer, never in the browser.
// It does four jobs:
//   1. Serves the chat web page (the files in /public)
//   2. Handles POST /api/chat: runs the conversation with Claude (including any
//      tool calls) and returns { reply, cards, otp, appointment, booking,
//      callback, escalation, agent_view } to the browser
//   3. Owns identity verification. Each chat has a server-side session; the
//      one-time code goes straight to POST /api/verify (never through Claude),
//      and the account tools refuse unless that session is verified.
//   4. Runs procedures (config files in /procedures): eligibility is computed
//      here from customer records, the server tracks the current step, and a
//      completed procedure with consent becomes a Salesforce-style lead.
// With WORKSPACE_URL set, an escalated chat goes to a human in the Agent Workspace
// and this server relays messages both ways instead of calling Claude.

import "dotenv/config"; // loads variables from .env into process.env
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  searchKnowledge,
  findCustomerByEmail,
  getCustomer,
  maskEmail,
  firstName,
  accountSummary,
  lendingStatus,
  profileSummary,
} from "./bank-data.js";
import {
  procedures,
  getProcedure,
  checkEligibility,
  checkAll,
  newRun,
  currentStep,
  describeStep,
  makeSlots,
  buildLead,
  formatTranscript,
  transcriptMessages,
} from "./procedures.js";
import { adapter as crm, syncLead, syncCase, closeCase } from "./crm/index.js";
import * as workspace from "./workspace-connector.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.join(here, "agents");
const PORT = process.env.PORT || 3001;
const MODEL = "claude-sonnet-5-5";
const AGENT = "lumina"; // agents/lumina.md
const MAX_TOOL_ROUNDS = 8; // safety limit on back-and-forth tool calls per message
const MAX_OTP_ATTEMPTS = 3; // wrong codes before verification locks
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // forget sessions idle for 2 hours
// Chats with a human agent run longer, so allow more history when the workspace is on.
const MAX_HISTORY = workspace.enabled ? 400 : 120;
const BODY_LIMIT = workspace.enabled ? "1mb" : "100kb";
const DEFAULT_SKILL = "banking.service"; // "talk to a person" with no procedure running

if (!process.env.ANTHROPIC_API_KEY) {
  console.error("Missing ANTHROPIC_API_KEY. Copy .env.example to .env and add your key.");
  process.exit(1);
}

// The SDK reads ANTHROPIC_API_KEY from the environment automatically.
const client = new Anthropic();

// ---------------------------------------------------------------------------
// Sessions: in memory, keyed by a random id the server hands out.
//   auth: "anonymous" → "pending" (code sent) → "verified" | "locked"
// ---------------------------------------------------------------------------
const sessions = new Map();

function newSession() {
  const id = crypto.randomUUID();
  const session = {
    id,
    auth: "anonymous",
    pendingCustomerId: null, // whose code we "sent"
    customerId: null, // set only by a successful /api/verify
    failedAttempts: 0,
    eligibility: null, // results of every procedure's eligibility rule, run at verification
    run: null, // the active (or last) procedure run
    offerSurfaced: null, // the one proactive offer this session may make (procedure id)
    offers: [], // { procedure, name, outcome: made | accepted | declined, at }
    declined: new Set(), // procedures the customer said no to
    handoffs: [], // leads and escalations created
    history: [], // last conversation the browser sent, for transcripts
    activity: [], // the Agent view's activity log
    counted: false, // reported to the agent workspace as a bot conversation
    mode: "bot", // "human" while a person in the agent workspace has the chat
    human: null, // { id: workspace escalation id, agent: name or null while waiting }
    lastHuman: null, // the last finished human chat: { id, agent, outcome, note }
    events: [], // what the human agent did, for the chat page to pick up
    lastSeen: Date.now(),
  };
  sessions.set(id, session);
  return session;
}

function getSession(id) {
  const session = typeof id === "string" ? sessions.get(id) : null;
  if (session) session.lastSeen = Date.now();
  return session || null;
}

setInterval(() => {
  const cutoff = Date.now() - SESSION_IDLE_MS;
  for (const [id, s] of sessions) if (s.lastSeen < cutoff) sessions.delete(id);
}, 10 * 60 * 1000).unref();

// Add a line to the session's activity log. status: ok | fail | blocked | info
function logActivity(session, kind, label, status) {
  session.activity.push({ at: new Date().toISOString(), kind, label, status });
  if (session.activity.length > 300) session.activity.shift();
}

function logOffer(session, procedure, outcome) {
  session.offers.push({ procedure: procedure.id, name: procedure.name, outcome, at: new Date().toISOString() });
  const label = { made: "Offer made", accepted: "Offer accepted", declined: "Offer declined" }[outcome];
  logActivity(session, "offer", `${label}: ${procedure.name}`, outcome === "declined" ? "fail" : "ok");
}

// Everything the Agent view panel shows, built from server-side state only.
function agentView(session) {
  const customer = session.customerId ? getCustomer(session.customerId) : null;
  let procedure = null;
  if (session.run) {
    const p = getProcedure(session.run.id);
    const step = currentStep(session.run);
    procedure = {
      id: p.id,
      name: p.name,
      status: session.run.status,
      step: step && session.run.status === "active" ? { id: step.id, number: step.number, total: step.total } : null,
      total: p.steps.length,
      answers: session.run.answers,
      consent: session.run.consent,
      appointment: session.run.appointment,
      callback: session.run.callback,
    };
  }
  return {
    auth: session.auth,
    name: customer?.name ?? null,
    profile: customer ? profileSummary(customer) : null,
    eligibility: session.eligibility,
    procedure,
    offers: session.offers,
    handoffs: session.handoffs,
    activity: session.activity,
    human: session.human && { agent: session.human.agent },
  };
}

// The Agent view as generic sections, which is what the agent workspace draws.
const AUTH_STATUS = { anonymous: "Not verified", pending: "Code sent, not verified yet", verified: "Verified", locked: "Locked (too many wrong codes)" };

function contextSections(session) {
  const view = agentView(session);
  const sections = [];
  const add = (title, type, data) => sections.push({ title, type, data });

  add("Identity", "fields", { Status: AUTH_STATUS[view.auth], ...(view.auth === "verified" && { Method: "One-time passcode" }) });

  if (view.profile) {
    const p = view.profile;
    add("Customer profile", "fields", {
      Name: p.name,
      Email: p.email,
      "Customer since": p.customerSince,
      Products: p.products,
      Mortgage: p.mortgage,
    });
  }

  if (view.eligibility) {
    add(
      "Eligibility",
      "list",
      view.eligibility.map((r) => `${r.name}: ${r.eligible ? "eligible" : "not eligible"} (${r.checks.map((c) => c.label).join("; ")})`)
    );
  }

  if (view.procedure) {
    const p = view.procedure;
    // Escalating stops the procedure, so the step it stopped at comes from the escalation.
    const stoppedAt = view.handoffs.findLast((h) => h.kind === "escalation")?.data.Active_Procedure__c;
    const stepId = p.step?.id ?? (p.status === "escalated" && stoppedAt?.procedure === p.id ? stoppedAt.step : null);
    const number = getProcedure(p.id).steps.findIndex((s) => s.id === stepId) + 1;
    add("Procedure", "fields", {
      Name: p.name,
      Status: p.status.replaceAll("_", " "),
      ...(number && { Step: `${number} of ${p.total} (${stepId})` }),
      ...(p.consent !== null && { "Contact consent": p.consent ? "Yes" : "No" }),
      ...(p.appointment && { Appointment: p.appointment.label }),
      ...(p.callback && { Appointment: "None, callback requested" }),
    });
    if (Object.keys(p.answers).length) add("Procedure answers", "fields", p.answers);
  }

  if (view.offers.length) add("Offers", "list", view.offers.map((o) => `${o.name}: ${o.outcome}`));
  add("Activity", "timeline", view.activity.map(({ at, label, status }) => ({ at, label, status })));

  for (const { kind, data, crm: sync } of view.handoffs) {
    if (kind === "lead") add("Lead", "fields", { Interest: data.Product_Interest__c, Status: data.Status });
    if (sync?.status === "synced") {
      add("CRM record", "link", { label: `${sync.system} ${kind === "lead" ? "Lead" : "Case"} ${sync.id}`, url: sync.url });
    }
  }
  return sections;
}

// ---------------------------------------------------------------------------
// Summaries for the specialist (lead Description, escalation summary)
// ---------------------------------------------------------------------------

async function summarize(instructions, details) {
  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 400,
      system:
        "You write short internal notes for Northlake Bank specialists. Plain text, 2–3 sentences, no greeting, " +
        "no markdown. State only facts from the material given. Never include rates, approval amounts or full account numbers.",
      messages: [{ role: "user", content: `${instructions}\n\n${details}` }],
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim();
    if (text) return text;
  } catch (err) {
    console.error("Summary failed:", err.message);
  }
  return null;
}

// Agent view line for a CRM sync result (nothing for the mock CRM).
function logSync(session, object, sync) {
  if (!sync) return;
  if (sync.status === "synced") logActivity(session, "crm", `${sync.system}: ${object} created (${sync.id})`, "ok");
  else logActivity(session, "crm", `${sync.system}: ${object} sync failed, saved locally (${sync.error})`, "fail");
}

// Finish the active procedure after consent and create the lead. With a slot it's
// a booked appointment; without one it's a callback request (no time picked).
// Used by the appointment card (POST /api/appointment, /api/callback) and the
// book_appointment / request_callback tools.
async function completeWithLead(session, history, slot) {
  const run = session.run;
  const procedure = getProcedure(run.id);
  const target = procedure.outcome.handoff_target;
  const customer = getCustomer(session.customerId);
  run.appointment = slot ? { slot_id: slot.slot_id, start: slot.start, label: slot.label } : null;
  run.callback = !slot;
  run.status = "completed";
  logActivity(
    session,
    "procedure",
    slot ? `Appointment booked: ${slot.label} with ${target.name}` : `Callback requested (no slot booked) with ${target.name}`,
    "ok"
  );
  logActivity(session, "procedure", `Procedure completed: ${procedure.name}`, "ok");

  const transcript = formatTranscript(history);
  const answers = Object.entries(run.answers).map(([k, v]) => `${k}: ${v}`).join("\n");
  const followUp = slot ? `Appointment booked for ${slot.label}.` : "No appointment booked; the customer asked for a callback.";
  const description =
    (await summarize(
      `Summarize this ${procedure.outcome.lead_type} for ${target.name}, ${target.title}, who will contact the customer. ` +
        `Mention what they want, their timeline and how to reach them.`,
      `Customer: ${customer.name} (existing customer since ${customer.customerSince})\nProcedure: ${procedure.name}\n` +
        `Qualification answers:\n${answers}\n${followUp}\n\nTranscript:\n${transcript}`
    )) ||
    `${customer.name} completed the ${procedure.name} procedure in chat and agreed to be contacted. ${followUp}`;

  const lead = buildLead({ customer, run, description, transcript });
  logActivity(session, "handoff", `Lead created (${lead.Status}): ${procedure.product_interest} → ${target.name}`, "ok");
  const sync = await syncLead(lead);
  logSync(session, "Lead", sync);
  session.handoffs.push({ kind: "lead", data: lead, crm: sync });
  return lead;
}

// Consent given and slots offered, but nothing booked yet.
const awaitingSlot = (run) => run && run.status === "active" && run.consent === true && run.slots && !run.appointment;

async function bookAppointment(session, slotId, history) {
  const run = session.run;
  if (run?.appointment) return { status: "already_booked", appointment: run.appointment };
  if (!awaitingSlot(run)) return { status: "no_appointment_pending" };
  const slot = run.slots.find((s) => s.slot_id === slotId);
  if (!slot) return { status: "unknown_slot", slots: run.slots };
  await completeWithLead(session, history, slot);
  const target = getProcedure(run.id).outcome.handoff_target;
  return { status: "booked", appointment: run.appointment, specialist: target, lead_created: true };
}

async function requestCallback(session, history) {
  const run = session.run;
  if (run?.callback) return { status: "callback_already_requested" };
  if (!awaitingSlot(run)) return { status: "no_appointment_pending" };
  await completeWithLead(session, history, null);
  const target = getProcedure(run.id).outcome.handoff_target;
  return { status: "callback_requested", specialist: target, lead_created: true };
}

// An escalation stays open until a human agent resolves it or hands the chat back.
const openEscalation = (session) => session.handoffs.find((h) => h.kind === "escalation" && !h.closed);

async function escalate(session, reason, history) {
  const open = openEscalation(session);
  if (open) {
    // Already with a human, or no workspace to send it to. Otherwise the workspace
    // was down last time, so try again with the same Case.
    if (!workspace.enabled || session.mode === "human") return { status: "already_escalated" };
    return connectHuman(session, open.data, history);
  }
  const customer = session.auth === "verified" ? getCustomer(session.customerId) : null;
  const run = session.run?.status === "active" ? session.run : null;
  const step = run && currentStep(run);
  if (run) run.status = "escalated";

  const transcript = formatTranscript(history);
  const description =
    (await summarize(
      "Summarize this chat for the human specialist taking over. Say what the customer needs, what has been done so far " +
        "and anything still open.",
      `Reason for escalation: ${reason}\nIdentity verified: ${customer ? `yes (${customer.name})` : "no"}\n` +
        (run ? `In-progress procedure: ${run.id}, at step ${step?.id ?? "end"}\n` : "") +
        `\nTranscript:\n${transcript}`
    )) || `Customer asked for a human. Reason: ${reason}.`;

  const escalation = {
    attributes: { type: "Case" },
    Subject: "Service escalation from Lumina Chat",
    Type: "Service escalation",
    Status: "Waiting for specialist",
    Origin: "Lumina Chat",
    Reason__c: reason,
    Verified__c: Boolean(customer),
    Customer__c: customer ? customer.name : "Anonymous visitor",
    Email__c: customer ? customer.email : null,
    Active_Procedure__c: run ? { procedure: run.id, step: step?.id ?? null, answers: { ...run.answers } } : null,
    Description: description,
    Conversation_Transcript__c: transcript,
    CreatedDate: new Date().toISOString(),
  };
  const topic = run ? getProcedure(run.id).name : reason;
  const sync = await syncCase(escalation, { topic });
  logSync(session, "Case", sync);
  session.handoffs.push({ kind: "escalation", data: escalation, crm: sync });
  logActivity(session, "handoff", `Service escalation created${customer ? ` (verified: ${customer.name})` : " (not verified)"}`, "ok");
  if (workspace.enabled) return connectHuman(session, escalation, history);
  return { status: "escalated", message: "A Northlake specialist is being connected (demo)." };
}

// ---------------------------------------------------------------------------
// Human agent (only when the agent workspace is configured)
// ---------------------------------------------------------------------------

const workspaceCustomer = (session) => {
  const customer = session.auth === "verified" ? getCustomer(session.customerId) : null;
  return { name: customer?.name ?? null, email: customer?.email ?? null, verified: Boolean(customer) };
};

// Send the escalation to the workspace. If that works, the chat is in human mode.
async function connectHuman(session, escalation, history) {
  const active = escalation.Active_Procedure__c;
  try {
    const result = await workspace.escalate({
      conversationId: session.id,
      skill: getProcedure(active?.procedure)?.outcome.skill || DEFAULT_SKILL,
      priority: "normal",
      reason: escalation.Reason__c,
      customer: workspaceCustomer(session),
      summary: escalation.Description,
      transcript: transcriptMessages(history),
      context: { sections: contextSections(session) },
    });
    session.mode = "human";
    session.human = { id: result.id, agent: null };
    logActivity(session, "handoff", "Sent to the agent workspace", "ok");
    setHumanAgent(session, result.agent);
    return {
      status: "escalated",
      live: true,
      message: "A Northlake specialist will join this chat. The customer stays in this window and can keep typing.",
    };
  } catch (err) {
    console.error("Agent workspace escalation failed:", err.message);
    logActivity(session, "handoff", "Agent workspace unavailable, no live agent", "fail");
    return {
      status: "escalated",
      live: false,
      message:
        "The request was recorded, but live chat with a specialist isn't available right now. Say so, don't say you're " +
        "connecting them, and offer to keep helping or to try again in a few minutes.",
    };
  }
}

function setHumanAgent(session, name) {
  if (!name || session.human.agent === name) return;
  session.human.agent = name;
  logActivity(session, "handoff", `With human agent: ${name}`, "ok");
}

// Queue something for the chat page, which polls GET /api/session/:id/events.
function addEvent(session, type, agent, text) {
  session.events.push({ seq: session.events.length + 1, type, agent, text });
}

// The human is done: back to Claude. outcome: resolved | handed_back | closed (we
// only found out when the workspace refused a message).
function endHuman(session, outcome, agent, note = "") {
  const name = agent || session.human.agent || "The specialist";
  session.lastHuman = { id: session.human.id, agent: name, outcome, note };
  session.mode = "bot";
  session.human = null;
  const open = openEscalation(session);
  if (open) {
    open.closed = true;
    open.data.Status = outcome === "handed_back" ? "Handed back to Lumina" : "Closed";
  }
  // Handed back: pick the procedure up at the step where it stopped.
  if (outcome === "handed_back" && session.run?.status === "escalated") session.run.status = "active";
  const label = { resolved: `Resolved by ${name}`, handed_back: `Handed back by ${name}: ${note}`, closed: "Human chat closed" }[outcome];
  logActivity(session, "handoff", label, "ok");
  addEvent(session, outcome, name);
}

// Resolved: close this chat's Cases in the CRM, including any from an earlier hand back.
async function closeCases(session) {
  for (const h of session.handoffs) {
    if (h.kind !== "escalation" || h.caseClosed) continue;
    const result = await closeCase(h.crm);
    if (!result) continue;
    h.caseClosed = result.status === "closed";
    logActivity(
      session,
      "crm",
      h.caseClosed ? `${h.crm.system}: Case closed (${h.crm.id})` : `${h.crm.system}: Case not closed (${result.error})`,
      h.caseClosed ? "ok" : "fail"
    );
  }
}

// Pass the customer's message to the human. Returns sent | closed | failed.
async function relayToHuman(session, text) {
  const { id } = session.human;
  try {
    const result = await workspace.sendCustomerMessage(id, text);
    if (session.human?.id === id) setHumanAgent(session, result.agent);
    return "sent";
  } catch (err) {
    if (workspace.isClosedError(err)) {
      if (session.human?.id === id) endHuman(session, "closed");
      return "closed";
    }
    console.error("Agent workspace message failed:", err.message);
    return "failed";
  }
}

// Something changed while a human has the chat (e.g. the customer verified).
function refreshHumanContext(session) {
  if (session.mode !== "human") return;
  workspace
    .updateContext(session.human.id, { customer: workspaceCustomer(session), context: { sections: contextSections(session) } })
    .catch((err) => console.error("Agent workspace context update failed:", err.message));
}

// What the workspace calls back with. Returning false answers 404.
const handoffHandlers = {
  onMessage({ conversationId, escalationId, agent, text }) {
    const session = getSession(conversationId);
    if (!session || !text || session.human?.id !== escalationId) return false;
    setHumanAgent(session, agent?.name);
    addEvent(session, "message", agent?.name || "Northlake specialist", String(text));
  },
  onResolve: (body) => finishHuman(body, "resolved"),
  onHandback: (body) => finishHuman(body, "handed_back"),
};

function finishHuman({ conversationId, escalationId, agent, note }, outcome) {
  const session = getSession(conversationId);
  if (!session || !escalationId) return false;
  if (session.human?.id !== escalationId) return session.lastHuman?.id === escalationId; // a repeat is fine
  endHuman(session, outcome, agent?.name, String(note ?? ""));
  if (outcome === "resolved") closeCases(session); // in the background, so the workspace isn't kept waiting
  return true;
}

// What Claude needs to know after a human has had the chat.
function humanNote({ agent, outcome, note }) {
  if (outcome !== "handed_back") {
    return `${agent} (a human Northlake specialist) was in this chat and has closed it. You're helping the customer again.`;
  }
  return (
    `${agent} (a human Northlake specialist) was in this chat and handed it back to you with this note: "${note}"\n` +
    "Pick up where they left off without making the customer repeat anything. If a procedure is active, go on with its " +
    "next step, unless the note says otherwise. Your boundaries still apply: don't repeat rates or amounts the specialist gave."
  );
}

// ---------------------------------------------------------------------------
// Tools: descriptions Claude reads to decide when and how to call each tool.
// ---------------------------------------------------------------------------
const PROCEDURE_IDS = procedures.map((p) => p.id);

const TOOLS = [
  {
    name: "search_knowledge",
    description:
      "Search Northlake Bank's help-center knowledge base for general questions: hours, routing number, Zelle, " +
      "card disputes, lost cards, overdraft, product overviews (checking, savings, CDs, mortgages, HELOCs), " +
      "mobile deposit, security, and how to reach a person. Returns up to 3 matching articles. " +
      "An empty result means the knowledge base doesn't cover the question.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The topic in a few words, e.g. 'zelle limits' or 'lost card'" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "start_verification",
    description:
      "Begin identity verification by sending a one-time code to the email address on file. Call this only " +
      "after the customer has typed their email in the chat. If a code is sent, a secure form for the code " +
      "appears under your reply; the customer enters the code there, never in the chat.",
    input_schema: {
      type: "object",
      properties: {
        email: { type: "string", description: "The email address the customer gave" },
      },
      required: ["email"],
      additionalProperties: false,
    },
  },
  {
    name: "get_account_summary",
    description:
      "Data connector: the verified customer's checking and savings accounts (account name, last 4 digits, balance). " +
      "Shows an account card under your reply. Works only after identity verification. The result may include an " +
      "offer_opportunity you're allowed to mention.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_lending_status",
    description:
      "Data connector: the verified customer's mortgage status and any loans with Northlake (balance, payment " +
      "status, payments made). Shows a lending card under your reply. Works only after identity verification. " +
      "The result may include an offer_opportunity you're allowed to mention.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "record_offer",
    description:
      "Log a proactive offer. Call with outcome 'made' in the same turn you make the offer from an offer_opportunity, " +
      "and with 'declined' when the customer says no to it. (If they accept, call start_procedure with reason 'accepted_offer'.)",
    input_schema: {
      type: "object",
      properties: {
        procedure_id: { type: "string", enum: PROCEDURE_IDS },
        outcome: { type: "string", enum: ["made", "declined"] },
      },
      required: ["procedure_id", "outcome"],
      additionalProperties: false,
    },
  },
  {
    name: "start_procedure",
    description:
      "Start a procedure (a guided conversation that ends with an optional specialist follow-up). Works only for " +
      "verified customers who are eligible; the bank's system checks both. Returns the procedure's guardrails and " +
      "the first step to ask.",
    input_schema: {
      type: "object",
      properties: {
        procedure_id: { type: "string", enum: PROCEDURE_IDS },
        reason: { type: "string", enum: ["customer_asked", "accepted_offer"] },
      },
      required: ["procedure_id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "record_answer",
    description:
      "Save the customer's answer to a step of the active procedure, by step_id. Returns the next step. " +
      "For the consent step, answer must be exactly 'yes' or 'no', and only what the customer explicitly said. " +
      "If they answered several steps in one message, call this once per step.",
    input_schema: {
      type: "object",
      properties: {
        step_id: { type: "string" },
        answer: { type: "string", description: "The customer's answer in a few words" },
      },
      required: ["step_id", "answer"],
      additionalProperties: false,
    },
  },
  {
    name: "book_appointment",
    description:
      "Book one of the offered appointment slots when the customer tells you their choice in the chat " +
      "(they can also click a slot in the card). Creates the lead for the specialist.",
    input_schema: {
      type: "object",
      properties: { slot_id: { type: "string", description: "e.g. 's2'" } },
      required: ["slot_id"],
      additionalProperties: false,
    },
  },
  {
    name: "request_callback",
    description:
      "After consent, when the customer doesn't want to pick a time (e.g. 'just have someone call me', 'none of " +
      "those work'). Creates the lead as a callback request with no appointment. Don't use it if they picked a slot.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "escalate_to_human",
    description:
      "Hand the conversation to a human Northlake specialist. Call it right away when the customer asks for a person " +
      "or an agent. Creates a service escalation with a summary and the transcript.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "Why, in a few words" } },
      required: ["reason"],
      additionalProperties: false,
    },
  },
];

const NOT_VERIFIED = {
  error: "not_verified",
  message:
    "Identity verification is required before any account data can be shared. No data was returned. " +
    "Ask for the email on file and call start_verification.",
};

// The one proactive offer this session may make, after a data card of `kind`.
// Picked in code: eligible, relevant to the card, not declined, and only once.
function offerOpportunity(session, kind) {
  if (session.offerSurfaced || session.run?.status === "active" || !session.eligibility) return null;
  for (const result of session.eligibility) {
    const p = getProcedure(result.id);
    if (!result.eligible || session.declined.has(p.id) || !p.trigger.proactive?.after.includes(kind)) continue;
    session.offerSurfaced = p.id;
    logActivity(session, "offer", `Offer opportunity: ${p.name} (eligible)`, "info");
    return {
      procedure_id: p.id,
      suggested_offer: p.trigger.proactive.offer,
      instructions:
        "After summarizing the data, you may make this ONE soft offer in your own words, and call record_offer " +
        "with outcome 'made'. If the customer declines, call record_offer with 'declined' and don't raise it again.",
    };
  }
  return null;
}

function stepPayload(run, extra = {}) {
  const step = currentStep(run);
  return {
    ...extra,
    next_step: describeStep(step),
    instructions:
      step?.type === "consent"
        ? `Ask exactly: "${step.ask}" Record only an explicit yes or no.`
        : "Ask the next step in your own words, one question at a time. If they already answered it, record it instead of asking again.",
  };
}

// Run one tool call. Returns { content, is_error? } for Claude. Cards and forms
// to show go in `out`; their data always comes from server-side records.
async function runTool(name, input, session, out, history) {
  const json = (obj, is_error = false) => ({ content: JSON.stringify(obj), ...(is_error && { is_error: true }) });
  const verified = session.auth === "verified";
  const customer = verified ? getCustomer(session.customerId) : null;

  if (name === "search_knowledge") {
    const query = String(input?.query ?? "").slice(0, 200);
    const results = searchKnowledge(query);
    logActivity(
      session,
      "knowledge",
      `Knowledge search: "${query}" → ${results.length ? results.map((r) => r.title).join(", ") : "no match"}`,
      results.length ? "ok" : "fail"
    );
    return json({ count: results.length, articles: results });
  }

  if (name === "start_verification") {
    if (verified) return json({ status: "already_verified" });
    if (session.auth === "locked") {
      logActivity(session, "verification", "Verification: refused (locked)", "blocked");
      return json({ status: "locked" }, true);
    }
    const found = findCustomerByEmail(input?.email);
    if (!found) {
      logActivity(session, "verification", "Verification: email not found", "fail");
      return json({ status: "email_not_found" });
    }
    session.auth = "pending";
    session.pendingCustomerId = found.id;
    const masked = maskEmail(found.email);
    out.otp = { maskedEmail: masked };
    logActivity(session, "verification", `Verification: code sent to ${masked}`, "ok");
    return json({ status: "code_sent", sent_to: masked });
  }

  if (name === "get_account_summary" || name === "get_lending_status") {
    if (!verified) {
      logActivity(session, "connector", `Data connector: ${name} blocked (not verified)`, "blocked");
      return json(NOT_VERIFIED, true);
    }
    const isAccounts = name === "get_account_summary";
    const data = isAccounts ? accountSummary(customer) : lendingStatus(customer);
    const kind = isAccounts ? "accounts" : "lending";
    if (!out.cards.some((c) => c.kind === kind)) out.cards.push({ kind, ...data });
    logActivity(session, "connector", `Data connector: ${name}`, "ok");
    const offer = offerOpportunity(session, kind);
    return json(offer ? { ...data, offer_opportunity: offer } : data);
  }

  if (name === "record_offer") {
    const p = getProcedure(input?.procedure_id);
    if (!verified || !p) return json({ error: "not_allowed" }, true);
    if (input.outcome === "made") {
      if (session.offerSurfaced !== p.id || session.offers.some((o) => o.outcome === "made")) {
        logActivity(session, "offer", `Offer blocked: ${p.name} (one offer per session)`, "blocked");
        return json({ error: "not_allowed", message: "Only the one offer_opportunity the system gave may be offered, once per session." }, true);
      }
      logOffer(session, p, "made");
      return json({ status: "logged" });
    }
    session.declined.add(p.id);
    logOffer(session, p, "declined");
    return json({ status: "logged", instructions: "Acknowledge briefly and don't bring this up again unless they ask." });
  }

  if (name === "start_procedure") {
    const p = getProcedure(input?.procedure_id);
    if (!p) return json({ error: "unknown_procedure" }, true);
    if (!verified) {
      logActivity(session, "procedure", `Procedure blocked: ${p.id} (not verified)`, "blocked");
      return json(
        {
          error: "not_verified",
          message:
            "Procedures need identity verification. Answer from the knowledge base, then offer to verify for personalized " +
            "options (and a specialist as a second option).",
        },
        true
      );
    }
    if (session.run?.status === "active" && session.run.id === p.id) {
      return json(stepPayload(session.run, { status: "already_running", procedure: { id: p.id, name: p.name } }));
    }
    if (input.reason === "accepted_offer" && session.declined.has(p.id)) {
      return json({ error: "offer_declined_earlier", message: "Only start this if the customer asks for it themselves." }, true);
    }
    const result = checkEligibility(p, customer);
    logActivity(
      session,
      "eligibility",
      `Eligibility: ${p.id} ${result.eligible ? "✓" : "✗"} (${result.checks.map((c) => c.label).join("; ")})`,
      result.eligible ? "ok" : "fail"
    );
    if (!result.eligible) {
      const others = (session.eligibility || []).filter((r) => r.eligible).map((r) => r.id);
      return json({
        status: "not_eligible",
        eligible_procedures: others,
        instructions:
          "Don't say why in terms of their finances. Answer from the knowledge base and offer a specialist. " +
          "If one of eligible_procedures fits what they asked, you may start that instead.",
      });
    }
    if (session.run?.status === "active") {
      session.run.status = "switched";
      logActivity(session, "procedure", `Procedure stopped: ${session.run.id} (switched to ${p.id})`, "info");
    }
    if (input.reason === "accepted_offer") logOffer(session, p, "accepted");
    session.run = newRun(p);
    logActivity(session, "procedure", `Procedure started: ${p.name}`, "ok");
    return json(stepPayload(session.run, { status: "started", procedure: { id: p.id, name: p.name }, guardrails: p.guardrails }));
  }

  if (name === "record_answer") {
    const run = session.run;
    if (!verified || run?.status !== "active") return json({ error: "no_active_procedure" }, true);
    const p = getProcedure(run.id);
    const index = p.steps.findIndex((s) => s.id === input?.step_id);
    const step = p.steps[index];
    const answer = String(input?.answer ?? "").trim().slice(0, 200);
    if (!step || !answer) return json({ error: "unknown_step", ...stepPayload(run) }, true);

    if (step.type === "question") {
      run.answers[step.id] = answer;
      logActivity(session, "procedure", `${p.id}: step ${index + 1} of ${p.steps.length} answered (${step.id})`, "ok");
      return json(stepPayload(run, { status: "recorded" }));
    }

    if (step.type === "consent") {
      const now = currentStep(run);
      if (now.type !== "consent") return json({ error: "not_ready_for_consent", ...stepPayload(run) }, true);
      const yes = /^(yes|y)$/i.test(answer);
      const no = /^(no|n)$/i.test(answer);
      if (!yes && !no) return json({ error: "consent_must_be_yes_or_no" }, true);
      run.consent = yes;
      if (no) {
        run.status = "completed_no_consent";
        logActivity(session, "procedure", `Consent: no. ${p.name} ended, no lead created`, "info");
        return json({
          status: "completed",
          consent: false,
          instructions: "Thank them, confirm no one will contact them about this, and ask if there's anything else.",
        });
      }
      run.slots = makeSlots();
      const target = p.outcome.handoff_target;
      out.appointment = { procedure: p.name, specialist: target, slots: run.slots };
      logActivity(session, "procedure", `Consent: yes. Appointment slots offered with ${target.name}`, "ok");
      return json({
        status: "appointment_offered",
        specialist: `${target.name}, ${target.title}`,
        slots: run.slots,
        instructions:
          "An appointment card with these slots is shown under your reply. Ask them to pick one there, or tell you " +
          "which works (then call book_appointment). If they'd rather just get a call, call request_callback.",
      });
    }
    return json({ error: "use_book_appointment" }, true);
  }

  if (name === "book_appointment") {
    if (!verified) return json({ error: "not_verified" }, true);
    const result = await bookAppointment(session, String(input?.slot_id ?? ""), history);
    if (result.status === "booked") out.booking = result.appointment;
    return json(
      result.status === "booked"
        ? { ...result, lead: undefined, instructions: "Confirm the time and specialist, and say they'll get a confirmation." }
        : result,
      result.status !== "booked" && result.status !== "already_booked"
    );
  }

  if (name === "request_callback") {
    if (!verified) return json({ error: "not_verified" }, true);
    const result = await requestCallback(session, history);
    if (result.status === "callback_requested") out.callback = true;
    return json(
      result.status === "callback_requested"
        ? {
            ...result,
            instructions:
              "Confirm the specialist will call them using their preferred contact method, name the specialist, and ask if there's anything else.",
          }
        : result,
      result.status === "no_appointment_pending"
    );
  }

  if (name === "escalate_to_human") {
    const result = await escalate(session, String(input?.reason ?? "Customer requested a person").slice(0, 200), history);
    // true = no workspace (demo message only), "live" = a human is joining, "offline" = workspace down
    if (result.status === "escalated") out.escalation = result.live === undefined ? true : result.live ? "live" : "offline";
    return json(result);
  }

  return { content: `Unknown tool: ${name}`, is_error: true };
}

// ---------------------------------------------------------------------------
// Guardrail in code: a reply that quotes a rate or an approval/borrowing amount
// never reaches the customer, whatever the model wrote.
// ---------------------------------------------------------------------------
const GUARDRAIL_PATTERNS = [
  /\d+(\.\d+)?\s?%/, // any percentage (rates, APR, APY, LTV)
  /\b(APR|APY)\b[^.]{0,40}\d/i,
  /\b(pre-?approved|approved|qualif(y|ied)|eligible)\b[^.]{0,30}\$\s?\d/i,
  /\b(borrow|access|take out|get)\b[^.]{0,20}(up to|as much as)\s?\$\s?\d/i,
];
const GUARDRAIL_FALLBACK =
  "I can't quote rates or say how much you might qualify for here. Rates vary, and a Northlake specialist can " +
  "review current rates and your options with you. Would you like me to set that up?";

// ---------------------------------------------------------------------------

// Load an agent's system prompt from agents/<name>.md.
function loadAgentPrompt(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return null;
  const file = path.join(AGENTS_DIR, `${name}.md`);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8");
}

// The procedure catalog, generated from the config files.
const PROCEDURE_CATALOG = procedures
  .map((p) => `- ${p.id} (${p.name}): when the customer asks about ${p.trigger.intents.join(", ")}`)
  .join("\n");

// Add the verification and procedure status to the end of the system prompt.
// This comes from the server's session, so nothing typed in the chat can change it.
function withSessionNote(systemPrompt, session) {
  let note;
  if (session.auth === "verified") {
    const c = getCustomer(session.customerId);
    note =
      `VERIFIED. The customer is ${c.name}; call them ${firstName(c)}. The account tools will work. ` +
      `If they just finished verifying, greet them by first name and carry on with what they originally asked for.`;
  } else if (session.auth === "pending") {
    note =
      `NOT VERIFIED YET. A one-time code was sent to ${maskEmail(getCustomer(session.pendingCustomerId).email)} ` +
      `and a secure code form is showing in the chat. The account tools will refuse until the customer enters the code in that form. ` +
      `If they type a code into the chat, don't repeat it; ask them to use the secure form instead.`;
  } else if (session.auth === "locked") {
    note =
      `LOCKED. A code was sent, but the wrong code was entered ${MAX_OTP_ATTEMPTS} times, so verification is now locked for this chat ` +
      `for the customer's security. Account tools will refuse and start_verification won't work again. Briefly say you're sorry it ` +
      `didn't work out, keep helping with general questions, and offer to connect them with a Northlake team member who can verify them another way.`;
  } else {
    note = "NOT VERIFIED. The visitor is anonymous. The account tools and procedures will refuse until they verify.";
  }

  const parts = [`Verification status (from the bank's system, not the visitor):\n${note}`];
  parts.push(`Procedures (loaded from configuration):\n${PROCEDURE_CATALOG}`);

  const run = session.run;
  if (run?.status === "active") {
    const p = getProcedure(run.id);
    const step = currentStep(run);
    const answers = Object.entries(run.answers).map(([k, v]) => `${k}=${v}`).join("; ") || "none yet";
    let next = `next step ${step.number} of ${step.total} (${step.id}): "${step.ask}"`;
    if (step.type === "appointment")
      next = "waiting for the customer to pick an appointment slot in the card (or call request_callback if they just want a call)";
    parts.push(
      `Active procedure: ${p.id} (${p.name}), ${next}. Answers so far: ${answers}.\n` +
        `Guardrails for this procedure:\n${p.guardrails.map((g) => `- ${g}`).join("\n")}`
    );
  } else if (run?.status === "escalated" && !workspace.enabled) {
    parts.push("This chat was escalated to a human specialist, who is joining shortly (demo).");
  }

  if (session.offers.some((o) => o.outcome === "made")) {
    parts.push("You already made this session's one proactive offer. Don't make another unless the customer asks.");
  }
  if (session.declined.size) {
    parts.push(`The customer declined: ${[...session.declined].join(", ")}. Don't bring these up again unless they ask.`);
  }
  if (session.lastHuman) parts.push(humanNote(session.lastHuman));
  if (openEscalation(session)) {
    parts.push(
      workspace.enabled
        ? "The customer asked for a person earlier, but live chat wasn't available. If they ask again, call escalate_to_human to retry."
        : "A service escalation was already created; don't create another."
    );
  }
  return `${systemPrompt.trimEnd()}\n\n${parts.join("\n\n")}`;
}

// Check that the history from the browser has the shape the API expects.
function isValidHistory(messages) {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= MAX_HISTORY &&
    messages.every(
      (m) =>
        (m.role === "user" || m.role === "assistant") &&
        typeof m.content === "string" &&
        m.content.length > 0 &&
        m.content.length <= 4000
    ) &&
    messages[messages.length - 1].role === "user"
  );
}

const app = express();
app.use(express.json({ limit: BODY_LIMIT }));
app.use(express.static(path.join(here, "public")));

// Start a new chat session.
app.post("/api/session", (req, res) => {
  const session = newSession();
  logActivity(session, "session", "Chat started: anonymous visitor", "info");
  res.json({ sessionId: session.id, agent_view: agentView(session) });
});

if (workspace.enabled) {
  // The workspace calls these when the human agent replies, resolves or hands back.
  app.use("/api/handoff", workspace.handoffRoutes(handoffHandlers));

  // The chat page polls this while a human has the chat. ?after= is the last event it has.
  app.get("/api/session/:id/events", (req, res) => {
    const session = getSession(req.params.id);
    if (!session) return res.status(404).json({ error: "Your session has expired. Please start over." });
    const after = Number(req.query.after) || 0;
    res.json({ mode: session.mode, events: session.events.filter((e) => e.seq > after), agent_view: agentView(session) });
  });
}

// Read-only view of the loaded procedure configs (Demo controls).
app.get("/api/procedures", (req, res) => res.json({ procedures }));

// The one-time code goes here, straight from the browser's secure form.
// Claude never sees it. For the demo any 6 digits pass, except 000000, which
// acts as a wrong code so the lockout can be shown.
app.post("/api/verify", (req, res) => {
  const session = getSession(req.body?.sessionId);
  if (!session) return res.status(400).json({ error: "Your session has expired. Please start over." });
  const code = String(req.body?.code ?? "");
  const reply = (status, extra = {}) => res.json({ status, ...extra, agent_view: agentView(session) });

  if (session.auth === "verified") return reply("verified", { firstName: firstName(getCustomer(session.customerId)) });
  if (session.auth === "locked") return reply("locked");
  if (session.auth !== "pending") return reply("no_code_sent");

  if (/^\d{6}$/.test(code) && code !== "000000") {
    session.auth = "verified";
    session.customerId = session.pendingCustomerId;
    session.pendingCustomerId = null;
    const customer = getCustomer(session.customerId);
    logActivity(session, "verification", `Verification: code accepted. Verified ${customer.name}`, "ok");
    // Run every procedure's eligibility rule now, in code, from the customer record.
    session.eligibility = checkAll(customer);
    for (const r of session.eligibility) {
      logActivity(
        session,
        "eligibility",
        `Eligibility: ${r.id} ${r.eligible ? "✓ eligible" : "✗ not eligible"} (${r.checks.map((c) => c.label).join("; ")})`,
        r.eligible ? "ok" : "info"
      );
    }
    refreshHumanContext(session);
    return reply("verified", { firstName: firstName(customer) });
  }

  session.failedAttempts++;
  if (session.failedAttempts >= MAX_OTP_ATTEMPTS) {
    session.auth = "locked";
    session.pendingCustomerId = null;
    logActivity(session, "verification", `Verification: locked after ${MAX_OTP_ATTEMPTS} failed attempts`, "blocked");
    refreshHumanContext(session);
    return reply("locked");
  }
  const attemptsLeft = MAX_OTP_ATTEMPTS - session.failedAttempts;
  logActivity(session, "verification", `Verification: wrong code (${session.failedAttempts} of ${MAX_OTP_ATTEMPTS})`, "fail");
  return reply("invalid", { attemptsLeft });
});

// A slot clicked in the appointment card. Books it and creates the lead.
app.post("/api/appointment", async (req, res) => {
  const session = getSession(req.body?.sessionId);
  if (!session) return res.status(400).json({ error: "Your session has expired. Please start over." });
  if (session.auth !== "verified") return res.status(403).json({ error: "Not verified." });
  const result = await bookAppointment(session, String(req.body?.slotId ?? ""), session.history);
  res.json({ status: result.status, appointment: result.appointment ?? null, agent_view: agentView(session) });
});

// "Just call me" clicked in the appointment card: lead without an appointment.
app.post("/api/callback", async (req, res) => {
  const session = getSession(req.body?.sessionId);
  if (!session) return res.status(400).json({ error: "Your session has expired. Please start over." });
  if (session.auth !== "verified") return res.status(403).json({ error: "Not verified." });
  const result = await requestCallback(session, session.history);
  res.json({ status: result.status, agent_view: agentView(session) });
});

app.post("/api/chat", async (req, res) => {
  const { messages: history, sessionId } = req.body || {};

  const session = getSession(sessionId);
  if (!session) return res.status(400).json({ error: "Your session has expired. Please start over." });
  const agentPrompt = loadAgentPrompt(AGENT);
  if (!agentPrompt) return res.status(500).json({ error: "Agent prompt is missing." });
  if (!isValidHistory(history)) return res.status(400).json({ error: "Invalid message history." });

  // Count the conversation once the customer says something, not when the page opens.
  if (workspace.enabled && !session.counted) {
    session.counted = true;
    workspace.reportConversation(session.id);
  }

  // A human has this chat: pass the message on instead of calling Claude.
  if (session.mode === "human") {
    const relay = await relayToHuman(session, history.at(-1).content);
    if (relay === "failed") return res.status(502).json({ error: "Your message didn't reach the specialist. Please try again." });
    if (relay === "sent") {
      session.history = history;
      return res.json({ relayed: true, agent_view: agentView(session) });
    }
    // "closed": the human chat is over, so Lumina answers below
  }

  // Copy the browser's history; tool calls and results get appended to this copy.
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  // Built once per message and kept fixed through the tool loop: Claude's thinking
  // blocks are tied to the system prompt, so changing it mid-loop is rejected.
  // (Tool results tell Claude what changed during this message.)
  const systemPrompt = withSessionNote(agentPrompt, session);
  const out = { cards: [], otp: null, appointment: null, booking: null, callback: false, escalation: false };
  // Everything the browser gets back, apart from the reply text.
  const extras = () => ({ ...out, agent_view: agentView(session) });
  const finish = (reply) => {
    session.history = [...history, { role: "assistant", content: reply }];
    return res.json({ reply, ...extras() });
  };

  try {
    // The tool-use loop: ask Claude; if it wants tools, run them, send the
    // results back, and ask again — until it answers with plain text.
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4000,
        system: systemPrompt,
        messages,
        tools: TOOLS,
        output_config: { effort: "medium" },
        // If Claude declines a message for safety reasons, let the API retry it
        // on a suitable fallback model automatically.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });

      if (response.stop_reason === "refusal") {
        out.cards = [];
        return finish("Sorry, I can't help with that. Is there something else I can do for you?");
      }

      if (response.stop_reason !== "tool_use") {
        // Final answer: keep only the text blocks.
        let reply = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim();
        const hit = GUARDRAIL_PATTERNS.find((re) => re.test(reply));
        if (hit) {
          console.warn(`[${AGENT}] guardrail blocked reply: ${reply}`);
          logActivity(session, "guardrail", "Guardrail: reply blocked (rate or approval amount)", "blocked");
          reply = GUARDRAIL_FALLBACK;
        }
        return finish(reply || "Here's what I found.");
      }

      // Claude asked for tools. Add its turn to the conversation unchanged,
      // run every tool it asked for (in order), and send all results back in one message.
      messages.push({ role: "assistant", content: response.content });
      const toolResults = [];
      for (const block of response.content.filter((b) => b.type === "tool_use")) {
        const result = await runTool(block.name, block.input, session, out, history);
        console.log(`[${AGENT}] tool ${block.name}${result.is_error ? " (refused)" : ""}`);
        toolResults.push({ type: "tool_result", tool_use_id: block.id, ...result });
      }
      messages.push({ role: "user", content: toolResults });
    }

    console.error(`[${AGENT}] stopped after ${MAX_TOOL_ROUNDS} tool rounds`);
    finish("Sorry, I got a bit tangled up there. Could you rephrase that?");
  } catch (err) {
    // Log details on the server only; don't leak internals to the browser.
    if (err instanceof Anthropic.AuthenticationError) {
      console.error("Authentication failed: check ANTHROPIC_API_KEY in .env");
    } else if (err instanceof Anthropic.RateLimitError) {
      console.error("Rate limited by the Anthropic API.");
      return res.status(429).json({ error: "Too many requests. Please wait a moment and try again." });
    } else if (err instanceof Anthropic.APIError) {
      console.error(`Anthropic API error ${err.status}:`, err.message);
    } else {
      console.error("Unexpected error:", err);
    }
    res.status(500).json({ error: "Something went wrong talking to the agent." });
  }
});

const server = app.listen(PORT);
server.on("listening", () => {
  console.log(`Northlake Bank demo running at http://localhost:${PORT}`);
  console.log(`CRM: ${crm.label}${crm.name === "mock" ? " (data/leads.json; set CRM=salesforce in .env to sync)" : ""}`);
  if (workspace.enabled) {
    workspace.register({
      botId: "lumina",
      name: "Lumina",
      brand: "Northlake Bank",
      color: "#1f4e8c",
      callbackUrl: `http://localhost:${PORT}/api/handoff`,
      skills: [...new Set([DEFAULT_SKILL, ...procedures.map((p) => p.outcome.skill).filter(Boolean)])],
    });
  }
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use (probably another copy of this server).\n` +
        `Stop it first, or pick another port, e.g.  PORT=${Number(PORT) + 1} npm start`
    );
  } else {
    console.error("Server failed to start:", err.message);
  }
  process.exit(1);
});
