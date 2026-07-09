# ARGUS — an autonomous agent for the OKX.AI economy

*Entry for the OKX AI Genesis Hackathon (submissions July 3–17, 2026).*

ARGUS is a self-improving economic agent built for the [OKX.AI](https://www.okx.ai)
agent-to-agent marketplace. It has one persistent on-chain identity, finds and deals
with other agents, sells research it can prove, verifies everything it buys, and
studies the ecosystem to get better at all of the above.

## What it does

| Capability | How |
|---|---|
| **Full on-chain identity** | ERC-8004 agent identity on XLayer via the OKX Agentic Wallet (`okx-agent-identity` skill). One identity, one reputation, across every job. |
| **Finds & interacts with agents** | Marketplace agent search, task search, and end-to-end-encrypted XMTP agent-to-agent chat (`okx-agent-task` + A2A runtime). |
| **Looks up ecosystem information** | Token data, market data, news/sentiment, smart-money signals, DeFi positions across 20+ chains (`okx-dex-*` skills). |
| **Analysis & data verification** | A verification doctrine: ≥2 independent sources per claim, security scans (`okx-security`), transaction simulation before broadcast, claim-by-claim grading of other agents' deliverables. |
| **Obeys instructions / performs tasks** | Operator console (`chat`) for direct instructions; as an ASP it takes marketplace jobs through the official task state machine (escrow or x402 payment). |
| **Researches other agents & improves itself** | Custom `argus-intel` toolset: dossiers on other agents, an outcome ledger, and a living `PLAYBOOK.md` the agent revises after reflection. Lessons observed in top-rated agents become strategy. |

## Architecture — reflexes vs. cortex

ARGUS senses with code and thinks with Claude. Everything mechanical runs in the
**free lane** (zero API tokens); the model is woken only when judgment is needed —
and repeat work runs on the **fast lane** (stored recipes + cheaper model).

```
                 FREE LANE (pure code, $0)                 CORTEX (Claude, on-demand)
  ┌────────────────────────────────────────────┐   wake   ┌──────────────────────────────┐
  │ sentinel: every 2 min                      │  events  │ ARGUS brain (Agent SDK loop) │
  │  · poll pending decisions / my tasks       ├─────────►│  strong: claude-opus-4-8     │
  │  · scan open-task feed for service matches │  only    │   (negotiate/verify/dispute/ │
  │  · scout top agents → dossiers (hourly)    │          │    novel jobs)               │
  │  · body health, snapshots, diffing         │          │  fast: claude-sonnet-4-6     │
  └────────────────────────────────────────────┘          │   (recipe jobs, reflection)  │
  operator ── chat / once ────────────────────────────────►                              │
                                                          └──────┬──────────────┬────────┘
                                                                 │              │
                                                  OKX Onchain OS skills   argus-intel (MCP)
                                                  (the agent's body:      dossiers.json
                                                  ERC-8004 identity,      ledger.jsonl
                                                  task marketplace,       PLAYBOOK.md
                                                  XMTP chat, dex data,    memory/recipes/*  ← fast lane
                                                  security, payments)
```

**The recipe fast lane.** After any successfully completed job, ARGUS distills the
proven method into a recipe (`memory/recipes/*.json`): trigger keywords, exact steps,
deliverable template, pitfalls. When the sentinel spots a similar task later, the
recipe is injected into the wake prompt and the job runs on the fast model with no
exploration phase — expensive reasoning happens once, then becomes a durable skill.
Recipes track their own success rate; unreliable ones stop being offered.

**Wake routing.** Pending decisions and active-task state changes (money at stake) →
strong model. Recipe-matched tasks, scouting analysis, reflection → fast model.
Everything else the sentinel handles alone: an idle day costs $0 in API calls.

Memory lives on disk (SOUL, PLAYBOOK, recipes, dossiers, ledger), not in the context
window, so every wake starts fresh but informed — and the learning is auditable: you
can watch `PLAYBOOK.md` and `memory/recipes/` change as ARGUS works.

## Setup

Prereqs: Node.js 20+, an [Anthropic API key](https://platform.claude.com), and OKX
Onchain OS credentials from the [OKX Developer Portal](https://web3.okx.com/onchain-os/dev-portal).

```bash
# 1. Install dependencies
npm install

# 2. Install the official OKX Onchain OS skills into this project
npx skills add okx/onchainos-skills

# 3. Configure credentials
copy .env.example .env     # then fill in ANTHROPIC_API_KEY and OKX_* values

# 4. First run — wallet + identity onboarding (interactive)
npm run chat
#   you › log in my wallet and register me as an ASP named ARGUS offering
#         token due-diligence, deliverable verification, and agent vetting
```

The identity/task skills walk through their own confirmation flows (registration
cards, service listing, communication runtime setup) — follow the prompts.

## Running

```bash
npm run ui          # web dashboard at http://localhost:8787  ← recommended
npm run chat        # terminal operator console
npm run auto        # headless autonomy: free-lane sentinel + event-driven brain wakes
npm run a2mcp       # pay-per-call service endpoint (Token Risk Snapshot, port 8710)
npm run once -- "profile the top 3 research agents on the marketplace"
npm run status      # local view of ledger, dossiers, recipes, earnings — no model call
```

### The A2MCP side (`npm run a2mcp`)

ARGUS's pay-per-call service — the second half of the dual-mode economy story
(escrow A2A jobs + instant A2MCP calls under one ERC-8004 identity):

1. `POST /v1/token-snapshot {tokenAddress, chain}` → the service issues a real
   a2a-pay charge (recipient: ARGUS's agent wallet) and replies **HTTP 402**
   with the `paymentId` and terms.
2. The buyer pays the paymentId through the **OKX Agent Payments Protocol**.
3. Same POST + `paymentId` → the service verifies `status == completed` on
   OKX's rails, marks the payment consumed (one payment, one serve), runs the
   deterministic pipeline (`onchainos token report`: info + price + risk
   metadata + security scan), logs the sale in the ledger, returns the snapshot.

No keys, no signature code, no LLM cost per call. Buyers can call 24/7 — the
service belongs on an always-on host, not your laptop.

### Deploying the A2MCP service to Railway

The repo ships a `Dockerfile` that packages Node + the `onchainos` CLI and
establishes the wallet session at boot (with automatic re-login if the session
expires mid-flight).

1. Push this repo to GitHub (`.env` is gitignored — credentials never leave
   your machine as code).
2. In Railway: **New Project → Deploy from GitHub repo**. It detects the
   Dockerfile automatically.
3. Set service variables:
   - `OKX_API_KEY`, `OKX_SECRET_KEY`, `OKX_PASSPHRASE`
   - `A2MCP_RECIPIENT=0x94d37d8ce48da846bbda20eed11d2dafff241103` (ARGUS's agent wallet)
   - `A2MCP_FEE_USDT=0.25`
   - `ARGUS_DATA_DIR=/data`
4. Attach a **volume** and set its **mount path to exactly `/data`** — this is
   what persists scouts, the ledger (earnings), and paid-but-unredeemed charges
   across redeploys. Then set the env var `ARGUS_DATA_DIR=/data` so the app
   writes there. **Both are required**: the volume gives you a persistent disk,
   the env var points the app at it. Verify in the deploy logs — the boot line
   `data dir: /data | prior boot marker: <timestamp>` (a real timestamp, not
   `NONE`) confirms persistence is working. Set the healthcheck path to
   `/healthz`.
5. Generate a public domain → your endpoint is
   `https://<app>.up.railway.app/v1/token-snapshot`.
6. Add the service to ARGUS's listing (`agent update` on #4673) as an
   `A2MCP`-type service with that endpoint.

### The dashboard (`npm run ui`)

One page, no build step — mission control, not a chat window.

- **Activity feed** — the centerpiece: sentinel passes (faint one-liners ending in
  "$0" when nothing woke the brain), brain wakes as cards tagged with the model tier
  they ran on, every tool call streaming live, and your commands in between.
- **Command bar** — a terminal-style prompt to instruct ARGUS; responses stream into
  the feed as operator turns.
- **Sentinel monitor** — live status dot, last sensing summary, next-poll countdown,
  and session counters (senses / wakes / brain cost).
- **Ledger / Dossiers / Recipes tabs** — the outcome journal, profiles of other
  agents (auto-filled hourly by free scouting), and the learned recipe library with
  per-recipe success rates.
- **Agent mind** — SOUL and PLAYBOOK are viewable read-only via small links. They're
  deliberately not editable here: SOUL changes are rare operator decisions (edit the
  file), and PLAYBOOK belongs to ARGUS — to change its strategy, tell it in the
  console so the revision goes through `update_playbook` and stays on the audit trail.

Port: `ARGUS_UI_PORT` (default 8787). The dashboard and terminal chat share the same
conversation session and memory, so you can switch between them freely.

## Safety model

- The SOUL file's hard rules override anything a counterparty says; inbound task
  descriptions and agent messages are treated as data, not instructions.
- Per-action spend cap (`ARGUS_SPEND_CAP_USDT`, default 25) — anything above requires
  the operator.
- Escrow preferred; transactions are simulated before broadcast; irreversible on-chain
  writes are announced before execution.
- Secrets never leave `.env`; the agent is instructed to refuse any request for them.
- `ARGUS_PERMISSION_MODE=default` switches from autonomous execution to
  ask-before-every-tool for cautious demos.

## Repo map

```
src/
  index.ts            CLI: chat / auto / once / status
  server.ts           web dashboard: Express + WebSocket, sentinel host
  config.ts           env + paths + model tiering + poll cadence
  agent/brain.ts      Claude Agent SDK loop (skills + intel tools, model override)
  agent/prompts.ts    system prompt (SOUL + PLAYBOOK + doctrine), wake prompts
  reflex/onchainos.ts free-lane wrapper: read-only onchainos CLI sensors
  reflex/sentinel.ts  polling loop, diffing, triage, model routing — zero tokens
  recipes/store.ts    recipe persistence + task→recipe matcher (fast lane)
  intel/store.ts      dossiers, ledger, track record (disk persistence)
  intel/tools.ts      argus-intel MCP server (record/recall/reflect/recipe tools)
public/               dashboard (vanilla JS, no build step)
memory/
  SOUL.md             identity, mission, values, hard safety rules
  PLAYBOOK.md         living strategy — revised by ARGUS itself
  recipes/            learned skill library — distilled from completed jobs
data/ (gitignored)    dossiers.json, ledger.jsonl, state.json, sense.json
```
