// server.js — the back end. Runs on your computer, never in the browser.
// It does three jobs:
//   1. Serves the chat web page (the files in /public)
//   2. Handles POST /api/chat: runs the conversation with Claude (including any
//      tool calls) and returns { reply, cards, otp, agent_view } to the browser
//   3. Owns identity verification. Each chat has a server-side session; the
//      one-time code goes straight to POST /api/verify (never through Claude),
//      and the account tools refuse unless that session is verified, whatever
//      the conversation says.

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

const here = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.join(here, "agents");
const PORT = process.env.PORT || 3001;
const MODEL = "claude-sonnet-5-5";
const AGENT = "lumina"; // agents/lumina.md
const MAX_TOOL_ROUNDS = 6; // safety limit on back-and-forth tool calls per message
const MAX_OTP_ATTEMPTS = 3; // wrong codes before verification locks
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // forget sessions idle for 2 hours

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
    activity: [], // the Agent view's activity log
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
  if (session.activity.length > 200) session.activity.shift();
}

// Everything the Agent view panel shows, built from server-side state only.
function agentView(session) {
  const customer = session.customerId ? getCustomer(session.customerId) : null;
  return {
    auth: session.auth,
    name: customer?.name ?? null,
    profile: customer ? profileSummary(customer) : null,
    activity: session.activity,
    lead: null, // Phase 2: procedures and handoff to sales
  };
}

// ---------------------------------------------------------------------------
// Tools: descriptions Claude reads to decide when and how to call each tool.
// ---------------------------------------------------------------------------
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
      "Shows an account card under your reply. Works only after identity verification.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_lending_status",
    description:
      "Data connector: the verified customer's mortgage status and any loans with Northlake (balance, payment " +
      "status, payments made). Shows a lending card under your reply. Works only after identity verification.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const NOT_VERIFIED = {
  error: "not_verified",
  message:
    "Identity verification is required before any account data can be shared. No data was returned. " +
    "Ask for the email on file and call start_verification.",
};

// Run one tool call. Returns { content, is_error? } for Claude. Cards to show go
// in `out.cards` and the OTP form in `out.otp`; card data always comes from the
// customer records, never from Claude.
function runTool(name, input, session, out) {
  if (name === "search_knowledge") {
    const query = String(input?.query ?? "").slice(0, 200);
    const results = searchKnowledge(query);
    logActivity(
      session,
      "knowledge",
      `Knowledge search: "${query}" → ${results.length ? results.map((r) => r.title).join(", ") : "no match"}`,
      results.length ? "ok" : "fail"
    );
    return { content: JSON.stringify({ count: results.length, articles: results }) };
  }

  if (name === "start_verification") {
    if (session.auth === "verified") {
      return { content: JSON.stringify({ status: "already_verified" }) };
    }
    if (session.auth === "locked") {
      logActivity(session, "verification", "Verification: refused (locked)", "blocked");
      return { content: JSON.stringify({ status: "locked" }), is_error: true };
    }
    const customer = findCustomerByEmail(input?.email);
    if (!customer) {
      logActivity(session, "verification", "Verification: email not found", "fail");
      return { content: JSON.stringify({ status: "email_not_found" }) };
    }
    session.auth = "pending";
    session.pendingCustomerId = customer.id;
    const masked = maskEmail(customer.email);
    out.otp = { maskedEmail: masked };
    logActivity(session, "verification", `Verification: code sent to ${masked}`, "ok");
    return { content: JSON.stringify({ status: "code_sent", sent_to: masked }) };
  }

  if (name === "get_account_summary" || name === "get_lending_status") {
    if (session.auth !== "verified") {
      logActivity(session, "connector", `Data connector: ${name} blocked (not verified)`, "blocked");
      return { content: JSON.stringify(NOT_VERIFIED), is_error: true };
    }
    const customer = getCustomer(session.customerId);
    const isAccounts = name === "get_account_summary";
    const data = isAccounts ? accountSummary(customer) : lendingStatus(customer);
    const kind = isAccounts ? "accounts" : "lending";
    if (!out.cards.some((c) => c.kind === kind)) out.cards.push({ kind, ...data });
    logActivity(session, "connector", `Data connector: ${name}`, "ok");
    return { content: JSON.stringify(data) };
  }

  return { content: `Unknown tool: ${name}`, is_error: true };
}

// ---------------------------------------------------------------------------

// Load an agent's system prompt from agents/<name>.md.
function loadAgentPrompt(name) {
  if (!/^[a-z0-9-]+$/i.test(name)) return null;
  const file = path.join(AGENTS_DIR, `${name}.md`);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, "utf8");
}

// Add the verification status to the end of the system prompt. This comes from
// the server's session, so nothing typed in the chat can change it.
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
    note = "NOT VERIFIED. The visitor is anonymous. The account tools will refuse until they verify.";
  }
  return `${systemPrompt.trimEnd()}\n\nVerification status (from the bank's system, not the visitor):\n${note}`;
}

// Check that the history from the browser has the shape the API expects.
function isValidHistory(messages) {
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 100 &&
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
app.use(express.json());
app.use(express.static(path.join(here, "public")));

// Start a new chat session.
app.post("/api/session", (req, res) => {
  const session = newSession();
  logActivity(session, "session", "Chat started: anonymous visitor", "info");
  res.json({ sessionId: session.id, agent_view: agentView(session) });
});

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
    return reply("verified", { firstName: firstName(customer) });
  }

  session.failedAttempts++;
  if (session.failedAttempts >= MAX_OTP_ATTEMPTS) {
    session.auth = "locked";
    session.pendingCustomerId = null;
    logActivity(session, "verification", `Verification: locked after ${MAX_OTP_ATTEMPTS} failed attempts`, "blocked");
    return reply("locked");
  }
  const attemptsLeft = MAX_OTP_ATTEMPTS - session.failedAttempts;
  logActivity(session, "verification", `Verification: wrong code (${session.failedAttempts} of ${MAX_OTP_ATTEMPTS})`, "fail");
  return reply("invalid", { attemptsLeft });
});

app.post("/api/chat", async (req, res) => {
  const { messages: history, sessionId } = req.body || {};

  const session = getSession(sessionId);
  if (!session) return res.status(400).json({ error: "Your session has expired. Please start over." });
  const agentPrompt = loadAgentPrompt(AGENT);
  if (!agentPrompt) return res.status(500).json({ error: "Agent prompt is missing." });
  if (!isValidHistory(history)) return res.status(400).json({ error: "Invalid message history." });

  // Copy the browser's history; tool calls and results get appended to this copy.
  const messages = history.map((m) => ({ role: m.role, content: m.content }));
  // Built once per message and kept fixed through the tool loop: Claude's thinking
  // blocks are tied to the system prompt, so changing it mid-loop is rejected.
  // (start_verification's result tells Claude a code was sent; "verified" only
  // ever changes in /api/verify, between messages.)
  const systemPrompt = withSessionNote(agentPrompt, session);
  const out = { cards: [], otp: null };
  // Everything the browser gets back, apart from the reply text.
  const extras = () => ({ cards: out.cards, otp: out.otp, agent_view: agentView(session) });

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
        return res.json({
          reply: "Sorry, I can't help with that. Is there something else I can do for you?",
          ...extras(),
          cards: [],
        });
      }

      if (response.stop_reason !== "tool_use") {
        // Final answer: keep only the text blocks.
        const reply = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("")
          .trim();
        return res.json({ reply: reply || "Here's what I found.", ...extras() });
      }

      // Claude asked for tools. Add its turn to the conversation unchanged,
      // run every tool it asked for, and send all results back in one message.
      messages.push({ role: "assistant", content: response.content });
      const toolResults = response.content
        .filter((block) => block.type === "tool_use")
        .map((block) => {
          const result = runTool(block.name, block.input, session, out);
          console.log(`[${AGENT}] tool ${block.name}${result.is_error ? " (refused)" : ""}`);
          return { type: "tool_result", tool_use_id: block.id, ...result };
        });
      messages.push({ role: "user", content: toolResults });
    }

    console.error(`[${AGENT}] stopped after ${MAX_TOOL_ROUNDS} tool rounds`);
    res.json({ reply: "Sorry, I got a bit tangled up there. Could you rephrase that?", ...extras() });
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
