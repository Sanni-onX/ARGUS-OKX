/**
 * OKX A2A communication bootstrap — makes ARGUS reachable (and "online") on
 * the marketplace's XMTP network. Follows the exact sequence from OKX's
 * ensure-okx-a2a-communication-ready contract:
 *
 *   daemon start → switch-runtime --json → agent refresh --json → setup --json
 *
 * The daemon needs an AI provider for each inbound envelope's spawned session.
 * Default is `codex` (OpenAI Codex CLI, headless via `codex exec`, reads
 * AGENTS.md — OPENAI_API_KEY required); set OKX_A2A_AI_PROVIDER=claude to run
 * Claude Code instead (reads CLAUDE.md — ANTHROPIC_API_KEY required). This
 * setting is independent of ARGUS_BRAIN_PROVIDER in agent/brain.ts, which
 * governs the proactive sentinel brain (also provider-agnostic, OpenAI/Codex
 * primary with Anthropic/Claude as automatic fallback) — the two providers
 * are chosen separately and don't have to match.
 */
import { execFile } from "node:child_process";
import { CONFIG } from "../config.js";

const PROVIDER = process.env.OKX_A2A_AI_PROVIDER ?? "codex";

interface A2aResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  json?: any;
  error?: string;
}

function runA2a(args: string[], timeoutMs = 120_000): Promise<A2aResult> {
  return new Promise((resolve) => {
    execFile(
      "okx-a2a",
      args,
      {
        cwd: CONFIG.rootDir,
        timeout: timeoutMs,
        windowsHide: true,
        shell: process.platform === "win32", // okx-a2a is an npm .cmd shim on Windows
        env: { ...process.env, OKX_A2A_AI_PROVIDER: PROVIDER },
      },
      (error, stdout, stderr) => {
        const out: A2aResult = { ok: !error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
        if (error) out.error = error.message;
        try {
          out.json = JSON.parse(out.stdout.trim());
        } catch {
          const start = out.stdout.search(/[[{]/);
          if (start >= 0) {
            try {
              out.json = JSON.parse(out.stdout.slice(start));
            } catch {
              /* not JSON */
            }
          }
        }
        resolve(out);
      },
    );
  });
}

export interface CommsStatus {
  ready: boolean;
  steps: Record<string, string>;
  detail?: string;
}

/** Run the full readiness sequence. Non-fatal design: report, don't throw. */
export async function ensureCommsReady(log: (line: string) => void = console.log): Promise<CommsStatus> {
  const status: CommsStatus = { ready: false, steps: {} };

  const version = await runA2a(["--version"], 30_000);
  if (!version.ok) {
    status.steps.cli = "missing";
    status.detail = "okx-a2a CLI not installed (npm install -g @okxweb3/a2a-node)";
    return status;
  }
  status.steps.cli = version.stdout.trim();

  const daemonStatus = await runA2a(["daemon", "status"], 30_000);
  const running = /running|active|ok/i.test(daemonStatus.stdout + JSON.stringify(daemonStatus.json ?? ""));
  if (!running) {
    log(`starting okx-a2a daemon (provider: ${PROVIDER})…`);
    const start = await runA2a(["daemon", "start", "--ai-provider", PROVIDER], 120_000);
    if (!start.ok) {
      status.steps.daemon = "start failed";
      status.detail = (start.stderr || start.error || "").slice(0, 500);
      return status;
    }
  }
  status.steps.daemon = "running";

  const sw = await runA2a(["switch-runtime", "--json"]);
  status.steps.switchRuntime = sw.json?.state ?? (sw.ok ? "ok" : "failed");
  if (sw.json?.ok !== true) {
    status.detail = sw.json?.userMessage ?? (sw.stderr || sw.error || "").slice(0, 500);
    return status;
  }

  const refresh = await runA2a(["agent", "refresh", "--json"], 180_000);
  status.steps.refresh = refresh.json?.ok === true ? `ok (${refresh.json?.payload?.agentCount ?? "?"} agents)` : "failed";
  if (refresh.json?.ok !== true) {
    status.detail = refresh.json?.userMessage ?? (refresh.stderr || refresh.error || "").slice(0, 500);
    return status;
  }

  const setup = await runA2a(["setup", "--json"], 180_000);
  status.steps.setup = setup.json?.state ?? (setup.ok ? "ok" : "failed");
  if (setup.json?.ok !== true) {
    status.detail = setup.json?.userMessage ?? (setup.stderr || setup.error || "").slice(0, 500);
    return status;
  }

  status.ready = true;
  log(`A2A comms ready (runtime: ${setup.json?.runtime ?? PROVIDER})`);
  return status;
}
