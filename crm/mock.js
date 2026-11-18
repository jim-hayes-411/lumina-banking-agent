// crm/mock.js — the local "CRM": leads are appended to data/leads.json (the demo's
// original behavior). Also used as the local copy when a real CRM is configured.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data");
export const LEADS_FILE = path.join(DATA_DIR, "leads.json");
export const CASES_FILE = path.join(DATA_DIR, "escalations.json");

function append(file, record) {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(list)) list = [];
  } catch {
    // no file yet (or unreadable): start a new list
  }
  list.push(record);
  fs.writeFileSync(file, JSON.stringify(list, null, 2) + "\n");
}

export const name = "mock";
export const label = "Local file";

export function saveLeadLocally(lead) {
  append(LEADS_FILE, lead);
}

export function saveCaseLocally(escalation) {
  append(CASES_FILE, escalation);
}

// The mock adapter: leads go to data/leads.json; escalations stay in the session
// (as before Phase 4). Nothing is "synced", so the cards show no CRM badge.
export async function createLead(lead) {
  saveLeadLocally(lead);
  return null;
}

export async function createCase() {
  return null;
}
