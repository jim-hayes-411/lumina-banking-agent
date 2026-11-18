# bank-agent
# Northlake Bank: AI Agent Demo (Lumina)

A working prototype of a banking AI agent in a web chat window. It follows the pattern
modern AI customer agents use in financial services: answer from approved knowledge,
verify identity before anything personal, then use data connectors to answer about the
customer's own accounts.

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
- **Agent view panel**: live identity state, customer profile, and an activity log of every
  knowledge search, verification step and data connector call (including blocked ones).

## How it works

```mermaid
flowchart LR
    A[Browser chat window] -->|messages| B[Node.js / Express server]
    A -->|one-time code, bypasses LLM| V[/api/verify/]
    V --> S[(Session: auth state)]
    B -->|system prompt + verification status + tools| C[Claude API]
    C -->|tool calls| B
    B -->|search| K[(Knowledge base)]
    B -->|only if session verified| D[(Customer records)]
    B -->|reply, cards, Agent view| A
```

## Try it

| Email | Persona |
|---|---|
| `dana.morgan@example.com` | Homeowner, Northlake mortgage, healthy equity |
| `sam.rivera@example.com` | Renter, large idle savings balance, no loans |
| `chris.lee@example.com` | Auto loan with Northlake, mortgage elsewhere |

Any 6 digits verify, except `000000`, which counts as a wrong code so you can demo the lockout.

## Project structure

```
agents/lumina.md   Lumina's system prompt (persona, flow, guardrails)
data/             Knowledge base and fictional customer records
public/           Chat window UI and Agent view
bank-data.js      Knowledge search and customer lookups
server.js         Server, sessions, verification, Claude API calls, tools
```

## Run it locally

1. Run `npm install`
2. Copy `.env.example` to `.env` and add your Anthropic API key
3. Run `npm start` and open http://localhost:3001

## Roadmap

- Phase 2: procedures for mortgage/HELOC and CD lead generation, with handoff to sales

*Northlake Bank, its customers and all data are fictional. The routing number is a placeholder.*
