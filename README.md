# bank-agent
# Northlake Bank: AI Agent Demo (Lumina)

A working prototype of a banking AI agent in a web chat window. It follows the pattern
modern AI customer agents use in financial services: answer from approved knowledge,
verify identity before anything personal, use data connectors to answer about the
customer's own accounts, then run configured procedures that turn conversations into
qualified, context-rich leads for specialists.

## What it demonstrates

- **Anonymous FAQ tier**: Lumina answers general questions (hours, routing number, Zelle,
  disputes, lost cards, overdraft, products) only from `data/knowledge.json` via a
  `search_knowledge` tool. If the answer isn't there, Lumina says so and offers a person.
- **Identity verification (mock one-time code)**: account questions trigger a request for
  the email on file and a `start_verification` tool call. A secure code form appears in the
  chat. The code goes straight to `POST /api/verify` and never enters the conversation, so
  the LLM never sees it. Three wrong codes lock verification for the chat.
- **Verification enforced in code**: auth state lives in a server-side session. The data
  connector tools refuse unless that session is verified, whatever the conversation says.
  The verification status shown to the LLM comes from the server, not the chat.
- **Data connectors**: `get_account_summary` (checking/savings) and `get_lending_status`
  (mortgage and loans) render as cards built from the bank's records, never from LLM text.
  Last 4 digits only.
- **Procedures as configuration**: each procedure is a JSON file in `/procedures` with its
  trigger intents, eligibility rule, ordered steps, guardrails and outcome (lead type and
  handoff target). Lumina runs the active procedure one step at a time; the server tracks
  the current step. Add or change a procedure without touching the prompt or the code.
- **Eligibility computed in code**: rules like "(home value × 0.80) − mortgage balance >
  $50K" are evaluated by the server from customer records at verification, never by the LLM.
- **Reactive and proactive triggers**: asking about mortgages, equity, refinancing or CDs
  starts the matching procedure (after verification). After a data card, Lumina may make
  one soft offer if the customer is eligible. The server allows one per session, and a
  declined offer is never repeated.
- **Consent, appointment, lead**: every procedure ends with an explicit consent question.
  Yes → a mock appointment card with a fictional specialist → a Salesforce-style Lead (with an
  AI-written summary and the full transcript) in the Agent view and in `data/leads.json`.
- **Human escalation**: "talk to a person" at any point creates a service-escalation
  handoff with a summary, verified status, procedure progress and the transcript.
- **Guardrails in code as well as the prompt**: a reply that quotes a rate, an approval or a
  borrowing amount is replaced before it reaches the customer, and the block is logged.
- **Agent view panel**: identity state, customer profile, eligibility results, active
  procedure and step, offers made/declined/accepted, the lead or escalation, and an activity
  log of every step. **Demo controls** at the bottom: new session, test emails, and a
  read-only view of the procedure configs.

## How it works

```mermaid
flowchart LR
    A[Browser chat window] -->|messages| B[Node.js / Express server]
    A -->|one-time code, bypasses LLM| V[/api/verify/]
    A -->|appointment slot| AP[/api/appointment/]
    V --> S[(Session: auth, procedure, offers)]
    AP --> S
    B -->|system prompt + session status + tools| C[Claude API]
    C -->|tool calls| B
    B -->|search| K[(Knowledge base)]
    B -->|only if session verified| D[(Customer records)]
    P[(procedures/*.json)] -->|steps, eligibility rules, guardrails| B
    B -->|consented lead| L[(data/leads.json)]
    B -->|reply, cards, Agent view| A
```

## Try it

| Email | Persona |
|---|---|
| `dana.morgan@example.com` | Homeowner, Northlake mortgage, healthy equity → `heloc_refi` |
| `sam.rivera@example.com` | Renter, large idle savings balance, no loans → `deposit_growth`, `mortgage_prequal` |
| `chris.lee@example.com` | Auto loan with Northlake, mortgage elsewhere → `refi_external` |

Demo paths: Dana asks to see her mortgage, then accepts the home equity offer. Sam checks
balances, declines the CD offer, then says he's thinking about buying a home. Chris asks
about refinancing. Say "talk to a person" at any point to see an escalation.

Any 6 digits verify, except `000000`, which counts as a wrong code so you can demo the lockout.

## Project structure

```
agents/lumina.md  Lumina's system prompt (persona, flow, guardrails)
procedures/       One JSON config per procedure (triggers, eligibility, steps, outcome)
data/             Knowledge base and fictional customer records (leads.json is written here)
public/           Chat window UI and Agent view
bank-data.js      Knowledge search and customer lookups
procedures.js     Loads procedures, evaluates eligibility rules, tracks steps, builds leads
server.js         Server, sessions, verification, Claude API calls, tools
```

## Run it locally

1. Run `npm install`
2. Copy `.env.example` to `.env` and add your Anthropic API key
3. Run `npm start` and open http://localhost:3001

## Roadmap

- Real CRM integration (Salesforce Lead and Case objects are mocked today)
- Live handoff into an agent desk instead of the demo "connecting" message

*Northlake Bank, its customers and all data are fictional. The routing number is a placeholder.*
