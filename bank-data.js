// bank-data.js — the knowledge base (data/knowledge.json) and the customer
// records (data/customers.json). The server's tools call these functions;
// Claude never reads the files directly.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(here, "data", name), "utf8"));

// Load once when the server starts. (Restart the server after editing the data.)
const articles = readJson("knowledge.json").articles;
const customers = readJson("customers.json").customers;

// ---------------------------------------------------------------------------
// Knowledge base search
// ---------------------------------------------------------------------------

// Common words that say nothing about the topic.
const STOPWORDS = new Set(
  ("the a an and or but for with from what whats what's how do does did can could " +
    "would should is are was were be my your our me you i we it its to of in on at " +
    "about any there this that have has get much many when where which who why " +
    "tell know need want please thanks hi hello").split(" ")
);

// Lower-case words, with a plain trailing "s" dropped so "limits" matches "limit".
function words(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

// Pre-compute each article's searchable words once.
const indexed = articles.map((a) => ({
  article: a,
  strong: new Set(words([a.title, ...a.keywords].join(" "))),
  body: new Set(words(a.answer)),
}));

// Score each article: 3 points per query word in its title/keywords, 1 per word
// only in the answer text. Returns up to 3 articles that clear a minimum score,
// best first. An empty list means the knowledge base doesn't cover it.
export function searchKnowledge(query) {
  const q = [...new Set(words(query))];
  if (q.length === 0) return [];
  const scored = indexed
    .map(({ article, strong, body }) => {
      let score = 0;
      for (const w of q) score += strong.has(w) ? 3 : body.has(w) ? 1 : 0;
      return { article, score };
    })
    .filter((r) => r.score >= 3)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, 3).map(({ article }) => ({ id: article.id, title: article.title, answer: article.answer }));
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

export function findCustomerByEmail(email) {
  const e = String(email ?? "").trim().toLowerCase();
  return customers.find((c) => c.email === e) || null;
}

export function getCustomer(id) {
  return customers.find((c) => c.id === id) || null;
}

// "dana.morgan@example.com" → "d•••@example.com"
export function maskEmail(email) {
  const [user, domain] = String(email).split("@");
  return `${user[0]}•••@${domain}`;
}

export const firstName = (customer) => customer.name.split(" ")[0];

// Deposit accounts only: what get_account_summary returns and the card shows.
export function accountSummary(customer) {
  return {
    accounts: customer.accounts.map(({ type, name, last4, balance }) => ({ type, name, last4, balance })),
  };
}

// Mortgage and loans: what get_lending_status returns and the card shows.
export function lendingStatus(customer) {
  return {
    mortgage: { status: customer.mortgage.status, details: customer.mortgage.details },
    loans: customer.loans.map((l) => ({ ...l, paymentsRemaining: l.termMonths - l.paymentsMade })),
  };
}

// A short profile for the Agent view panel: no balances, just the relationship.
export function profileSummary(customer) {
  const products = customer.accounts.map((a) => a.name);
  if (customer.mortgage.status === "active_northlake") products.push("Mortgage");
  for (const l of customer.loans) products.push(l.name);
  const mortgageLabel = {
    none: "None",
    active_northlake: "With Northlake",
    other_lender: "With another lender",
  }[customer.mortgage.status];
  return {
    name: customer.name,
    email: maskEmail(customer.email),
    customerSince: customer.customerSince,
    products: products.join(", "),
    mortgage: mortgageLabel,
  };
}
