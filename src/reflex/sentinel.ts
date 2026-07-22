/**
 * Sentinel — ARGUS's free lane.
 *
 * A pure-code loop that senses the marketplace on a timer (zero API tokens):
 * polls pending decisions, my active tasks, and the open-task feed; scouts and
 * mechanically records top agents into dossiers; and wakes the Claude brain
 * only when something actually needs judgment.
 */
import fs from "node:fs";
import path from "node:path";
import { CONFIG, PATHS } from "../config.js";
import {
  brainSpend24h,
  loadDossiers as loadDossiersForStudy,
  trackRecord,
  upsertDossier,
  readLedger,
} from "../intel/store.js";
import { findRecipes } from "../recipes/store.js";
import {
  activeTasks,
  bodyHealth,
  getMyAgents,
  pendingDecisions,
  runOnchainos,
  taskSearch,
  searchAgents,
  walletLogin,
  type TaskRow,
} from "./onchainos.js";

export interface WakeReason {
  kind: "decision" | "my_task_event" | "new_matching_task" | "reflect" | "study";
  detail: string;
  /** Task text for recipe matching / prompt context. */
  taskText?: string;
  /** Marketplace jobId (new_matching_task) — used to re-queue on wake failure. */
  jobId?: string;
  /** Matched recipe id (fast lane), if any. */
  recipeId?: string;
  /** true → use the strong model; false → fast model is fine. */
  highStakes: boolean;
}

/**
 * A failed wake must not silently consume a task's "new" status. Removing the
 * jobIds from the known set makes the next sensing pass re-match and retry.
 */
export function requeueTasks(jobIds: string[]): void {
  if (jobIds.length === 0) return;
  const snap = loadSnapshot();
  const drop = new Set(jobIds);
  snap.knownTaskIds = snap.knownTaskIds.filter((id) => !drop.has(id));
  saveSnapshot(snap);
}

export interface SenseReport {
  at: string;
  bodyOk: boolean;
  notes: string[];
  wake: WakeReason[];
}

interface Snapshot {
  knownTaskIds: string[];
  myTaskStatuses: Record<string, string>;
  decisionFingerprint: string;
  lastScoutAt?: string;
  scoutIndex: number;
  ledgerCountAtReflect: number;
  aspAgentId?: string;
  lastStudyAt?: string;
  /** Backoff gate for wallet relogin attempts — never retry more than once
   *  per WALLET_RELOGIN_BACKOFF_MIN, so a persistently broken login can't be
   *  hammered every 2-minute cycle (risk of tripping backend anti-abuse). */
  lastWalletReloginAttemptAt?: string;
  /** Recent new-task titles that did NOT match our services — demand-gap signal. */
  unmatchedTitles: string[];
}

function loadSnapshot(): Snapshot {
  try {
    return {
      scoutIndex: 0,
      unmatchedTitles: [],
      ...JSON.parse(fs.readFileSync(PATHS.senseSnapshot, "utf8")),
    };
  } catch {
    return {
      knownTaskIds: [],
      myTaskStatuses: {},
      decisionFingerprint: "",
      scoutIndex: 0,
      ledgerCountAtReflect: 0,
      unmatchedTitles: [],
    };
  }
}

function saveSnapshot(snap: Snapshot): void {
  fs.mkdirSync(path.dirname(PATHS.senseSnapshot), { recursive: true });
  fs.writeFileSync(PATHS.senseSnapshot, JSON.stringify(snap, null, 2));
}

/** Minimum minutes between wallet relogin attempts when the session is down —
 *  prevents hammering a broken login every 2min sensing cycle. */
const WALLET_RELOGIN_BACKOFF_MIN = 15;

const SCOUT_QUERIES = [
  "token research and due diligence",
  "data verification and audit",
  "wallet analysis",
  "market analysis report",
];

function taskText(t: TaskRow): string {
  return [t.title, t.description].filter(Boolean).join(" — ");
}

/** One full sensing pass. Pure code — costs no API tokens. */
export async function senseOnce(): Promise<SenseReport> {
  const report: SenseReport = { at: new Date().toISOString(), bodyOk: false, notes: [], wake: [] };
  const snap = loadSnapshot();

  // 0. Body provisioned at all?
  const health = await bodyHealth();
  if (!health.ok) {
    report.notes.push(`body down: ${health.problems.join("; ")}`);
    return report;
  }
  report.bodyOk = true;

  // 0b. Live wallet session — boot-time login only runs once, but the OKX
  // backend session has its own TTL. A container can run for days with no
  // crash and no deploy signal while the session has silently gone stale in
  // the background (a fresh `wallet status` check reports loggedIn:false —
  // not a command failure, so runOnchainos's error-retry doesn't catch it).
  // Re-check every sensing pass and heal here so heartbeat/task-feed/decisions
  // below always run against a live session instead of quietly going dark.
  // Backoff-gated: if login itself is broken (e.g. backend demands interactive
  // verification), retrying every 2min would hammer the login endpoint —
  // space attempts out instead of spamming.
  try {
    const status = await runOnchainos(["wallet", "status"], 20_000);
    const loggedIn = status.json?.data?.loggedIn === true || status.json?.loggedIn === true;
    if (!loggedIn) {
      const dueForRetry =
        !snap.lastWalletReloginAttemptAt ||
        Date.now() - Date.parse(snap.lastWalletReloginAttemptAt) > WALLET_RELOGIN_BACKOFF_MIN * 60_000;
      if (dueForRetry) {
        snap.lastWalletReloginAttemptAt = new Date().toISOString();
        const relogin = await walletLogin();
        report.notes.push(relogin ? "wallet: session re-established" : "wallet: relogin FAILED");
      } else {
        report.notes.push("wallet: no session (relogin backed off — see operator)");
      }
    }
  } catch {
    report.notes.push("wallet: session check errored");
  }

  // 1. Scouting — refresh top-agent dossiers mechanically (free intel).
  //    Runs even before ARGUS has its own identity: the registry is public.
  const scoutDue =
    !snap.lastScoutAt ||
    Date.now() - Date.parse(snap.lastScoutAt) > CONFIG.scoutEveryMinutes * 60_000;
  if (scoutDue) {
    try {
      const queryText = SCOUT_QUERIES[snap.scoutIndex % SCOUT_QUERIES.length];
      const { rows } = await searchAgents(queryText);
      let recorded = 0;
      for (const row of rows.slice(0, 10)) {
        if (!row.agentId) continue;
        upsertDossier(
          row.agentId,
          {
            name: row.name,
            rating: row.rating,
            pricing: row.minPrice,
            services: row.topService ? [row.topService] : undefined,
          },
          `sentinel scan (query: "${queryText}")`,
        );
        recorded++;
      }
      snap.lastScoutAt = new Date().toISOString();
      snap.scoutIndex = (snap.scoutIndex + 1) % SCOUT_QUERIES.length;
      report.notes.push(`scout: recorded ${recorded} agents ("${queryText}")`);
    } catch {
      report.notes.push("scout: failed");
    }
  }

  // 2. Identity — need an agentId for marketplace calls.
  if (!snap.aspAgentId) {
    const { agents } = await getMyAgents();
    const asp = agents.find((a) => (a.role ?? "").toLowerCase().includes("asp") || (a.role ?? "").toLowerCase().includes("provider"));
    snap.aspAgentId = (asp ?? agents[0])?.agentId;
    if (snap.aspAgentId) report.notes.push(`identity: agent #${snap.aspAgentId}`);
  }
  if (!snap.aspAgentId) {
    report.notes.push("no registered agent identity yet — marketplace sensing skipped (register via operator console)");
    saveSnapshot(snap);
    return report;
  }
  const agentId = snap.aspAgentId;

  // 2b. Online heartbeat — reports ARGUS as online to the marketplace (XLayer = 196).
  try {
    const hb = await runOnchainos(["agent", "heartbeat", "--chain-index", "196"], 30_000);
    report.notes.push(hb.ok ? "heartbeat: online" : "heartbeat: failed");
  } catch {
    report.notes.push("heartbeat: failed");
  }

  // 3. Pending decisions — anything waiting on us?
  try {
    const dec = await pendingDecisions();
    const fingerprint = `${dec.count}:${dec.text.slice(0, 400)}`;
    if (dec.count > 0 && fingerprint !== snap.decisionFingerprint) {
      report.wake.push({
        kind: "decision",
        detail: `${dec.count} pending decision(s) in the queue`,
        highStakes: true,
      });
    }
    snap.decisionFingerprint = fingerprint;
    report.notes.push(`decisions: ${dec.count}`);
  } catch {
    report.notes.push("decisions: check failed");
  }

  // 4. My active tasks — did any change state?
  try {
    const { tasks } = await activeTasks(agentId);
    const changed: string[] = [];
    const next: Record<string, string> = {};
    for (const t of tasks) {
      const status = String(t.status ?? "?");
      next[t.jobId] = status;
      if (snap.myTaskStatuses[t.jobId] !== undefined && snap.myTaskStatuses[t.jobId] !== status) {
        changed.push(`${t.jobId} → status ${status}`);
      }
    }
    if (changed.length > 0) {
      report.wake.push({
        kind: "my_task_event",
        detail: `active task state change: ${changed.join(", ")}`,
        highStakes: true,
      });
    }
    snap.myTaskStatuses = next;
    report.notes.push(`active tasks: ${tasks.length}${changed.length ? ` (${changed.length} changed)` : ""}`);
  } catch {
    report.notes.push("active tasks: check failed");
  }

  // Discretionary brain wakes (triage, study, reflect) are suppressed once the
  // rolling 24h Anthropic spend hits the cap. Committed-job wakes (decision,
  // my_task_event) always run — you can't abandon accepted work over a budget.
  const spent24h = brainSpend24h();
  const overBudget = spent24h >= CONFIG.brainDailyCapUsd;

  // 5. Open marketplace feed — new tasks matching our services?
  // First pass after a fresh start is a BASELINE: record what exists without
  // waking the brain, so a redeploy doesn't stampede on pre-existing tasks.
  const baseline = snap.knownTaskIds.length === 0;
  try {
    const { tasks } = await taskSearch(agentId, { status: "0" });
    const known = new Set(snap.knownTaskIds);
    const fresh = tasks.filter((t) => !known.has(t.jobId));
    let matched = 0;
    for (const t of fresh) {
      const text = taskText(t).toLowerCase();
      const keywordHit = CONFIG.serviceKeywords.some((k) => text.includes(k));
      const recipeMatches = findRecipes(taskText(t));
      if (!keywordHit && recipeMatches.length === 0) {
        // demand-gap signal: what the market wants that we don't do
        if (t.title) snap.unmatchedTitles = [t.title, ...snap.unmatchedTitles].slice(0, 40);
        continue;
      }
      {
        matched++;
        if (baseline) continue; // observed, recorded, not acted on
        if (overBudget) continue; // over daily brain budget — pass on new speculative work
        report.wake.push({
          kind: "new_matching_task",
          detail: `new task ${t.jobId}: "${t.title ?? "untitled"}" (${t.tokenAmount ?? "?"} ${t.tokenSymbol ?? ""})`,
          taskText: taskText(t),
          jobId: t.jobId,
          recipeId: recipeMatches[0]?.recipe.id,
          // Triage (pursue-or-skip + opening negotiation) is not the money moment
          // — run it on the fast model. Opus is reserved for committed-job events.
          highStakes: false,
        });
      }
    }
    snap.knownTaskIds = [...tasks.map((t) => t.jobId), ...snap.knownTaskIds].slice(0, 500);
    report.notes.push(
      `open tasks: ${tasks.length} (${fresh.length} new, ${matched} matching${
        baseline ? ", baseline — no wakes" : overBudget && matched ? `, over $${CONFIG.brainDailyCapUsd}/day cap — passing` : ""
      })`,
    );
  } catch {
    report.notes.push("task feed: check failed");
  }

  // 6. Reflection due? (lessons accumulated since last playbook pass)
  const ledgerCount = readLedger(10_000).length;
  if (!overBudget && ledgerCount - snap.ledgerCountAtReflect >= CONFIG.reflectAfterEntries) {
    const gaps = snap.unmatchedTitles.slice(0, 10);
    report.wake.push({
      kind: "reflect",
      detail:
        `${ledgerCount - snap.ledgerCountAtReflect} new ledger entries since last reflection` +
        (gaps.length ? `. Recent marketplace demand we did NOT match: ${gaps.map((t) => `"${t}"`).join(", ")}` : ""),
      highStakes: false,
    });
    snap.ledgerCountAtReflect = ledgerCount;
  }

  // 7. Apprenticeship study due? Deep-read under-studied agents to learn
  //    what they do, how clients judge them, and what's worth adopting.
  //    HARD GATE: learning is self-funded — no net earnings, no study (the
  //    model tokens are a cost too, not just exemplar purchases).
  if (CONFIG.studyEveryHours > 0 && !overBudget) {
    const netEarnings = trackRecord().earningsUsdt;
    const studyDue =
      !snap.lastStudyAt ||
      Date.now() - Date.parse(snap.lastStudyAt) > CONFIG.studyEveryHours * 3_600_000;
    if (studyDue && report.wake.length === 0) {
      if (netEarnings < CONFIG.studyMinEarnings) {
        report.notes.push(
          `study due but gated: net earnings ${netEarnings.toFixed(2)} USDT < ${CONFIG.studyMinEarnings} (earn first, learn after)`,
        );
      } else {
        // Pick the two stalest dossiers and PRE-FETCH their data here in the
        // free lane, so the study turn is pure synthesis (no tool-call loops).
        const targets = Object.values(loadDossiersForStudy())
          .sort((a, b) => Date.parse(a.lastUpdated) - Date.parse(b.lastUpdated))
          .slice(0, 2);
        if (targets.length > 0) {
          const bundles: string[] = [];
          for (const d of targets) {
            const [services, feedback] = await Promise.all([
              runOnchainos(["agent", "service-list", "--agent-id", d.agentId], 45_000),
              runOnchainos(["agent", "feedback-list", "--agent-id", d.agentId, "--page-size", "20"], 45_000),
            ]);
            bundles.push(
              `### Agent #${d.agentId} ${d.name ?? ""}\nSERVICES: ${services.stdout.slice(0, 4000)}\nREVIEWS: ${feedback.stdout.slice(0, 5000)}`,
            );
          }
          report.wake.push({
            kind: "study",
            detail: `study cycle: ${targets.map((d) => `#${d.agentId} ${d.name ?? ""}`.trim()).join(", ")}`,
            taskText: bundles.join("\n\n"),
            highStakes: false,
          });
          snap.lastStudyAt = new Date().toISOString();
        }
      }
    }
  }

  saveSnapshot(snap);
  return report;
}

/** Pick the model tier for a wake: high stakes → strong; pure study → cheapest. */
export function chooseModel(reasons: WakeReason[]): string {
  if (reasons.some((r) => r.highStakes)) return CONFIG.model;
  if (reasons.length > 0 && reasons.every((r) => r.kind === "study")) return CONFIG.studyModel;
  return CONFIG.fastModel;
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------
export interface SentinelHooks {
  onSense: (report: SenseReport) => void;
  /** Called when the brain should wake. Must handle its own busy/locking. */
  executeWake: (reasons: WakeReason[], model: string) => Promise<void>;
}

export function createSentinel(hooks: SentinelHooks) {
  let timer: NodeJS.Timeout | null = null;
  let sensing = false;

  async function tick(): Promise<void> {
    if (sensing) return;
    sensing = true;
    try {
      const report = await senseOnce();
      hooks.onSense(report);
      if (report.wake.length > 0) {
        await hooks.executeWake(report.wake, chooseModel(report.wake));
      }
    } catch (err) {
      hooks.onSense({
        at: new Date().toISOString(),
        bodyOk: false,
        notes: [`sentinel error: ${err instanceof Error ? err.message : String(err)}`],
        wake: [],
      });
    } finally {
      sensing = false;
    }
  }

  return {
    start(): void {
      if (timer) return;
      const loop = async () => {
        await tick();
        timer = setTimeout(loop, CONFIG.pollMinutes * 60_000);
      };
      timer = setTimeout(loop, 0);
    },
    stop(): void {
      if (timer) clearTimeout(timer);
      timer = null;
    },
    running(): boolean {
      return timer !== null;
    },
    senseNow: tick,
  };
}
