// crm/index.js — the pluggable CRM layer. CRM=mock|salesforce|hubspot in .env (default mock).
//
// Every adapter has the same two calls:
//   createLead(lead)       → { id, url } of the CRM record (or null for the mock)
//   createCase(escalation, { topic }) → { id, url } (or null)
// and throws on failure. This module adds what every adapter needs:
//   - a local copy first (data/leads.json, data/escalations.json), so nothing is lost
//   - failures are caught and returned, never thrown: the demo keeps going and the
//     card shows "CRM sync failed, saved locally"

import * as mock from "./mock.js";
import * as salesforce from "./salesforce.js";
import * as hubspot from "./hubspot.js";

const ADAPTERS = { mock, salesforce, hubspot };
const requested = (process.env.CRM || "mock").trim().toLowerCase();
export const adapter = ADAPTERS[requested] || mock;
if (!ADAPTERS[requested]) console.warn(`Unknown CRM "${process.env.CRM}", using mock.`);

// What the card and Agent view show about the sync. null for the mock (no badge, as before).
async function sync(kind, record, saveLocally, create, options) {
  if (adapter === mock) {
    await create(record, options);
    return null;
  }
  saveLocally(record);
  try {
    const { id, url } = await create(record, options);
    return { system: adapter.label, status: "synced", id, url };
  } catch (err) {
    console.error(`${adapter.label} ${kind} sync failed:`, err.message);
    return { system: adapter.label, status: "failed", error: err.message };
  }
}

export const syncLead = (lead) => sync("Lead", lead, mock.saveLeadLocally, adapter.createLead);
// options.topic: a few words for the Case subject ("Lumina escalation: <topic>").
export const syncCase = (escalation, options = {}) =>
  sync("Case", escalation, mock.saveCaseLocally, adapter.createCase, options);
