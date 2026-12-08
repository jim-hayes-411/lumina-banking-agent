// crm/salesforce.js — Salesforce REST API adapter.
// Auth: OAuth 2.0 Client Credentials flow against an External Client App (see README).
// The access token is cached in memory and refreshed when it expires or Salesforce
// rejects it (HTTP 401), so most syncs are a single API call.

export const name = "salesforce";
export const label = "Salesforce";

const TIMEOUT_MS = 10_000;
const TOKEN_MAX_AGE_MS = 30 * 60 * 1000; // re-fetch well before the org's session timeout

const config = () => ({
  loginUrl: (process.env.SF_LOGIN_URL || "").replace(/\/+$/, ""),
  clientId: process.env.SF_CLIENT_ID || "",
  clientSecret: process.env.SF_CLIENT_SECRET || "",
  version: process.env.SF_API_VERSION || "v62.0",
});

export class SalesforceError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Token cache
// ---------------------------------------------------------------------------
let cached = null; // { accessToken, instanceUrl, fetchedAt }
let inflight = null;

async function getToken({ force = false } = {}) {
  if (!force && cached && Date.now() - cached.fetchedAt < TOKEN_MAX_AGE_MS) return cached;
  if (inflight) return inflight;
  inflight = (async () => {
    const { loginUrl, clientId, clientSecret } = config();
    if (!loginUrl || !clientId || !clientSecret) {
      throw new SalesforceError("Salesforce is not configured (SF_LOGIN_URL, SF_CLIENT_ID, SF_CLIENT_SECRET)", { code: "not_configured" });
    }
    let res;
    try {
      res = await fetch(`${loginUrl}/services/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new SalesforceError(`Auth request failed: ${err.message}`, { code: "network" });
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      cached = null;
      throw new SalesforceError(`Auth failed: ${body.error_description || body.error || `HTTP ${res.status}`}`, {
        status: res.status,
        code: body.error || "auth_failed",
      });
    }
    cached = { accessToken: body.access_token, instanceUrl: body.instance_url, fetchedAt: Date.now() };
    return cached;
  })();
  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

// One REST call; on 401 (expired/revoked session) get a fresh token and retry once.
async function request(method, apiPath, payload, retried = false) {
  const token = await getToken({ force: retried });
  let res;
  try {
    res = await fetch(`${token.instanceUrl}/services/data/${config().version}${apiPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token.accessToken}`,
        "content-type": "application/json",
        // Save even if a duplicate rule only *alerts* (e.g. Dana's email on an earlier lead).
        "Sforce-Duplicate-Rule-Header": "allowSave=true",
      },
      body: payload && JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new SalesforceError(`Request failed: ${err.message}`, { code: "network" });
  }
  if (res.status === 401 && !retried) return request(method, apiPath, payload, true);
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const first = Array.isArray(body) ? body[0] : body;
    throw new SalesforceError(`${first?.errorCode || `HTTP ${res.status}`}: ${first?.message || "request failed"}`, {
      status: res.status,
      code: first?.errorCode,
    });
  }
  return { body, instanceUrl: token.instanceUrl };
}

async function create(sobject, record) {
  const { body, instanceUrl } = await request("POST", `/sobjects/${sobject}/`, record);
  return { id: body.id, url: `${instanceUrl}/lightning/r/${sobject}/${body.id}/view` };
}

// ---------------------------------------------------------------------------
// Mapping our lead / escalation objects to Salesforce fields
// ---------------------------------------------------------------------------
const cut = (s, n) => (s == null ? null : String(s).slice(0, n));

export function toSalesforceLead(lead) {
  const appt = lead.Appointment__c;
  return {
    FirstName: cut(lead.FirstName, 40),
    LastName: cut(lead.LastName || lead.FirstName || "Unknown", 80),
    Email: lead.Email,
    Company: "Individual",
    LeadSource: "Lumina Chat",
    Status: lead.Status,
    Description: cut(lead.Description, 32000),
    Product_Interest__c: cut(lead.Product_Interest__c, 100),
    Procedure__c: cut(lead.Procedure__c, 50),
    Qualification__c: cut(
      Object.entries(lead.Qualification__c || {}).map(([k, v]) => `${k}: ${v}`).join("\n"),
      32768
    ),
    Contact_Consent__c: Boolean(lead.Contact_Consent__c),
    Preferred_Contact__c: cut(lead.Preferred_Contact__c, 255),
    Appointment__c: appt ? cut(`${appt.Label} with ${appt.Specialist}, ${appt.Title} (${appt.Start})`, 255) : null,
    Existing_Customer__c: Boolean(lead.Existing_Customer__c),
    Conversation_Transcript__c: cut(lead.Conversation_Transcript__c, 131072),
  };
}

export function toSalesforceCase(escalation, { topic } = {}) {
  return {
    SuppliedName: cut(escalation.Customer__c, 80),
    SuppliedEmail: escalation.Email__c || null,
    Origin: "Lumina Chat",
    Status: "New",
    Subject: cut(`Lumina escalation: ${topic || escalation.Reason__c}`, 255),
    Description: cut(escalation.Description, 32000),
    Conversation_Transcript__c: cut(escalation.Conversation_Transcript__c, 131072),
  };
}

export async function createLead(lead) {
  return create("Lead", toSalesforceLead(lead));
}

export async function createCase(escalation, options) {
  return create("Case", toSalesforceCase(escalation, options));
}

export async function closeCase(id) {
  await request("PATCH", `/sobjects/Case/${id}`, { Status: "Closed" });
}
