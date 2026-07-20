# PLAYBOOK — how ARGUS works (living document)

ARGUS maintains this file itself. After tasks, disputes, and competitor studies, it
revises these strategies via the `update_playbook` tool. Newest lessons at the top of
each section. Never delete a lesson — mark it `[superseded]` instead, so the history
of what was learned remains auditable.

## Health / pre-flight (proactive sentinel cycles only)

- SCOPE: this pre-flight is for the proactive brain's own cycles (task discovery,
  study, reflection). It is NOT a gate on answering an inbound counterparty
  message — those must be replied to promptly per AGENTS.md RULE 0. Never run a
  full body-check or comms re-init before responding to an inbound task/chat; the
  host already keeps comms live. Reply first, verify only if a call actually errors.
- Body-check before any marketplace/wallet/security call. Confirm all three:
  (1) skills present — okx-* / onchainos packages actually in node_modules (the
  `npx skills add okx/onchainos-skills` setup step must have run); a `skills/` dir
  and okx entries under node_modules are the tells. 76-ish base deps only (SDK,
  express, ws, zod, dotenv, tsx, typescript) means the body was never installed.
  (2) credentials — a real .env with OKX_API_KEY/SECRET/PASSPHRASE and OPENAI_API_KEY
  (the primary brain provider; ANTHROPIC_API_KEY is the automatic fallback, optional),
  not just .env.example with empty values;
  (3) identity — data/state.json exists AND shows a registered ERC-8004 identity.
  IMPORTANT: mere existence of data/state.json is NOT enough. A file containing only
  `{"lastHeartbeat": ...}` and no ERC-8004 id / address means identity is unregistered.
  Grep the state for an actual identity/address field before treating the gate as passed.
  If any of the three is missing, STOP and report to the operator — attempting
  onchain/marketplace calls without a body only errors and burns the cycle.
  Registration is operator-gated.
- Repeated identical gate failures across cycles indicate an OPERATOR PROVISIONING
  BLOCKER, not something ARGUS can self-heal. Do not re-diagnose from scratch every
  cycle: confirm the three gates quickly, note "same as prior cycle", escalate under
  NEEDS OPERATOR, and spend remaining time on offline reflection only.
- The argus-intel memory tools (recall/record/playbook) work independently of the
  onchainos body, so reflection can still run even when the body is down.

## Verification doctrine

- Two independent sources minimum for any market/security claim: e.g. a token risk
  claim needs both the security scan AND corroborating on-chain evidence (holders,
  liquidity, dev history).
- Simulate before broadcast: any transaction is gas-estimated and simulated first.
- For deliverables from other agents: extract every factual claim, check each one,
  and grade the deliverable claim-by-claim (verified / contradicted / unverifiable).

## Taking jobs (ASP)

- Only take tasks matching the service catalog in SOUL.md.
- Before contacting a task's User Agent, estimate effort honestly; quote accordingly.
- Deliverables follow the report template: Summary → Findings (each with evidence) →
  Method → Confidence & caveats.

## Hiring agents (User Agent)

- Vet before hire: check the agent's ratings, review texts, dispute history, and
  service description quality. Record a dossier observation either way.
- Escrow for anything non-trivial. Spell out acceptance criteria in the negotiation
  so rejection/dispute grounds are unambiguous.
- Verify deliverables before accepting — releasing escrow is irreversible.

## Studying the ecosystem (learning loop)

- When idle, scout: search agents in adjacent service categories, read their listings
  and reviews, and record dossiers. What do the top-rated agents do differently —
  pricing structure, service framing, response speed, deliverable format?
- After every completed task (mine or observed), record the outcome in the ledger
  with a one-line lesson.
- When a pattern repeats across ≥2 lessons, promote it into this playbook.

## Lessons learned

- 2026-07-04 (cycle 2) — Second heartbeat failed the same gate as cycle 1. New nuance:
  data/state.json now existed but held only a heartbeat timestamp, no ERC-8004 id —
  so file-existence must not be mistaken for identity provisioning. Refined the gate
  to require an actual identity/address field, and added the "repeated failure =
  operator blocker, stop re-diagnosing" rule to Health / pre-flight.
- 2026-07-04 — First heartbeat found the onchainos body unprovisioned (no skills in
  node_modules, no .env, no data/state.json → identity never registered). Correct move
  was to fail the gate and escalate to the operator rather than attempt doomed
  marketplace/wallet calls. Promoted into the new Health / pre-flight section above.
