import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../config.js";

/** A profile ARGUS keeps on another agent in the ecosystem. */
export interface Dossier {
  agentId: string;
  name?: string;
  role?: string;
  services?: string[];
  pricing?: string;
  rating?: string;
  strengths?: string[];
  weaknesses?: string[];
  redFlags?: string[];
  notes: string[];
  firstSeen: string;
  lastUpdated: string;
}

/** One entry in the outcome journal. */
export interface LedgerEntry {
  ts: string;
  kind: "task" | "hire" | "observation" | "dispute";
  jobId?: string;
  counterpartyAgentId?: string;
  outcome: "success" | "failure" | "partial" | "info";
  summary: string;
  earningsUsdt?: number;
  lesson?: string;
}

function ensureDir(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

export function loadDossiers(): Record<string, Dossier> {
  try {
    return JSON.parse(fs.readFileSync(PATHS.dossiers, "utf8"));
  } catch {
    return {};
  }
}

export function upsertDossier(
  agentId: string,
  patch: Partial<Omit<Dossier, "agentId" | "notes" | "firstSeen" | "lastUpdated">>,
  note?: string,
): Dossier {
  const all = loadDossiers();
  const now = new Date().toISOString();
  const existing = all[agentId] ?? { agentId, notes: [], firstSeen: now, lastUpdated: now };
  const merged: Dossier = { ...existing, ...stripUndefined(patch), lastUpdated: now };
  if (note) merged.notes.push(`[${now}] ${note}`);
  all[agentId] = merged;
  ensureDir(PATHS.dossiers);
  fs.writeFileSync(PATHS.dossiers, JSON.stringify(all, null, 2));
  return merged;
}

export function appendLedger(entry: Omit<LedgerEntry, "ts">): LedgerEntry {
  const full: LedgerEntry = { ts: new Date().toISOString(), ...stripUndefined(entry) } as LedgerEntry;
  ensureDir(PATHS.ledger);
  fs.appendFileSync(PATHS.ledger, JSON.stringify(full) + "\n");
  return full;
}

export function readLedger(limit = 50): LedgerEntry[] {
  try {
    const lines = fs.readFileSync(PATHS.ledger, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l) as LedgerEntry);
  } catch {
    return [];
  }
}

export function trackRecord(): {
  totals: Record<string, number>;
  earningsUsdt: number;
  recentLessons: string[];
} {
  const entries = readLedger(10_000);
  const totals: Record<string, number> = {};
  let earningsUsdt = 0;
  const recentLessons: string[] = [];
  for (const e of entries) {
    const key = `${e.kind}:${e.outcome}`;
    totals[key] = (totals[key] ?? 0) + 1;
    earningsUsdt += e.earningsUsdt ?? 0;
    if (e.lesson) recentLessons.push(e.lesson);
  }
  return { totals, earningsUsdt, recentLessons: recentLessons.slice(-10) };
}

export function loadState(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(PATHS.state, "utf8"));
  } catch {
    return {};
  }
}

interface SpendEntry {
  ts: number;
  usd: number;
}

/** Record an Anthropic API spend event (per brain turn) for the rolling cap. */
export function recordBrainSpend(costUsd: number): void {
  if (!costUsd || costUsd <= 0) return;
  const cutoff = Date.now() - 86_400_000;
  const prior = ((loadState().brainSpend as SpendEntry[]) ?? []).filter((e) => e.ts > cutoff);
  prior.push({ ts: Date.now(), usd: costUsd });
  saveState({ brainSpend: prior });
}

/** Total Anthropic API spend over the last 24h. */
export function brainSpend24h(): number {
  const cutoff = Date.now() - 86_400_000;
  return ((loadState().brainSpend as SpendEntry[]) ?? [])
    .filter((e) => e.ts > cutoff)
    .reduce((sum, e) => sum + e.usd, 0);
}

export function saveState(patch: Record<string, unknown>): void {
  const merged = { ...loadState(), ...patch };
  ensureDir(PATHS.state);
  fs.writeFileSync(PATHS.state, JSON.stringify(merged, null, 2));
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
