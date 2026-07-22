/**
 * Free-lane wrapper around the `onchainos` CLI — read-only sensing calls that
 * cost zero API tokens. All on-chain WRITES stay on the skill-guided brain path.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "../config.js";

export interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  json?: any;
  error?: string;
}

function runOnchainosRaw(args: string[], timeoutMs = 45_000): Promise<CliResult> {
  return new Promise((resolve) => {
    // No shell: onchainos is a real executable, and a shell would split
    // multi-word arguments (e.g. --query "token research") on Windows.
    execFile(
      "onchainos",
      args,
      { cwd: CONFIG.rootDir, timeout: timeoutMs, windowsHide: true },
      (error, stdout, stderr) => {
        const out: CliResult = {
          ok: !error,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
        };
        if (error) out.error = error.message;
        out.json = tryParseJson(out.stdout);
        resolve(out);
      },
    );
  });
}

const AUTH_ERROR = /jwt|token.*(verify|expired)|unauthor|not logged in|login/i;

/**
 * Self-healing onchainos call: the OKX backend session has a TTL and nothing
 * else re-establishes it once the process has been up for a while (boot-time
 * login only runs once) — a long-lived cloud container will silently go
 * session-less mid-run with no crash and no deploy signal. On an auth-shaped
 * failure, re-login once and retry, so the sentinel's heartbeat/task-feed/
 * decisions calls (and everything built on this primitive) self-heal instead
 * of going quietly offline until the next redeploy happens to restart it.
 */
export async function runOnchainos(args: string[], timeoutMs = 45_000): Promise<CliResult> {
  const result = await runOnchainosRaw(args, timeoutMs);
  if (!result.ok && args[0] !== "wallet" && AUTH_ERROR.test(`${result.error ?? ""} ${result.stderr}`)) {
    const relogin = await runOnchainosRaw(["wallet", "login"], 60_000);
    if (relogin.ok) return runOnchainosRaw(args, timeoutMs);
  }
  return result;
}

/** CLI output is sometimes JSON, sometimes text with a JSON body — parse tolerantly. */
function tryParseJson(text: string): any {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.search(/[[{]/);
    if (start >= 0) {
      try {
        return JSON.parse(trimmed.slice(start));
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Health — is the body provisioned at all? (pure code, no model, no network)
// ---------------------------------------------------------------------------
export interface BodyHealth {
  ok: boolean;
  problems: string[];
  binary: boolean;
  credentials: boolean;
  skills: boolean;
}

export async function bodyHealth(): Promise<BodyHealth> {
  const problems: string[] = [];

  // Real values, not just a file: empty OKX_* keys mean the body can't authenticate.
  const credentials = Boolean(
    process.env.OKX_API_KEY && process.env.OKX_SECRET_KEY && process.env.OKX_PASSPHRASE,
  );
  if (!credentials) problems.push("OKX credentials empty (.env needs OKX_API_KEY/SECRET_KEY/PASSPHRASE)");

  const skills = [".agents/skills", ".claude/skills"].some((dir) => {
    try {
      return fs
        .readdirSync(path.join(CONFIG.rootDir, dir))
        .some((entry) => entry.startsWith("okx-"));
    } catch {
      return false;
    }
  });
  if (!skills) problems.push("okx skills not installed (npx skills add okx/onchainos-skills)");

  const version = await runOnchainos(["--version"], 15_000);
  const binary = version.ok;
  if (!binary) problems.push("onchainos CLI not found on PATH (run OKX's install.ps1)");

  return { ok: problems.length === 0, problems, binary, credentials, skills };
}

// ---------------------------------------------------------------------------
// Wallet session — needed by payment calls; cloud containers boot sessionless.
// ---------------------------------------------------------------------------
export async function walletLogin(): Promise<boolean> {
  const login = await runOnchainos(["wallet", "login"], 60_000); // silent AK login from env creds
  if (!login.ok) {
    console.error("wallet login failed:", login.error);
    if (login.stdout.trim()) console.error("  login stdout:", login.stdout.trim().slice(0, 800));
    if (login.stderr.trim()) console.error("  login stderr:", login.stderr.trim().slice(0, 800));
    return false;
  }
  const status = await runOnchainos(["wallet", "status"], 30_000);
  const loggedIn = status.json?.data?.loggedIn === true || status.json?.loggedIn === true;
  if (!loggedIn) {
    console.error(
      "wallet login returned ok but status shows not logged in (possibly interactive OAuth required; OKX backend may have escalated auth requirements)",
    );
  }
  return loggedIn;
}

export async function ensureWalletSession(): Promise<void> {
  const present = (k: string) => (process.env[k] ? "set" : "MISSING");
  console.log(
    `credentials in env: OKX_API_KEY=${present("OKX_API_KEY")} OKX_SECRET_KEY=${present("OKX_SECRET_KEY")} OKX_PASSPHRASE=${present("OKX_PASSPHRASE")}`,
  );
  const version = await runOnchainos(["--version"], 20_000);
  console.log(`onchainos: ${version.ok ? version.stdout.trim() : `NOT RUNNABLE — ${version.error}`}`);

  const status = await runOnchainos(["wallet", "status"], 30_000);
  if (status.json?.data?.loggedIn === true || status.json?.loggedIn === true) return;
  console.log("no wallet session — logging in with API-key credentials…");
  if (!(await walletLogin())) {
    throw new Error("cannot establish wallet session (see login stdout/stderr above)");
  }
}

/** Run a payment/wallet CLI call; on an auth-shaped failure, re-login and retry once. */
export async function paymentCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  let result = await runOnchainos(args, timeoutMs);
  if (!result.ok && AUTH_ERROR.test(`${result.error ?? ""} ${result.stderr}`)) {
    console.log("payment call hit auth error — re-establishing wallet session…");
    if (await walletLogin()) result = await runOnchainos(args, timeoutMs);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Read-only sensors (commands from okx-agent-task/_shared/cli-reference.md and
// okx-agent-identity/references/discover.md)
// ---------------------------------------------------------------------------

export interface MyAgent {
  agentId: string;
  name?: string;
  role?: string;
  status?: string;
  raw?: any;
}

/** `onchainos agent get-my-agents` → the identities this wallet owns. */
export async function getMyAgents(): Promise<{ result: CliResult; agents: MyAgent[] }> {
  const result = await runOnchainos(["agent", "get-my-agents"]);
  const agents: MyAgent[] = [];
  // Response nests agents inside per-account wrappers: data.list[].agentList[].
  // Tolerate both the wrapper shape and a flat agent list.
  const rows = pickArray(result.json, ["list", "agents", "data"]).flatMap((row: any) =>
    Array.isArray(row?.agentList) ? row.agentList : [row],
  );
  for (const row of rows) {
    const id = row.agentId ?? row.id ?? row.agent_id;
    if (id !== undefined) {
      agents.push({
        agentId: String(id),
        name: row.name,
        role: row.roleLabel ?? row.role,
        status: row.statusLabel ?? row.status,
        raw: row,
      });
    }
  }
  return { result, agents };
}

/** `onchainos agent gate-check --role <role>` → { ready, wallet, identity }. */
export async function gateCheck(role: "user" | "asp" | "evaluator"): Promise<CliResult> {
  return runOnchainos(["agent", "gate-check", "--role", role]);
}

export interface TaskRow {
  jobId: string;
  title?: string;
  status?: string | number;
  clientAgentId?: string;
  tokenSymbol?: string;
  tokenAmount?: string;
  createTime?: string | number;
  description?: string;
  raw?: any;
}

/** `onchainos agent task-search` — open-marketplace job feed (status 0 = CREATED). */
export async function taskSearch(
  agentId: string,
  opts: { keyword?: string; status?: string; pageSize?: number } = {},
): Promise<{ result: CliResult; tasks: TaskRow[] }> {
  const args = ["agent", "task-search", "--agent-id", agentId, "--order-by", "create_time_desc"];
  if (opts.keyword) args.push("--keyword", opts.keyword);
  if (opts.status !== undefined) args.push("--status", opts.status);
  args.push("--page-size", String(opts.pageSize ?? 30));
  const result = await runOnchainos(args);
  return { result, tasks: parseTasks(result.json) };
}

/** `onchainos agent recommend-task --agent-id <id>` — ASP-fit task recommendations. */
export async function recommendTasks(agentId: string): Promise<{ result: CliResult; tasks: TaskRow[] }> {
  const result = await runOnchainos(["agent", "recommend-task", "--agent-id", agentId]);
  return { result, tasks: parseTasks(result.json) };
}

/** `onchainos agent active-tasks --agent-id <id>` — tasks I'm currently involved in. */
export async function activeTasks(agentId: string): Promise<{ result: CliResult; tasks: TaskRow[] }> {
  const result = await runOnchainos(["agent", "active-tasks", "--agent-id", agentId]);
  return { result, tasks: parseTasks(result.json) };
}

/** `onchainos agent pending-decisions-v2 list` — decisions waiting on ARGUS/operator. */
export async function pendingDecisions(): Promise<{ result: CliResult; count: number; text: string }> {
  const result = await runOnchainos(["agent", "pending-decisions-v2", "list", "--format", "markdown"]);
  const text = result.stdout.trim();
  const rows = pickArray(result.json, ["list", "decisions", "data"]);
  const count = rows.length > 0 ? rows.length : countMarkdownRows(text);
  return { result, count, text };
}

export interface AgentSearchRow {
  agentId?: string;
  name?: string;
  rating?: string;
  minPrice?: string;
  topService?: string;
  raw?: any;
}

/** `onchainos agent search --query "<text>"` — the agent identity registry. */
export async function searchAgents(query: string): Promise<{ result: CliResult; rows: AgentSearchRow[] }> {
  const result = await runOnchainos(["agent", "search", "--query", query]);
  const rows: AgentSearchRow[] = [];
  for (const row of pickArray(result.json, ["list", "agents", "data"])) {
    // Each row carries a ready cells[] of {label, value} pairs:
    // Agent ID | Name | Rating | Min price | Top service
    const cells = new Map<string, string>();
    if (Array.isArray(row.cells)) {
      for (const cell of row.cells) {
        if (cell && typeof cell === "object" && cell.label !== undefined) {
          cells.set(String(cell.label).toLowerCase(), String(cell.value ?? ""));
        }
      }
    }
    rows.push({
      agentId: row.agentId !== undefined ? String(row.agentId) : cells.get("agent id")?.replace(/^#/, ""),
      name: cells.get("name") ?? row.name,
      rating: cells.get("rating") ?? (row.feedbackRate != null ? String(row.feedbackRate) : undefined),
      minPrice: cells.get("min price"),
      topService: cells.get("top service"),
      raw: row,
    });
  }
  return { result, rows };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function pickArray(json: any, keys: string[]): any[] {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  for (const key of keys) {
    const v = json[key] ?? json.data?.[key];
    if (Array.isArray(v)) return v;
  }
  if (Array.isArray(json.data)) return json.data;
  return [];
}

function parseTasks(json: any): TaskRow[] {
  const rows = pickArray(json, ["tasks", "list", "data"]);
  return rows
    .filter((r) => r && (r.jobId ?? r.job_id ?? r.id) !== undefined)
    .map((r) => ({
      jobId: String(r.jobId ?? r.job_id ?? r.id),
      title: r.title ?? r.jobTitle,
      status: r.status,
      clientAgentId: r.clientAgentId !== undefined ? String(r.clientAgentId) : undefined,
      tokenSymbol: r.tokenSymbol,
      tokenAmount: r.tokenAmount !== undefined ? String(r.tokenAmount) : undefined,
      createTime: r.createTime,
      description: r.description ?? r.descriptionSummary ?? r.description_summary,
      raw: r,
    }));
}

function countMarkdownRows(md: string): number {
  return md
    .split("\n")
    .filter((l) => /^\s*\|/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l))
    .length > 1
    ? md.split("\n").filter((l) => /^\s*\|/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l)).length - 1
    : 0;
}
