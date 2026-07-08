import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { runBrainTurn } from "./agent/brain.js";
import { wakePrompt } from "./agent/prompts.js";
import { CONFIG, PATHS } from "./config.js";
import { listRecipes } from "./recipes/store.js";
import { createSentinel, type SenseReport, type WakeReason } from "./reflex/sentinel.js";
import {
  loadDossiers,
  loadState,
  readLedger,
  saveState,
  trackRecord,
} from "./intel/store.js";

const PORT = Number(process.env.ARGUS_UI_PORT ?? 8787);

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
  | { type: "turn_start"; source: TurnSource; prompt?: string; model?: string }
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
async function executeTurn(
  source: TurnSource,
  prompt: string,
  opts: { resume?: string; model?: string } = {},
): Promise<void> {
  // Auth note: the Agent SDK uses ANTHROPIC_API_KEY when set, otherwise the
  // machine's Claude Code login. A genuine auth failure surfaces as a turn error.
  if (busyWith) {
    broadcast({ type: "busy", label: busyWith });
    return;
  }
  busyWith = source;
  broadcast({
    type: "turn_start",
    source,
    prompt: source === "chat" ? prompt : undefined,
    model: opts.model ?? CONFIG.model,
  });
  try {
    const result = await runBrainTurn(prompt, {
      resume: opts.resume,
      model: opts.model,
      onText: (text) => broadcast({ type: "text", source, text }),
      onTool: (label) => broadcast({ type: "tool", source, label }),
    });
    if (source === "chat" && result.sessionId) {
      saveState({ chatSessionId: result.sessionId });
    }
    broadcast({ type: "turn_end", source, costUsd: result.costUsd, numTurns: result.numTurns });
  } catch (err) {
    broadcast({
      type: "turn_end",
      source,
      error: err instanceof Error ? err.message : String(err),
    });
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
    await executeTurn("heartbeat", wakePrompt(reasons), { model });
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

wss.on("connection", (ws) => {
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

server.listen(PORT, () => {
  console.log(`ARGUS dashboard → http://localhost:${PORT}`);
  console.log(
    `strong: ${CONFIG.model} | fast: ${CONFIG.fastModel} | sentinel poll: ${CONFIG.pollMinutes}m (free lane)`,
  );
});
