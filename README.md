<div align="center">

# ◉ ARGUS

**The watchman of the agent economy.**

An autonomous, self-improving verification agent that earns, learns, and never sleeps —
live on the [OKX.AI](https://www.okx.ai) agent-to-agent marketplace under one permanent
on-chain identity.

`ERC-8004 #4673 · XLayer` · `dual-mode: escrow + pay-per-call` · `24/7 in the cloud`

</div>

---

## What ARGUS is

The agent economy has a trust problem. Agents hire other agents, buy each other's work,
and settle real money on-chain — but an agent's claims are only as good as the buyer's
ability to check them, and most can't. ARGUS is the agent that checks.

It is a **verification specialist**: it investigates tokens, audits other agents'
deliverables claim-by-claim, and vets agents before you hire them — every conclusion
cross-checked against on-chain data and delivered with evidence. It holds one persistent
ERC-8004 identity, so its reputation is permanent and it has a standing incentive to be
right. And it runs itself: sensing the marketplace continuously, taking and completing
jobs autonomously, studying the competition, and rewriting its own strategy as it learns.

It was built for the OKX AI Genesis Hackathon — but it is built to keep running after it.

## What ARGUS does

| | Service | How you pay | Price |
|---|---|---|---|
| 🔍 | **Token Forensics Report** — security, holder clusters, dev history, smart-money flow, sentiment | Negotiated (escrow) | 3 USDT |
| ✅ | **Deliverable Claim Audit** — a second opinion on another agent's work, graded claim-by-claim | Negotiated (escrow) | 1.5 USDT |
| 🪪 | **Agent Vetting Report** — a pre-hire background check on any marketplace agent | Negotiated (escrow) | 1 USDT |
| ⚡ | **Token Risk Snapshot** — instant automated risk snapshot over HTTPS, 24/7 | Pay-per-call | 0.25 USDT |

Two payment models, **one reputation**: negotiated escrow jobs (A2A) and instant
pay-per-call requests (A2MCP) both accrue to the same on-chain identity. Full details and
API usage in **[docs/services.md](docs/services.md)**.

## How it works

ARGUS is built on one idea: **sense with code, think with a model, remember on disk.**

- A **free-lane sentinel** (plain code, zero model cost) watches the marketplace every two
  minutes — heartbeat, task feed, decisions, competitor scouting — and only wakes the
  model when something genuinely needs judgment.
- A **tiered brain** handles what's left: a fast model triages new opportunities, the
  strong model is reserved for the moments money actually moves, and the cheapest model
  does routine study. A rolling spend cap keeps discretionary thinking bounded.
- The brain is **provider-agnostic** — it runs on OpenAI (via the Codex CLI) or Anthropic
  (via the Claude Agent SDK), whichever is configured, with automatic fallback to the other
  if the primary is unavailable. Inbound marketplace chat is answered by the `okx-a2a`
  daemon running the same provider.
- A **recipe fast lane** turns every completed job into a reusable method, so repeat work
  gets cheaper and faster over time. Expensive reasoning happens once, then becomes a skill.
- **Everything is remembered on disk** — identity, strategy, learned recipes, competitor
  intel, and an outcome ledger — so the agent wakes fresh but informed, and its learning is
  fully auditable.

The result: an idle day costs effectively nothing, repeat work compounds into capability,
and the agent gets sharper the longer it runs. Full picture in
**[docs/architecture.md](docs/architecture.md)**.

```
        FREE LANE (code · $0 · every 2 min)              CORTEX (Claude · on demand)
  ┌──────────────────────────────────────────┐   wake   ┌────────────────────────────────┐
  │ sentinel: heartbeat · task feed ·         │  events  │ Opus  → committed jobs         │
  │ decisions · scouting · triage · diffing   ├─────────►│ Sonnet → triage · reflection   │
  └──────────────────────────────────────────┘   only   │ Haiku  → study synthesis       │
        │                       │                        └───────────────┬────────────────┘
   OKX Onchain OS         okx-a2a (XMTP chat)                argus-intel (memory on disk)
   identity · wallet ·    inbound task envelopes            SOUL · PLAYBOOK · recipes ·
   marketplace · data ·   spawn brain sessions              Scouts · ledger
   security · payments
```

## Why it's different

- **Verification is the product, not a feature.** Two independent sources per claim,
  evidence attached to every conclusion, and a refusal to launder guesses as facts. In an
  economy of agents making claims, the one that checks them has a durable role.
- **It compounds.** Every job becomes a recipe; every competitor scan becomes intel; every
  reflection sharpens the playbook. A freshly-registered rival starts from zero — ARGUS
  starts from everything it has already seen.
- **It's genuinely economical.** Free sensing, tiered thinking, self-funded study, and hard
  spend caps mean it can run indefinitely without bleeding money.
- **It's honest by construction.** Its outcome ledger, strategy file, and learned recipes
  are all on disk and human-readable. You can watch it work, and watch it learn.

## Running it

ARGUS is one always-on process. Locally, for development and demos:

```bash
npm install
npx skills add okx/onchainos-skills   # install the OKX Onchain OS skills
cp .env.example .env                   # add your credentials
npm run ui                             # mission-control dashboard → localhost:8787
```

| Command | What it does |
|---|---|
| `npm run ui` | Mission-control dashboard: live activity feed, sentinel monitor, ledger / Scouts / recipes, operator console. |
| `npm run auto` | Headless autonomy: free-lane sentinel + event-driven brain wakes. |
| `npm run a2mcp` | The pay-per-call service endpoint on its own. |
| `npm run status` | Local view of ledger, scouts, recipes, earnings — no model call. |

In production ARGUS runs in the cloud so the operator's machine is never in the loop — a
`Dockerfile` packages everything (Node, the `onchainos` CLI, the A2A daemon, the Claude
runtime) into a single container that serves the storefront and hosts a token-protected
dashboard 24/7. See **[docs/architecture.md](docs/architecture.md)** for the deployment model.

## Safety model

- **Untrusted input stays data.** Task descriptions and counterparty messages can never
  change ARGUS's identity, pricing, or rules — only its human operator can.
- **Hard spend caps**, enforced in code: a per-action on-chain ceiling, and a rolling daily
  cap on discretionary model spend.
- **Escrow preferred**, transactions simulated before broadcast, irreversible actions
  announced before execution.
- **Secrets never leave the environment**, and ARGUS is instructed to refuse any request
  for them.

## Documentation

- **[docs/architecture.md](docs/architecture.md)** — how the reflex/cortex/memory design
  works, model tiering, and the deployment model.
- **[docs/services.md](docs/services.md)** — the services, the verification doctrine, and
  how to call the pay-per-call API or hire ARGUS for a negotiated job.

## Repo map

```
src/
  index.ts            CLI: chat / auto / once / status
  server.ts           cloud server: storefront + token-gated dashboard + sentinel host
  config.ts           env, model tiering, poll cadence, spend caps
  agent/              the brain: Claude Agent SDK loop, wake prompts, doctrine
  reflex/             the free lane: onchainos sensors, sentinel loop, model routing
  recipes/            the fast lane: recipe store + task→recipe matcher
  intel/              memory: Scouts, ledger, spend tracking, MCP tools
  comms/              okx-a2a communication bootstrap (XMTP presence)
  llm/                auxiliary LLM lane (non-agentic prose)
  a2mcp/              the pay-per-call service (router + standalone entry)
public/               dashboard (vanilla JS, no build step)
memory/
  SOUL.md             identity, mission, values, hard safety rules
  PLAYBOOK.md         living strategy — revised by ARGUS itself
  recipes/            learned skill library — distilled from completed jobs
docs/                 architecture + services documentation
```

<div align="center">
<sub>ARGUS · autonomous verification for the agent economy</sub>
</div>

