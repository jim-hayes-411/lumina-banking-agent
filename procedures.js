// procedures.js — Procedures as configuration (one JSON file per procedure in /procedures).
// The business logic lives in those files: triggers, eligibility rules, the ordered steps,
// guardrails and the outcome (lead type + handoff target). This module only interprets them:
//   - evaluates eligibility rules against customer records (in code, never by the LLM)
//   - tracks which step a running procedure is on
//   - generates appointment slots and builds the Salesforce-style lead

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PROCEDURES_DIR = path.join(here, "procedures");

// Load once when the server starts. (Restart the server after editing a procedure.)
export const procedures = fs
  .readdirSync(PROCEDURES_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(PROCEDURES_DIR, f), "utf8")));

for (const p of procedures) {
  const types = p.steps.map((s) => s.type);
  if (!p.id || !p.name || !p.trigger?.eligibility?.all || !p.outcome?.handoff_target) {
    throw new Error(`Procedure ${p.id || "(no id)"} is missing required fields`);
  }
  if (types.at(-2) !== "consent" || types.at(-1) !== "appointment") {
    throw new Error(`Procedure ${p.id} must end with a consent step, then an appointment step`);
  }
}

export const getProcedure = (id) => procedures.find((p) => p.id === id) || null;

// ---------------------------------------------------------------------------
// Eligibility rules
// ---------------------------------------------------------------------------

const usd = (n) => "$" + Math.round(n).toLocaleString("en-US");

// One condition → { pass, label }. Unknown rule types fail closed.
function checkCondition(cond, customer) {
  if (cond.type === "mortgage_status") {
    const actual = customer.mortgage.status;
    return { pass: actual === cond.equals, label: `Mortgage status: ${actual} (needs ${cond.equals})` };
  }
  if (cond.type === "available_equity") {
    const d = customer.mortgage.status === "active_northlake" ? customer.mortgage.details : null;
    if (!d) return { pass: false, label: "Available equity: no Northlake mortgage to compute it" };
    const equity = d.estimatedHomeValue * cond.ltv_cap - d.balance;
    return {
      pass: equity > cond.min,
      label: `Est. equity at ${cond.ltv_cap * 100}% LTV: ${usd(equity)} (needs > ${usd(cond.min)})`,
    };
  }
  if (cond.type === "savings_balance") {
    const savings = customer.accounts.filter((a) => a.type === "savings").reduce((s, a) => s + a.balance, 0);
    return { pass: savings > cond.min, label: `Savings: ${usd(savings)} (needs > ${usd(cond.min)})` };
  }
  return { pass: false, label: `Unknown rule type "${cond.type}"` };
}

// Evaluate a procedure's eligibility rule for a customer.
export function checkEligibility(procedure, customer) {
  const checks = procedure.trigger.eligibility.all.map((c) => checkCondition(c, customer));
  return { id: procedure.id, name: procedure.name, eligible: checks.every((c) => c.pass), checks };
}

export const checkAll = (customer) => procedures.map((p) => checkEligibility(p, customer));

// ---------------------------------------------------------------------------
// Running a procedure
// ---------------------------------------------------------------------------

export function newRun(procedure) {
  return { id: procedure.id, answers: {}, consent: null, slots: null, appointment: null, callback: false, status: "active" };
}

// The first step that isn't done yet, or null when everything is.
export function currentStep(run) {
  const procedure = getProcedure(run.id);
  const index = procedure.steps.findIndex((s) => {
    if (s.type === "question") return !(s.id in run.answers);
    if (s.type === "consent") return run.consent === null;
    if (s.type === "appointment") return run.consent === true && run.appointment === null && !run.callback;
    return false;
  });
  return index === -1 ? null : { ...procedure.steps[index], number: index + 1, total: procedure.steps.length };
}

// What Claude sees about a step: just enough to ask it.
export function describeStep(step) {
  if (!step) return null;
  const { id, type, ask, options, number, total } = step;
  return { step_id: id, type, number, total, ask, ...(options && { options }) };
}

// Three slots on the next three business days, at different times.
export function makeSlots(now = new Date()) {
  const times = [[10, 0], [13, 30], [16, 0]];
  const slots = [];
  const day = new Date(now);
  while (slots.length < 3) {
    day.setDate(day.getDate() + 1);
    if (day.getDay() === 0 || day.getDay() === 6) continue;
    const [h, m] = times[slots.length];
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    const label =
      start.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) +
      " · " +
      start.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    slots.push({ slot_id: `s${slots.length + 1}`, start: start.toISOString(), label });
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Salesforce-style Lead
// ---------------------------------------------------------------------------

export function buildLead({ customer, run, description, transcript }) {
  const procedure = getProcedure(run.id);
  const [firstName, ...rest] = customer.name.split(" ");
  const target = procedure.outcome.handoff_target;
  return {
    attributes: { type: "Lead" },
    FirstName: firstName,
    LastName: rest.join(" "),
    Email: customer.email,
    Company: "Individual",
    LeadSource: "Lumina Chat",
    // Booked a slot → "Not Contacted"; consented but picked no time → callback request.
    Status: run.appointment ? "Open - Not Contacted" : "Open - Callback Requested",
    Existing_Customer__c: true,
    Product_Interest__c: procedure.product_interest,
    Procedure__c: procedure.id,
    Lead_Type__c: procedure.outcome.lead_type,
    Qualification__c: { ...run.answers },
    Contact_Consent__c: run.consent === true,
    Preferred_Contact__c: run.answers.preferred_contact ?? null,
    Appointment__c: run.appointment ? {
      Start: run.appointment.start,
      Label: run.appointment.label,
      Specialist: target.name,
      Title: target.title,
      ...(target.credential && { Credential: target.credential }),
      Team: target.team,
    } : null,
    Description: description,
    Conversation_Transcript__c: transcript,
    CreatedDate: new Date().toISOString(),
  };
}

// The same transcript as a list of messages, for the agent workspace.
export function transcriptMessages(history) {
  return history.slice(1).map((m) => {
    if (m.role === "user" && /^\(.*\)$/s.test(m.content)) return { role: "bot", text: `[Event] ${m.content.slice(1, -1)}` };
    return { role: m.role === "user" ? "customer" : "bot", text: m.content };
  });
}

// Turn the chat history into a readable transcript. The opening hidden "Hi!" is
// dropped; hidden notes from the secure forms are shown as events.
export function formatTranscript(history) {
  return history
    .slice(1)
    .map((m) => {
      if (m.role === "user" && /^\(.*\)$/s.test(m.content)) return `[Event] ${m.content.slice(1, -1)}`;
      return `${m.role === "user" ? "Customer" : "Lumina"}: ${m.content}`;
    })
    .join("\n");
}
