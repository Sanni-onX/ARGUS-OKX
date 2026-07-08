import readline from "node:readline";
import { runBrainTurn } from "./agent/brain.js";
import { wakePrompt } from "./agent/prompts.js";
import { CONFIG } from "./config.js";
import { listRecipes } from "./recipes/store.js";
import { createSentinel } from "./reflex/sentinel.js";
import { loadDossiers, loadState, readLedger, saveState, trackRecord } from "./intel/store.js";

const BANNER = `
   ▄▄▄       ██▀███    ▄████  █    ██   ██████
  ▒████▄    ▓██ ▒ ██▒ ██▒ ▀█▒ ██  ▓██▒▒██    ▒
  ▒██  ▀█▄  ▓██ ░▄█ ▒▒██░▄▄▄░▓██  ▒██░░ ▓██▄
  ░██▄▄▄▄██ ▒██▀▀█▄  ░▓█  ██▓▓▓█  ░██░  ▒   ██▒
   ▓█   ▓██▒░██▓ ▒██▒░▒▓███▀▒▒▒█████▓ ▒██████▒▒
  ARGUS — autonomous agent for the OKX.AI economy
  strong: ${CONFIG.model} | fast: ${CONFIG.fastModel} | cap: ${CONFIG.spendCapUsdt} USDT
`;

function printStreamHandlers() {
  return {
    onText: (t: string) => process.stdout.write(t + "\n"),
    onTool: (label: string) => process.stdout.write(`  ⚙ ${label}\n`),
  };
}

/** Interactive operator console — give ARGUS instructions, it acts and reports. */
async function chatMode(): Promise<void> {
  console.log(BANNER);
  console.log("Operator console. Type an instruction; 'exit' to quit.\n");

  let sessionId = loadState().chatSessionId as string | undefined;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q: string) => new Promise<string>((res) => rl.question(q, res));

  for (;;) {
    const line = (await ask("you › ")).trim();
    if (!line) continue;
    if (["exit", "quit"].includes(line.toLowerCase())) break;
    if (line.toLowerCase() === "/new") {
      sessionId = undefined;
      saveState({ chatSessionId: undefined });
      console.log("(fresh session)");
      continue;
    }
    try {
      const result = await runBrainTurn(line, { resume: sessionId, ...printStreamHandlers() });
      sessionId = result.sessionId ?? sessionId;
      saveState({ chatSessionId: sessionId });
      if (result.costUsd !== undefined) {
        console.log(`\n  (turns: ${result.numTurns ?? "?"} | cost: $${result.costUsd.toFixed(4)})\n`);
      }
    } catch (err) {
      console.error("brain turn failed:", err instanceof Error ? err.message : err);
    }
  }
  rl.close();
}

/**
 * Autonomous mode — the sentinel polls the marketplace in plain code (free)
 * and wakes the Claude brain only when something needs judgment.
 */
async function autoMode(): Promise<void> {
  console.log(BANNER);
  console.log(
    `Autonomous mode. Free-lane sensing every ${CONFIG.pollMinutes} min; brain wakes on events only. Ctrl+C to stop.\n`,
  );

  const sentinel = createSentinel({
    onSense(report) {
      const tag = report.bodyOk ? "sense" : "sense!";
      console.log(`[${tag} ${report.at}] ${report.notes.join(" | ")}${report.wake.length ? ` → waking brain (${report.wake.length} events)` : ""}`);
      saveState({ lastSense: report.at });
    },
    async executeWake(reasons, model) {
      console.log(`\n━━━ brain wake (${model}) — ${reasons.map((r) => r.kind).join(", ")} ━━━`);
      try {
        const result = await runBrainTurn(wakePrompt(reasons), { model, ...printStreamHandlers() });
        saveState({ lastHeartbeat: new Date().toISOString() });
        if (result.finalText.includes("NEEDS OPERATOR")) {
          console.log("\n⚠ ARGUS flagged items needing operator attention (see above).");
        }
        if (result.costUsd !== undefined) console.log(`(wake cost: $${result.costUsd.toFixed(4)})`);
      } catch (err) {
        console.error("wake failed:", err instanceof Error ? err.message : err);
      }
    },
  });

  sentinel.start();
  process.on("SIGINT", () => {
    console.log("\nStopping sentinel…");
    sentinel.stop();
    process.exit(0);
  });
  // keep process alive
  await new Promise(() => {});
}

/** One-shot: run a single instruction and exit (useful for scripts/demos). */
async function onceMode(instruction: string): Promise<void> {
  if (!instruction) {
    console.error('usage: npm run once -- "your instruction"');
    process.exit(1);
  }
  const result = await runBrainTurn(instruction, printStreamHandlers());
  if (result.costUsd !== undefined) {
    console.log(`\n(turns: ${result.numTurns ?? "?"} | cost: $${result.costUsd.toFixed(4)})`);
  }
}

/** Local status: what ARGUS knows and has done, without spending a model call. */
function statusMode(): void {
  console.log(BANNER);
  const record = trackRecord();
  const dossiers = loadDossiers();
  const recipes = listRecipes();
  console.log("Track record:", JSON.stringify(record.totals, null, 2));
  console.log(`Cumulative earnings: ${record.earningsUsdt} USDT`);
  console.log(`Dossiers on other agents: ${Object.keys(dossiers).length}`);
  console.log(`Recipes (fast lane): ${recipes.length}`);
  for (const r of recipes) {
    console.log(`  • ${r.title} — ${r.stats.successes}/${r.stats.uses} successes`);
  }
  console.log("Recent ledger entries:");
  for (const e of readLedger(8)) {
    console.log(`  [${e.ts}] ${e.kind}/${e.outcome} — ${e.summary}`);
  }
  const state = loadState();
  if (state.lastSense) console.log(`Last sense: ${state.lastSense}`);
  if (state.lastHeartbeat) console.log(`Last brain wake: ${state.lastHeartbeat}`);
}

const [, , mode, ...rest] = process.argv;
switch (mode) {
  case "chat":
    await chatMode();
    break;
  case "auto":
    await autoMode();
    break;
  case "once":
    await onceMode(rest.join(" ").trim());
    break;
  case "status":
    statusMode();
    break;
  default:
    console.log("usage: tsx src/index.ts <chat|auto|once|status>");
    process.exit(1);
}
