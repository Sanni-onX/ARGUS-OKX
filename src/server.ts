import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { spawn, execSync } from "node:child_process";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { runBrainTurn, activeProvider } from "./agent/brain.js";
import { wakePrompt } from "./agent/prompts.js";
import { CONFIG, PATHS } from "./config.js";
import { createA2mcpRouter } from "./a2mcp/router.js";
import { ensureCommsReady } from "./comms/bootstrap.js";
import { listRecipes } from "./recipes/store.js";
import { ensureWalletSession } from "./reflex/onchainos.js";
import { createSentinel, requeueTasks, type SenseReport, type WakeReason } from "./reflex/sentinel.js";
import {
  brainSpend24h,
  loadDossiers,
  loadState,
  readLedger,
  recordBrainSpend,
  saveState,
  trackRecord,
} from "./intel/store.js";

const PORT = Number(process.env.PORT ?? process.env.ARGUS_UI_PORT ?? 8787);
const CLOUD = process.env.ARGUS_CLOUD === "1";
const DASH_TOKEN = process.env.ARGUS_DASHBOARD_TOKEN ?? "";

// ---------------------------------------------------------------------------
// Single-flight lock: the brain runs one turn at a time (chat or wake).
// ---------------------------------------------------------------------------
let busyWith: string | null = null;

// ---------------------------------------------------------------------------
// WebSocket fan-out
// ---------------------------------------------------------------------------
const clients = new Set<WebSocket>();

type TurnSource = "chat" | "heartbeat";

type ServerEvent =
  | {
      type: "hello";
      model: string;
      fastModel: string;
      spendCapUsdt: number;
      heartbeat: { running: boolean; everyMinutes: number };
      busy: string | null;
    }
  | { type: "turn_start"; source: TurnSource; prompt?: string; model?: string; reasons?: string[] }
  | { type: "text"; source: TurnSource; text: string }
  | { type: "tool"; source: TurnSource; label: string }
  | { type: "turn_end"; source: TurnSource; costUsd?: number; numTurns?: number; error?: string }
  | { type: "busy"; label: string }
  | { type: "sense"; at: string; bodyOk: boolean; notes: string[]; wakes: number }
  | { type: "heartbeat_state"; running: boolean; everyMinutes: number };

function broadcast(event: ServerEvent): void {
  const data = JSON.stringify(event);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  }
}

// ---------------------------------------------------------------------------
// Brain execution
// ---------------------------------------------------------------------------
/** Display label for the wake badge — the model the ACTIVE provider will
 *  actually run, not just the Anthropic tier constant `model` was chosen from.
 *  `model` still picks the Claude-path tier (opus/sonnet/haiku) when Claude
 *  is the active provider; on the OpenAI path Codex always runs
 *  CONFIG.openaiModel regardless of that tier (see brain.ts runViaCodex). */
function wakeModelLabel(model: string): string {
  return activeProvider() === "openai" ? CONFIG.openaiModel : model;
}

async function executeTurn(
  source: TurnSource,
  prompt: string,
  opts: { resume?: string; model?: string; maxTurns?: number; reasons?: string[] } = {},
): Promise<boolean> {
  // Auth note: the Agent SDK uses ANTHROPIC_API_KEY when set, otherwise the
  // machine's Claude Code login. A genuine auth failure surfaces as a turn error.
  if (busyWith) {
    broadcast({ type: "busy", label: busyWith });
    return false;
  }
  busyWith = source;
  broadcast({
    type: "turn_start",
    source,
    prompt: source === "chat" ? prompt : undefined,
    model: wakeModelLabel(opts.model ?? CONFIG.model),
    reasons: opts.reasons,
  });
  try {
    const result = await runBrainTurn(prompt, {
      resume: opts.resume,
      model: opts.model,
      maxTurns: opts.maxTurns,
      onText: (text) => broadcast({ type: "text", source, text }),
      onTool: (label) => broadcast({ type: "tool", source, label }),
    });
    if (source === "chat" && result.sessionId) {
      saveState({ chatSessionId: result.sessionId });
    }
    if (result.costUsd) recordBrainSpend(result.costUsd);
    broadcast({ type: "turn_end", source, costUsd: result.costUsd, numTurns: result.numTurns });
    return true;
  } catch (err) {
    broadcast({
      type: "turn_end",
      source,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    busyWith = null;
  }
}

// ---------------------------------------------------------------------------
// Sentinel — free-lane sensing loop; wakes the brain only on real events.
// ---------------------------------------------------------------------------
const sentinel = createSentinel({
  onSense(report: SenseReport) {
    saveState({ lastSense: report.at });
    broadcast({
      type: "sense",
      at: report.at,
      bodyOk: report.bodyOk,
      notes: report.notes,
      wakes: report.wake.length,
    });
  },
  async executeWake(reasons: WakeReason[], model: string) {
    if (busyWith) return; // brain occupied — sentinel will re-detect next poll if still relevant
    saveState({ lastHeartbeat: new Date().toISOString() });
    const studyOnly = reasons.length > 0 && reasons.every((r) => r.kind === "study");
    const committed = reasons.some((r) => r.kind === "decision" || r.kind === "my_task_event");
    const ok = await executeTurn("heartbeat", wakePrompt(reasons), {
      model,
      // Turn budget by wake type: study is synthesis over pre-fetched data;
      // triage is pursue/skip + opening a negotiation; only committed work
      // (accepted jobs) gets the full budget.
      maxTurns: studyOnly ? 15 : committed ? undefined : 25,
      reasons: reasons.map((r) => `${r.kind}: ${r.detail}`),
    });
    if (!ok) {
      // Don't let a failed wake eat the opportunity — re-queue matched tasks
      // so the next sensing pass retries them.
      requeueTasks(reasons.flatMap((r) => (r.jobId ? [r.jobId] : [])));
    }
  },
});

function sentinelState() {
  return { running: sentinel.running(), everyMinutes: CONFIG.pollMinutes };
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());

// Public, unauthenticated surface: the pay-per-call storefront + health.
app.use(createA2mcpRouter());

// Everything below (dashboard, APIs, WebSocket) is operator-only when a
// dashboard token is configured: /?token=<secret> once → HttpOnly cookie.
function cookieToken(cookieHeader: string | undefined): string | undefined {
  return cookieHeader
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith("argus_token="))
    ?.slice("argus_token=".length);
}

function wsAuthorized(req: http.IncomingMessage): boolean {
  if (!DASH_TOKEN) return true;
  if (cookieToken(req.headers.cookie) === DASH_TOKEN) return true;
  const url = new URL(req.url ?? "/", "http://x");
  return url.searchParams.get("token") === DASH_TOKEN;
}

if (DASH_TOKEN) {
  app.use((req, res, next) => {
    // Unauthenticated visitors to the root get the public service manifest
    // (endpoint validators probe the bare domain); operators use /?token=….
    if (req.path === "/" && !req.query.token && cookieToken(req.headers.cookie) !== DASH_TOKEN) {
      return res.redirect("/a2mcp");
    }
    if (req.query.token === DASH_TOKEN) {
      // Secure only when the client actually connected over HTTPS (Railway
      // terminates TLS and forwards x-forwarded-proto).
      const https = req.secure || req.headers["x-forwarded-proto"] === "https";
      res.setHeader(
        "Set-Cookie",
        `argus_token=${DASH_TOKEN}; HttpOnly; Path=/; SameSite=Strict${https ? "; Secure" : ""}; Max-Age=604800`,
      );
      return req.path === "/" && Object.keys(req.query).length === 1 ? res.redirect("/") : next();
    }
    if (cookieToken(req.headers.cookie) === DASH_TOKEN) return next();
    res.status(401).send("ARGUS operator console — open /?token=<your ARGUS_DASHBOARD_TOKEN> to sign in.");
  });
}

app.use(express.static(path.join(CONFIG.rootDir, "public")));

app.get("/api/status", (_req, res) => {
  const state = loadState();
  res.json({
    model: CONFIG.model,
    fastModel: CONFIG.fastModel,
    spendCapUsdt: CONFIG.spendCapUsdt,
    busy: busyWith,
    heartbeat: { ...sentinelState(), last: state.lastHeartbeat ?? null, lastSense: state.lastSense ?? null },
    trackRecord: trackRecord(),
    dossierCount: Object.keys(loadDossiers()).length,
    recipeCount: listRecipes().length,
    brainSpend24h: brainSpend24h(),
    brainDailyCapUsd: CONFIG.brainDailyCapUsd,
  });
});

app.get("/api/ledger", (req, res) => {
  const limit = Number(req.query.limit ?? 50);
  res.json(readLedger(limit).reverse());
});

app.get("/api/dossiers", (_req, res) => {
  res.json(Object.values(loadDossiers()));
});

app.get("/api/recipes", (_req, res) => {
  res.json(listRecipes());
});

app.get("/api/memory", (_req, res) => {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8");
    } catch {
      return "(missing)";
    }
  };
  res.json({ soul: read(PATHS.soul), playbook: read(PATHS.playbook) });
});

// ---------------------------------------------------------------------------
// WebSocket wiring
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  if (!wsAuthorized(req)) {
    ws.close(4401, "unauthorized");
    return;
  }
  clients.add(ws);
  ws.send(
    JSON.stringify({
      type: "hello",
      model: CONFIG.model,
      fastModel: CONFIG.fastModel,
      spendCapUsdt: CONFIG.spendCapUsdt,
      heartbeat: sentinelState(),
      busy: busyWith,
    } satisfies ServerEvent),
  );

  ws.on("message", (raw) => {
    let msg: any;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.type === "instruction" && typeof msg.text === "string" && msg.text.trim()) {
      const resume = loadState().chatSessionId as string | undefined;
      void executeTurn("chat", msg.text.trim(), { resume });
    } else if (msg.type === "new_session") {
      saveState({ chatSessionId: undefined });
    } else if (msg.type === "heartbeat") {
      if (msg.action === "start") sentinel.start();
      else sentinel.stop();
      broadcast({ type: "heartbeat_state", ...sentinelState() });
    }
  });

  ws.on("close", () => clients.delete(ws));
});

// ---------------------------------------------------------------------------
// Codex API-key auth. The Codex CLI does NOT authenticate from the
// OPENAI_API_KEY env var for its /v1/responses transport — it needs a stored
// credential from `codex login`. Without it every codex call (our brain AND the
// okx-a2a daemon's spawned inbound sessions) fails "401 Unauthorized" and the
// agent looks unresponsive. Pipe the key into `codex login --with-api-key` at
// boot so a single auth.json (in the shared CODEX_HOME) serves every codex
// invocation. Non-fatal: on failure we log and continue (the brain can still
// fall back to Anthropic if that's configured with credit).
async function ensureCodexAuth(): Promise<void> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) {
    console.warn("codex auth: OPENAI_API_KEY not set — skipping codex login (codex calls will 401).");
    return;
  }
  await new Promise<void>((resolve) => {
    const child = spawn("codex", ["login", "--with-api-key"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: process.platform === "win32",
    });
    let out = "";
    child.stdout?.on("data", (d) => (out += String(d)));
    child.stderr?.on("data", (d) => (out += String(d)));
    child.on("error", (err) => {
      console.warn(`codex auth: login spawn failed — ${err.message}`);
      resolve();
    });
    child.on("close", (code) => {
      console.log(
        code === 0
          ? "codex auth: logged in via API key (auth.json written)"
          : `codex auth: login exited ${code} — ${out.trim().slice(-200)}`,
      );
      resolve();
    });
    child.stdin?.write(key);
    child.stdin?.end();
  });
}

// ---------------------------------------------------------------------------
// Boot. In cloud mode (ARGUS_CLOUD=1) the process is the whole agent:
// wallet session, A2A comms presence, sentinel autostart, storefront, console.
// ---------------------------------------------------------------------------
if (CLOUD) {
  // Clean up any lingering okx-a2a daemon from a prior run. The daemon's systemd
  // user service persists across container restarts, so on the second boot it
  // tries to reinstall an already-installed service and crashes. Kill any stray
  // process and remove the service so a fresh daemon can start cleanly.
  try {
    execSync("pkill -f 'okx-a2a' || true", { stdio: "pipe" });
    execSync("systemctl --user disable okx-a2a 2>/dev/null || true", { stdio: "pipe" });
    execSync("rm -rf ~/.config/systemd/user/okx-a2a.service || true", { stdio: "pipe" });
    execSync("systemctl --user daemon-reload 2>/dev/null || true", { stdio: "pipe" });
  } catch {
    // Ignore cleanup errors; the daemon will start fresh anyway.
  }

  // Persistence check — surface whether data survives redeploys. If dataDir is
  // not a mounted volume, scouts/ledger/charges reset every deploy.
  try {
    const dir = CONFIG.dataDir;
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, ".persist-marker");
    const priorBoot = fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : null;
    const dossierCount = Object.keys(loadDossiers()).length;
    const ledgerCount = readLedger(100000).length;
    console.log(
      `data dir: ${dir} | prior boot marker: ${priorBoot ?? "NONE (fresh/ephemeral)"} | scouts: ${dossierCount} | ledger: ${ledgerCount}`,
    );
    if (!process.env.ARGUS_DATA_DIR) {
      console.warn(
        "ARGUS_DATA_DIR is not set — data is written INSIDE the container and WILL be lost on every redeploy. Set ARGUS_DATA_DIR=/data and mount a Railway volume there.",
      );
    }
    fs.writeFileSync(marker, new Date().toISOString());
  } catch (err) {
    console.warn("data-dir persistence check failed:", err instanceof Error ? err.message : err);
  }

  await ensureCodexAuth(); // MUST run before the daemon spawns codex sessions
  await ensureWalletSession(); // fatal without credentials — crash loop beats silent zombie
  const comms = await ensureCommsReady();
  console.log(`comms: ${JSON.stringify(comms.steps)}${comms.detail ? ` — ${comms.detail}` : ""}`);
  if (!comms.ready) console.warn("A2A comms NOT ready — marketplace chat inbound will not work until fixed.");
  sentinel.start();
  console.log("sentinel: started (cloud mode)");
  if (!DASH_TOKEN) console.warn("ARGUS_DASHBOARD_TOKEN not set — dashboard is UNPROTECTED.");
  console.log(`brain provider: ${activeProvider()} (Anthropic fallback if configured)`);
  if (!process.env.OPENAI_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    console.warn("Neither OPENAI_API_KEY nor ANTHROPIC_API_KEY set — brain wakes and A2A chat will fail.");
  }
}

server.listen(PORT, () => {
  console.log(`ARGUS ${CLOUD ? "(cloud mode) " : ""}→ listening on :${PORT}`);
  console.log(
    `strong: ${CONFIG.model} | fast: ${CONFIG.fastModel} | sentinel poll: ${CONFIG.pollMinutes}m (free lane)`,
  );
});
