# Lumina: AI Banking Agent Demo (Northlake Bank)

Lumina is a consumer banking AI agent for a fictional bank, Northlake Bank. It takes a website
visitor through the full journey: answering FAQs anonymously from an approved knowledge base,
verifying identity with a one-time passcode, pulling live account data through data connectors,
running configurable sales procedures (home equity, mortgage pre-qualification, refinancing, CDs),
and ending with a context-rich lead handed to a human specialist, created as a real Salesforce
Lead (or Case, for escalations) when the Salesforce integration is switched on. A live
"Agent view" panel shows what the agent is doing behind the conversation at every step.

## What it demonstrates

- **Knowledge-first answers.** General questions (hours, routing number, Zelle limits, disputes,
  lost cards, products) are answered only from `data/knowledge.json` via a search tool. If the
  answer isn't there, Lumina says so and offers a person instead of guessing.
- **OTP identity verification, enforced in code.** Account questions trigger a mock one-time
  passcode. The code goes from a secure form straight to the server and never enters the LLM
  conversation. Auth lives in a server-side session, so no prompt can talk the agent into
  sharing data. Three wrong codes lock the chat.
- **Data connectors.** `get_account_summary` and `get_lending_status` return account and loan
  data as cards built from bank records, not LLM text. Last 4 digits only.
- **Procedures as JSON config.** Each sales procedure is a file in `/procedures` with trigger
  intents, an eligibility rule, ordered steps, guardrails and an outcome (lead type + handoff
  target). The business logic lives in config, not in the prompt.
- **Server-side eligibility rules.** For example, *(home value × 0.80) − mortgage balance > $50K*
  is evaluated in code from customer records, never by the LLM.
- **One offer per session.** After showing account data, Lumina may make one soft, relevant offer
  if the customer is eligible. The server enforces the limit, and a declined offer is never repeated.
- **Consent capture.** Every procedure ends with an explicit "May a Northlake specialist contact
  you about this?" Only a recorded yes creates a lead.
- **Appointment booking.** A mock scheduling card with a fictional specialist and three time slots.
- **Context-rich handoff.** A Salesforce Lead-shaped object with qualification answers, consent,
  appointment, an AI-written summary for the specialist and the full transcript. It's shown in
  the Agent view and appended to `data/leads.json`. With `CRM=salesforce` it's also created as a
  real Salesforce Lead, and the card links to the record.
- **Human escalation.** "Talk to a person" at any point creates a service-escalation case with a
  summary, verified status, procedure progress and the transcript (a Salesforce Case with
  `CRM=salesforce`).
- **Live human handoff (optional).** With the Agent Workspace connected, an escalated chat is routed
  by skill to a human agent, who sees the summary, transcript and Agent view. The customer stays in
  the same window while the server relays messages instead of calling Claude. The agent can resolve
  the chat or hand it back with a note, and Lumina resumes the procedure where it stopped.
- **Pluggable CRM, fail-safe sync.** Leads and cases go through a small adapter layer
  (mock, Salesforce, HubSpot stub). If the CRM is down or rejects the record, the demo carries on:
  the card shows "CRM sync failed, saved locally" and the error is logged in the Agent view.
- **Code-level guardrail filter.** Beyond the prompt, any reply that quotes an interest rate, an
  approval amount or a borrowing amount is blocked before it reaches the customer, and the block
  is logged.
- **Agent view audit trail.** Identity state, customer profile, eligibility results, active
  procedure and step, offers made, declined or accepted, the lead or escalation, and a
  timestamped log of every knowledge search, verification step and connector call (including
  blocked ones).

## Demo script

Any 6-digit code verifies, except `000000`, which counts as a wrong code so you can demo the
lockout. Test emails are also listed under **Demo controls** in the Agent view.

| Persona | Email | Try this | What it shows |
|---|---|---|---|
| **Dana Morgan**, homeowner | `dana.morgan@example.com` | "Can you show me my mortgage details?" → verify → accept the home equity offer | Proactive offer from eligibility (est. equity > $50K), the `heloc_refi` procedure, consent, appointment with a loan officer, lead handoff. Say "just call me" instead of picking a time for a callback lead (`Open - Callback Requested`, no appointment) |
| **Sam Rivera**, renter with large savings | `sam.rivera@example.com` | "What are my balances?" → decline the CD offer → "I'm thinking about buying a home" | One-offer-per-session and decline handling, then a reactive `mortgage_prequal` procedure to a completed lead |
| **Chris Lee**, auto loan, mortgage elsewhere | `chris.lee@example.com` | "I'd like to look into refinancing" | Verify-first for personalized options, the `refi_external` procedure, lead handoff |

Also try:
- Asking about Zelle limits or HELOCs **without** verifying. You get knowledge-base answers and an offer to verify.
- Talking Lumina into showing a balance before verifying, or pushing for a rate or approval amount.
- Saying "talk to a person" mid-procedure to see the escalation.

## Architecture

```
┌──────────────┐  messages   ┌────────────────────────────┐  prompt + tools  ┌───────────┐
│   Browser    │ ──────────▶ │     Node.js / Express      │ ───────────────▶ │  Claude   │
│  chat + UI   │ ◀────────── │                            │ ◀─────────────── │   (LLM)   │
│  Agent view  │  reply,     │  sessions (auth, offers,   │    tool calls    └───────────┘
└──────┬───────┘  cards,     │  procedure step)           │
       │          agent view │  tool runner + guardrails  │
       │ OTP code,           └──────┬──────────┬──────────┘
       │ slot pick                  │          │
       └──(bypasses the LLM)──▶     ▼          ▼
                        ┌────────────────┐  ┌──────────────────────┐
                        │ data/          │  │ procedures/*.json    │
                        │ knowledge.json │  │ triggers, eligibility│
                        │ customers.json │  │ steps, guardrails,   │
                        │ leads.json     │  │ outcome              │
                        └────────────────┘  └──────────────────────┘
                                  ▲
               lead / escalation  │ always saved locally
                         ┌────────┴─────────┐   OAuth 2.0 client credentials   ┌─────────────┐
                         │ crm/index.js     │ ───────────────────────────────▶ │ Salesforce  │
                         │ CRM = mock |     │   REST: POST Lead / Case         │ Lead, Case  │
                         │ salesforce |     │ ◀─────────────────────────────── └─────────────┘
                         │ hubspot (stub)   │   record ID → card link
                         └──────────────────┘
```

- **The LLM decides what to say and which tool to call. The server decides what's allowed.**
  Verification, eligibility, the current procedure step, the one-offer limit and the guardrail
  filter all run in server code.
- **Pluggable CRM layer.** `crm/index.js` picks an adapter from `CRM` in `.env` (default `mock`).
  Each adapter implements `createLead(lead)` and `createCase(escalation)` and returns the record's
  ID and URL. The index saves a local copy first and catches every adapter error, so a CRM outage
  can never break the conversation. `crm/salesforce.js` uses the REST API with a cached access
  token that's refreshed on expiry or a 401. `crm/hubspot.js` is a stub showing where another
  CRM plugs in.
- The browser never sees the API key. The one-time code and the appointment choice go to their own
  endpoints, so they never pass through the LLM.

```
agents/lumina.md  Lumina's system prompt (persona, flow, guardrails)
procedures/       One JSON config per procedure
data/             Knowledge base and fictional customers (leads.json is written here)
public/           Chat window, cards and Agent view (vanilla HTML/CSS/JS)
crm/              CRM adapters: index.js (picker + fail-safe), mock.js, salesforce.js, hubspot.js (stub)
scripts/          sf-check.js: Salesforce connection and org-setup check
bank-data.js      Knowledge search and customer lookups
workspace-connector.js  Agent Workspace client and /api/handoff routes (no banking code)
procedures.js     Procedure loader, eligibility rules, step tracking, lead builder
server.js         Express server, sessions, verification, tool loop, guardrails
```

**Stack:** Node.js, Express, Anthropic Claude API (tool use), vanilla HTML/CSS/JS. No database:
sessions are in memory.

## Setup

Requires Node.js 20+ and an Anthropic API key.

```bash
git clone https://github.com/jim-hayes-411/lumina-banking-agent.git
cd lumina-banking-agent
npm install
cp .env.example .env        # then edit .env and add your ANTHROPIC_API_KEY
npm start
```

Open **http://localhost:3001**.

### Optional: Salesforce integration

By default (`CRM=mock`) leads are saved to `data/leads.json` only. To create real Salesforce
records, you need a Salesforce org (a free Developer Edition works).

**1. Customize Lead and Case** (Setup → Object Manager):

| Object | Change |
|---|---|
| Lead | Custom fields: `Product_Interest__c` (Text 100), `Procedure__c` (Text 50), `Qualification__c` (Long Text Area), `Contact_Consent__c` (Checkbox), `Preferred_Contact__c` (Text 255), `Appointment__c` (Text 255), `Existing_Customer__c` (Checkbox), `Conversation_Transcript__c` (Long Text Area, 131072). Add them to the Lead Layout. |
| Lead | Lead Source picklist value `Lumina Chat`; Lead Status value `Open - Callback Requested` (not Converted). For picklist values, the API Name must equal the label. |
| Case | Case Origin picklist value `Lumina Chat`; custom field `Conversation_Transcript__c` (Long Text Area, 131072) on the Case Layout. |

Give the System Administrator profile edit access to the new fields (the field wizard's
field-level security step).

**2. Create an External Client App** (Setup → External Client App Manager → New):
- Distribution State: **Local**. Enable OAuth, any callback URL (e.g. `https://localhost/callback`).
- OAuth scope: **Manage user data via APIs (api)** only.
- Check **Enable Client Credentials Flow** under Flow Enablement.
- **Policies** tab → Edit → OAuth Policies: check **Enable Client Credentials Flow** again and pick a
  **Run As** user (use the lookup; the username often isn't your email). Records are created as
  this user.
- **Settings** tab → OAuth Settings → **Consumer Key and Secret**.

**3. Fill in `.env`** (never commit it; it's gitignored):

```
CRM=salesforce
SF_LOGIN_URL=https://your-domain.my.salesforce.com   # Setup → My Domain → Current My Domain URL
SF_CLIENT_ID=<Consumer Key>
SF_CLIENT_SECRET=<Consumer Secret>
SF_API_VERSION=v68.0
```

**4. Check the connection**, then restart the server:

```bash
npm run sf:check    # gets a token, runs a query, and checks every field and picklist value
npm start           # logs "CRM: Salesforce"
```

New External Client Apps can take a few minutes before Salesforce accepts them (`invalid_client`
until then). Lead and Case cards then show **Synced to Salesforce**, the record ID and an
**Open record** link. To see the fail-safe, break `SF_CLIENT_SECRET`: the chat still works and the
cards say **CRM sync failed, saved locally** (local copies go to `data/leads.json` and
`data/escalations.json`).

## Human agent handoff

Optional. When a customer asks for a person, Lumina can send the chat to a separate Agent Workspace
app, where a human agent picks it up with the summary, transcript and Agent view already on screen.

The workspace has its own repo: [agent-workspace](https://github.com/jim-hayes-411/agent-workspace).

- **Routing:** each procedure's `outcome.skill` picks the queue. With no procedure running it's `banking.service`.
- **Live chat:** the customer stays in the same window. The server relays messages instead of calling
  Claude, and the page polls for replies every 2 seconds (production would use websockets).
- **Hand back:** the agent leaves a note and Lumina resumes the procedure where it stopped.
- **Resolve:** closes the chat, and sets the Salesforce Case to Closed when `CRM=salesforce`.
- **Containment:** each conversation is reported to the workspace once the customer sends a message, so its
  Reports page can show how many never needed a person. Only a random id and the start time are sent.
- **Workspace down:** Lumina says live chat isn't available and tries again the next time the customer asks.

To switch it on, set `WORKSPACE_URL` (e.g. `http://localhost:3100`) and `WORKSPACE_BOT_KEY` (lumina's key
from the workspace's `BOT_KEYS`) in `.env`, then restart. If either is blank, it's off.

## Screenshots

![OTP verification and the Agent view with customer profile and eligibility](docs/offer-verified.png)
*Identity verified by one-time code; the Agent view shows the customer profile and server-side eligibility results.*

![Appointment booked and the lead synced to a Salesforce Lead record](docs/salesforce-lead.png)
*Appointment booked with a specialist; the lead card syncs to Salesforce and the Lead record opens in Lightning.*

![Mid-procedure escalation to a person, created as a Salesforce Case](docs/escalation.png)
*Asking for a person mid-procedure escalates to a specialist and creates a Salesforce Case with full context.*

## Disclaimer

Northlake Bank, Lumina, the specialists and all customer data are **fictional**. The routing
number is a placeholder. Authentication is **mocked**: no codes are sent and any 6-digit code
works. This is a portfolio demo, **not production banking software**, and it isn't affiliated
with any real bank or CRM vendor. The optional Salesforce integration writes only to an org you
configure.

---

Built by Jim Hayes with AI-assisted development (Claude Code) ·
[linkedin.com/in/jim-hayes-4108129](https://www.linkedin.com/in/jim-hayes-4108129)
