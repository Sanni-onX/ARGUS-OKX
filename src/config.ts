import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const CONFIG = {
  /** Project root — the agent's working directory (skills, memory, data all live here). */
  rootDir: path.resolve(here, ".."),

  /** Brain provider preference: "openai" (Codex), "anthropic" (Claude Agent SDK),
   *  or "auto" (prefer OpenAI when its key is present, else Claude). Whichever
   *  runs, the OTHER is used as an automatic fallback if the primary fails. */
  brainProvider: (process.env.ARGUS_BRAIN_PROVIDER ?? "auto") as "openai" | "anthropic" | "auto",
  /** Strong model (Anthropic path) — negotiations, verification, disputes. */
  model: process.env.ARGUS_MODEL ?? "claude-opus-4-8",
  /** Fast model (Anthropic path) — recipe-guided jobs, scouting, reflection. */
  fastModel: process.env.ARGUS_FAST_MODEL ?? "claude-sonnet-4-6",
  /** Model for the OpenAI (Codex) path. Defaults to the cheapest Codex model. */
  openaiModel: process.env.ARGUS_OPENAI_MODEL || "gpt-5.4-mini",
  maxTurns: Number(process.env.ARGUS_MAX_TURNS ?? 60),

  /** Sentinel (free lane) polling cadence — costs no API tokens. */
  pollMinutes: Number(process.env.ARGUS_POLL_MINUTES ?? 2),
  /** How often the sentinel refreshes its scan of top marketplace agents (free). */
  scoutEveryMinutes: Number(process.env.ARGUS_SCOUT_MINUTES ?? 60),
  /** Wake the brain for a reflection pass after this many new ledger entries. */
  reflectAfterEntries: Number(process.env.ARGUS_REFLECT_AFTER ?? 6),
  /** Hours between apprenticeship study wakes (deep-read competitor agents). 0 disables. */
  studyEveryHours: Number(process.env.ARGUS_STUDY_HOURS ?? 12),
  /** USDT the brain may spend per study cycle buying ONE cheap exemplar deliverable to learn from. 0 = observation only. */
  studyBudgetUsdt: Number(process.env.ARGUS_STUDY_BUDGET_USDT ?? 0),
  /** Study runs only after net ledger earnings reach this (USDT) — learning is self-funded. */
  studyMinEarnings: Number(process.env.ARGUS_STUDY_MIN_EARNINGS ?? 0.01),
  /** Cheapest-tier model for study synthesis (data is pre-fetched by the free lane). */
  studyModel: process.env.ARGUS_STUDY_MODEL ?? "claude-haiku-4-5",

  /** Legacy full-cycle heartbeat cadence (only used by `npm run once`-style deep cycles). */
  heartbeatMinutes: Number(process.env.ARGUS_HEARTBEAT_MINUTES ?? 10),

  permissionMode: (process.env.ARGUS_PERMISSION_MODE ?? "bypassPermissions") as
    | "default"
    | "bypassPermissions",
  spendCapUsdt: Number(process.env.ARGUS_SPEND_CAP_USDT ?? 25),
  /** Rolling 24h ceiling on Anthropic API spend for DISCRETIONARY brain wakes
   *  (new-task triage, study, reflection). Committed-job wakes ignore it. */
  brainDailyCapUsd: Number(process.env.ARGUS_BRAIN_DAILY_CAP_USD ?? 2),

  /** Keywords the sentinel uses to spot marketplace tasks matching ARGUS's services. */
  serviceKeywords: (
    process.env.ARGUS_SERVICE_KEYWORDS ??
    "research,due diligence,token,verify,verification,audit,analysis,analyze,wallet,vet,report,security,scan,investigate"
  )
    .split(",")
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean),

  memoryDir: path.resolve(here, "..", "memory"),
  /** Override with ARGUS_DATA_DIR in cloud deploys (point at a mounted volume). */
  dataDir: process.env.ARGUS_DATA_DIR
    ? path.resolve(process.env.ARGUS_DATA_DIR)
    : path.resolve(here, "..", "data"),
} as const;

export const PATHS = {
  soul: path.join(CONFIG.memoryDir, "SOUL.md"),
  playbook: path.join(CONFIG.memoryDir, "PLAYBOOK.md"),
  recipesDir: path.join(CONFIG.memoryDir, "recipes"),
  dossiers: path.join(CONFIG.dataDir, "dossiers.json"),
  ledger: path.join(CONFIG.dataDir, "ledger.jsonl"),
  state: path.join(CONFIG.dataDir, "state.json"),
  senseSnapshot: path.join(CONFIG.dataDir, "sense.json"),
} as const;
