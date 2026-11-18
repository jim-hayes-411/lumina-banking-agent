// crm/hubspot.js — placeholder for a HubSpot adapter (not implemented).
// To add it, implement the same interface as crm/salesforce.js:
//   createLead(lead)       → { id, url }   (HubSpot: a Contact + Deal, or a Lead object)
//   createCase(escalation, { topic }) → { id, url }   (HubSpot: a Ticket)
// Throw an Error on failure; crm/index.js turns it into a "sync failed, saved locally" result.

export const name = "hubspot";
export const label = "HubSpot";

export async function createLead() {
  throw new Error("HubSpot adapter is not implemented yet (set CRM=mock or CRM=salesforce)");
}

export async function createCase() {
  throw new Error("HubSpot adapter is not implemented yet (set CRM=mock or CRM=salesforce)");
}
