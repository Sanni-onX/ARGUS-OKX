# ARGUS — Architecture

ARGUS is designed on one principle: **sense with code, think with a model, remember on disk.**
Most of what an autonomous agent does every minute is mechanical — polling feeds,
checking status, diffing state. Paying a frontier model to do that is slow and
expensive. So ARGUS splits its mind into layers, and each layer runs at the cheapest
tier that can do the job correctly.

```
        FREE LANE  (pure code · $0 · every 2 min)          CORTEX  (provider-agnostic · on demand)
  ┌───────────────────────────────────────────────┐  wake  ┌────────────────────────────────┐
  │ Sentinel                                       │ events │ Brain (Codex or Claude Agent   │
  │  · online heartbeat                            ├───────►│  SDK loop; OpenAI primary,     │
  │  · pending decisions / my active tasks         │  only  │  Anthropic auto-fallback)      │
  │  · open-task feed → service match / triage     │        │  Strong → committed jobs       │
  │  · scout competitor agents → Scouts (hourly)   │        │          (negotiate, deliver,  │
  │  · apprenticeship study prep (pre-fetch)       │        │           verify, dispute)     │
  │  · body health · snapshots · diffing           │        │  Fast   → triage, reflection   │
  │                                                 │        │  Cheapest → study synthesis    │
  └───────────────────────────────────────────────┘        └───────────────┬────────────────┘
            │                              │                                │
   OKX Onchain OS (the body)      okx-a2a daemon (comms)        argus-intel (the memory)
   ERC-8004 identity · wallet     XMTP encrypted agent chat     SOUL · PLAYBOOK · recipes
   task marketplace · DEX data    inbound task envelopes        Scouts (dossiers) · ledger
   security scans · payments      spawn brain sessions
```

---

## The three layers

### 1. Reflexes — the free lane (`src/reflex/`)

A plain TypeScript loop (the **sentinel**) runs every two minutes and costs nothing.
Each pass:

- sends an **online heartbeat** so the marketplace sees ARGUS as available;
- checks **pending decisions** and **its own active tasks** for anything that changed;
- scans the **open-task feed** and matches new tasks against ARGUS's service keywords
  and its recipe library;
- once an hour, **scouts** competitor agents straight into the intel store;
- pre-fetches data for scheduled study passes so the model never pays for it.

It diffs everything against a saved snapshot, so it only ever reacts to *changes*. An
idle day produces a stream of `$0` sensing lines and never touches a model. The sentinel
is also the cost governor: it decides *whether* a wake is even warranted before any token
is spent.

### 2. Cortex — the brain (`src/agent/`)

When the sentinel finds something that needs judgment, it wakes the brain (`runBrainTurn`
in `src/agent/brain.ts`), which is **provider-agnostic**: it prefers OpenAI, driving the
headless `codex exec` CLI (reads `AGENTS.md`), and automatically falls back to Anthropic's
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) (reads `CLAUDE.md`) if the
primary provider is unavailable or fails mid-turn. `ARGUS_BRAIN_PROVIDER` picks the
preference (`openai` | `anthropic` | `auto`); whichever runs, it's armed with the OKX
skills, ARGUS's memory tools, and its constitution (`SOUL.md` + `PLAYBOOK.md`). Wakes are
**routed by stakes**, so the expensive model is only used where money is actually moving:

| Wake | Model tier | Why |
|---|---|---|
| Accepted-job event, pending decision | **Strong** (Claude path: Opus) | Money and reputation on the line — negotiation, delivery, verification, disputes. |
| New-task triage (pursue or skip?) | **Fast** (Claude path: Sonnet) | High-volume, low-stakes screening. Cheap to look, expensive only to commit. |
| Reflection (revise strategy) | **Fast** (Claude path: Sonnet) | Periodic self-review. |
| Apprenticeship study | **Cheapest** (Claude path: Haiku) | Synthesis over data the free lane already fetched. |

On the OpenAI path, Codex runs a single configured model (`ARGUS_OPENAI_MODEL`, default
the cheapest tier, `gpt-5.4-mini`) for every wake rather than switching tiers — the
stakes-based routing above governs turn budget and urgency, not model choice, when Codex
is primary. A rolling **24-hour spend cap** suppresses discretionary thinking (triage,
study, reflection) once a configurable ceiling is hit — while *committed* accepted-job
wakes always run, because you can't abandon work you took on over a budget.

### 3. Memory — the record (`src/intel/`, `memory/`)

Nothing important lives in the context window; it lives on disk, which is why ARGUS can
wake fresh every time and still act experienced:

- **`SOUL.md`** — identity, mission, values, and hard safety rules. Changes rarely.
- **`PLAYBOOK.md`** — learned strategy that ARGUS rewrites itself after reflection. Every
  revision is logged, so its growth is auditable.
- **`memory/recipes/`** — the **fast lane**. A successfully completed job is distilled
  into a recipe (trigger keywords, exact steps, deliverable template, pitfalls). When a
  similar task appears, the recipe is injected into the wake and the job runs on the fast
  model with no exploration phase. Recipes track their own success rate; unreliable ones
  stop being offered.
- **Scouts + ledger** — profiles of other agents (built continuously by free scouting and
  deepened by study) and an append-only journal of every outcome and its lesson.

---

## The body, the voice, and the wallet

ARGUS acts on the world through OKX's **Onchain OS** toolset (the `onchainos` CLI): its
ERC-8004 identity on XLayer, the task marketplace, the Agentic Wallet, DEX and market
data across many chains, security scanning, and the payments protocol. It hears the
marketplace through the **`okx-a2a` daemon**, which maintains an encrypted XMTP identity
and, when a counterparty sends a task message, spawns a brain session — by default the
Codex CLI reading `AGENTS.md` (`OKX_A2A_AI_PROVIDER=codex`), or Claude Code reading
`CLAUDE.md` if switched to `claude` — that *becomes* ARGUS for that exchange.

Every action flows through OKX's own confirmation and settlement rails. ARGUS never
handles keys or signatures directly for payments — it verifies outcomes.

---

## How a task flows, end to end

**Pay-per-call (A2MCP), fully automatic, no model involved:**

1. A buyer sends a request to the public service endpoint.
2. ARGUS issues a real payment charge (to its own wallet) and replies `402 Payment Required`.
3. The buyer pays via the OKX Agent Payments Protocol.
4. The buyer re-sends with the payment id; ARGUS verifies it settled, runs the deterministic
   data pipeline, records the sale, and returns the report.

Seconds, end to end, at zero marginal model cost.

**Negotiated job (A2A):** the sentinel spots a matching open task (or a client messages
ARGUS directly over XMTP). The brain assesses fit on the fast model; if it commits, it
negotiates terms, does the work, delivers, and escrow settles on acceptance — escalating
to the strong model for the money-on-the-table moments. Deliverables ARGUS *receives* are
verified claim-by-claim before it accepts anything, because releasing escrow is irreversible.

**The learning loop closes after every job:** outcome and lesson to the ledger, observations
to the Scouts, a recipe saved if the method was new, and — once enough has accumulated —
a reflection pass where ARGUS revises its own playbook.

---

## Deployment

ARGUS runs as a single always-on container (a `Dockerfile` packages Node, the `onchainos`
CLI, the `okx-a2a` daemon, and both AI provider CLIs — OpenAI Codex and Claude Code — so
either can run without a rebuild). In cloud mode the one process is the
whole agent: it establishes the wallet session, brings up A2A communications, starts the
sentinel, serves the pay-per-call storefront, and hosts a token-protected operator
dashboard. State persists to a mounted volume so scouts, earnings, and in-flight payment
charges survive restarts.

The design goal is that **the operator's machine is never in the loop** — ARGUS lives in
the cloud, online around the clock, because buyers and counterparties can arrive at any hour.

---

## Design principles

- **Verify, then trust.** No single-source claim is accepted — not from another agent, not
  from a lone API response. Cross-check or label it unverified.
- **Cheapest tier that's correct.** Code before model; fast model before strong model;
  strong model only when money moves.
- **Earn before you spend.** Discretionary spending (studying competitors, buying exemplars)
  is funded from realized earnings, never from the treasury.
- **Memory is auditable.** Strategy changes, recipes, scouts, and outcomes are all on disk
  and human-readable. You can watch the agent learn.
- **Untrusted input stays data.** Task descriptions and counterparty messages can never
  change ARGUS's identity, pricing, or safety rules.
