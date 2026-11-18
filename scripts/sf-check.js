// scripts/sf-check.js — check the Salesforce connection and org setup.
//   npm run sf:check
// Gets a token (Client Credentials flow), runs a simple query, and checks that the
// Lead/Case fields and picklist values the integration needs exist.
// Prints no secrets: only whether each variable is set.

import "dotenv/config";

const { SF_LOGIN_URL, SF_CLIENT_ID, SF_CLIENT_SECRET } = process.env;
const SF_API_VERSION = process.env.SF_API_VERSION || "v62.0";

const ok = (msg) => console.log(`  ✓ ${msg}`);
const bad = (msg) => console.log(`  ✗ ${msg}`);
let failures = 0;
const check = (cond, msg) => (cond ? ok(msg) : (failures++, bad(msg)));

console.log("Environment");
check(Boolean(SF_LOGIN_URL), `SF_LOGIN_URL ${SF_LOGIN_URL ? `= ${SF_LOGIN_URL}` : "is missing"}`);
check(Boolean(SF_CLIENT_ID), `SF_CLIENT_ID ${SF_CLIENT_ID ? "is set" : "is missing"}`);
check(Boolean(SF_CLIENT_SECRET), `SF_CLIENT_SECRET ${SF_CLIENT_SECRET ? "is set" : "is missing"}`);
console.log(`  · SF_API_VERSION = ${SF_API_VERSION}`);
if (failures) process.exit(1);

const base = SF_LOGIN_URL.replace(/\/+$/, "");

console.log("\nToken (Client Credentials flow)");
const tokenRes = await fetch(`${base}/services/oauth2/token`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "client_credentials", client_id: SF_CLIENT_ID, client_secret: SF_CLIENT_SECRET }),
});
const token = await tokenRes.json().catch(() => ({}));
if (!tokenRes.ok) {
  bad(`HTTP ${tokenRes.status}: ${token.error ?? ""} ${token.error_description ?? ""}`.trim());
  process.exit(1);
}
ok(`access token received (instance ${token.instance_url})`);

const api = async (p) => {
  const r = await fetch(`${token.instance_url}${p}`, { headers: { authorization: `Bearer ${token.access_token}` } });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${p} → HTTP ${r.status}: ${JSON.stringify(body)}`);
  return body;
};

console.log("\nAPI");
const versions = await api("/services/data/");
const latest = versions.at(-1).version;
ok(`latest API version in this org: v${latest} (using ${SF_API_VERSION})`);
const v = `/services/data/${SF_API_VERSION}`;
const userInfo = await api("/services/oauth2/userinfo");
ok(`running as: ${userInfo.preferred_username}`);
const org = await api(`${v}/query?q=${encodeURIComponent("SELECT Id, Name, OrganizationType FROM Organization")}`);
ok(`query OK: ${org.records[0].Name} (${org.records[0].OrganizationType}, ${org.records[0].Id})`);
const leads = await api(`${v}/query?q=${encodeURIComponent("SELECT COUNT() FROM Lead")}`);
ok(`Lead count: ${leads.totalSize}`);

async function checkObject(name, fields, picklists) {
  console.log(`\n${name} setup`);
  const d = await api(`${v}/sobjects/${name}/describe`);
  const byName = Object.fromEntries(d.fields.map((f) => [f.name, f]));
  for (const [field, type] of fields) {
    const f = byName[field];
    check(f && f.type === type && f.createable, `${field}${f ? ` (${f.type}${f.length ? `, ${f.length}` : ""}${f.createable ? "" : ", NOT writable"})` : " missing"}`);
  }
  for (const [field, value] of picklists) {
    const values = (byName[field]?.picklistValues ?? []).filter((p) => p.active).map((p) => p.value);
    check(values.includes(value), `${field} has value "${value}"`);
  }
}

await checkObject(
  "Lead",
  [
    ["Product_Interest__c", "string"],
    ["Procedure__c", "string"],
    ["Qualification__c", "textarea"],
    ["Contact_Consent__c", "boolean"],
    ["Preferred_Contact__c", "string"],
    ["Appointment__c", "string"],
    ["Existing_Customer__c", "boolean"],
    ["Conversation_Transcript__c", "textarea"],
  ],
  [
    ["LeadSource", "Lumina Chat"],
    ["Status", "Open - Not Contacted"],
    ["Status", "Open - Callback Requested"],
  ]
);
await checkObject("Case", [["Conversation_Transcript__c", "textarea"]], [["Origin", "Lumina Chat"], ["Status", "New"]]);

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
