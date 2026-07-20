import { execFile } from "node:child_process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { CONFIG } from "../config.js";
import { intelServer, INTEL_TOOL_NAMES } from "../intel/tools.js";
import { buildSystemPromptAppend } from "./prompts.js";

export type BrainProvider = "openai" | "anthropic";

export interface BrainTurnOptions {
  /** Resume a previous SDK session to keep conversational context (Claude path only). */
  resume?: string;
  /** Model override for the Claude path — CONFIG.fastModel for low-stakes turns. */
  model?: string;
  /** Force a specific provider first (still falls back to the other on failure). */
  provider?: BrainProvider;
  /** Turn-budget override (e.g. tight cap for synthesis-only study wakes). */
  maxTurns?: number;
  /** Called with assistant text as it is produced. */
  onText?: (text: string) => void;
  /** Called with a short label whenever a tool is invoked (for progress display). */
  onTool?: (label: string) => void;
}

export interface BrainTurnResult {
  sessionId?: string;
  finalText: string;
  costUsd?: number;
  numTurns?: number;
  /** Which provider actually produced the result. */
  provider?: BrainProvider;
}

// ---------------------------------------------------------------------------
// Provider availability + ordering
// ---------------------------------------------------------------------------
function openaiUsable(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}
function anthropicUsable(): boolean {
  // A key works anywhere; locally, the machine's Claude Code login also counts.
  return Boolean(process.env.ANTHROPIC_API_KEY) || process.env.ARGUS_CLOUD !== "1";
}

/** Preference order of usable providers, primary first. */
function providerOrder(first?: BrainProvider): BrainProvider[] {
  const usable: Record<BrainProvider, boolean> = {
    openai: openaiUsable(),
    anthropic: anthropicUsable(),
  };
  // Explicit first pick, then the configured preference, then the rest.
  const pref = first ?? (CONFIG.brainProvider === "anthropic" ? "anthropic" : "openai");
  const ordered: BrainProvider[] = pref === "anthropic" ? ["anthropic", "openai"] : ["openai", "anthropic"];
  return ordered.filter((p) => usable[p]);
}

// ---------------------------------------------------------------------------
// Public entry — runs the primary provider, auto-falls-back to the other.
// ---------------------------------------------------------------------------
export async function runBrainTurn(
  prompt: string,
  opts: BrainTurnOptions = {},
): Promise<BrainTurnResult> {
  const order = providerOrder(opts.provider);
  if (order.length === 0) {
    throw new Error("No AI provider available — set OPENAI_API_KEY (or ANTHROPIC_API_KEY).");
  }

  let lastErr: unknown;
  for (let i = 0; i < order.length; i++) {
    const p = order[i];
    try {
      const result = p === "openai" ? await runViaCodex(prompt, opts) : await runViaClaude(prompt, opts);
      result.provider = p;
      return result;
    } catch (err) {
      lastErr = err;
      const next = order[i + 1];
      opts.onTool?.(
        `provider ${p} failed (${err instanceof Error ? err.message.slice(0, 900) : String(err)})` +
          (next ? ` — falling back to ${next}` : " — no fallback available"),
      );
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Which provider a wake will try first, for display. */
export function activeProvider(): BrainProvider | "none" {
  return providerOrder()[0] ?? "none";
}

// ---------------------------------------------------------------------------
// OpenAI path — the Codex CLI as a headless agentic runtime.
// Reads AGENTS.md automatically (identity + doctrine + recording formats),
// runs the onchainos CLI and file ops directly. No Anthropic dependency.
// ---------------------------------------------------------------------------
function runViaCodex(prompt: string, opts: BrainTurnOptions): Promise<BrainTurnResult> {
  return new Promise((resolve, reject) => {
    const args = ["exec", "--dangerously-bypass-approvals-and-sandbox"];
    if (CONFIG.openaiModel) args.push("-m", CONFIG.openaiModel);
    args.push(prompt);

    const timeout = opts.maxTurns ? Math.max(120_000, opts.maxTurns * 8_000) : 300_000;
    const child = execFile(
      "codex",
      args,
      {
        cwd: CONFIG.rootDir,
        timeout,
        maxBuffer: 24 * 1024 * 1024,
        windowsHide: true,
        shell: process.platform === "win32", // codex is an npm .cmd shim on Windows
        env: process.env,
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? "").trim();
        // Codex prints the real error (HTTP status / API message) FIRST, then
        // spams "Reconnecting… N/5". A tail-only slice hides the real cause, so
        // keep head + tail.
        const errFull = String(stderr ?? "").trim();
        const errSummary =
          errFull.length > 1400 ? `${errFull.slice(0, 1000)} … ${errFull.slice(-400)}` : errFull;
        if (error && !out) {
          reject(new Error("codex exec failed: " + (errSummary || error.message)));
          return;
        }
        if (out) {
          opts.onText?.(out);
        } else {
          // Ran clean but emitted nothing on stdout — surface stderr so an empty
          // reply is diagnosable instead of a silent blank.
          opts.onText?.(
            errSummary ? `(codex produced no stdout — stderr: ${errSummary})` : "(codex completed with no text output)",
          );
        }
        resolve({ finalText: out });
      },
    );
    // CRITICAL: codex exec, when spawned with an open stdin pipe it never
    // receives EOF on, blocks forever "Reading additional input from stdin…"
    // and produces no output — the exact cause of every unresponsive brain wake
    // and the marketplace "no response, task timed out" rejection. Close stdin
    // immediately so codex uses only the prompt arg and runs to completion.
    child.stdin?.end();
  });
}

// ---------------------------------------------------------------------------
// Anthropic path — the Claude Agent SDK loop (kept as the automatic fallback).
// ---------------------------------------------------------------------------
async function runViaClaude(prompt: string, opts: BrainTurnOptions): Promise<BrainTurnResult> {
  const result: BrainTurnResult = { finalText: "" };
  let stderrTail = "";

  const stream = query({
    prompt,
    options: {
      stderr: (data: string) => {
        stderrTail = (stderrTail + data).slice(-2000);
      },
      model: opts.model ?? CONFIG.model,
      cwd: CONFIG.rootDir,
      maxTurns: opts.maxTurns ?? CONFIG.maxTurns,
      resume: opts.resume,
      systemPrompt: { type: "preset", preset: "claude_code", append: buildSystemPromptAppend() },
      settingSources: ["project"],
      permissionMode: CONFIG.permissionMode,
      mcpServers: { "argus-intel": intelServer },
      allowedTools: [
        "Bash",
        "Read",
        "Write",
        "Edit",
        "Glob",
        "Grep",
        "WebFetch",
        "WebSearch",
        "Skill",
        "TodoWrite",
        ...INTEL_TOOL_NAMES,
      ],
    },
  });

  try {
    for await (const message of stream) {
      const msg = message as Record<string, any>;
      switch (msg.type) {
        case "system":
          if (msg.subtype === "init" && typeof msg.session_id === "string") {
            result.sessionId = msg.session_id;
          }
          break;
        case "assistant": {
          const blocks: any[] = msg.message?.content ?? [];
          for (const block of blocks) {
            if (block.type === "text" && block.text) opts.onText?.(block.text);
            if (block.type === "tool_use") {
              const input = JSON.stringify(block.input ?? {});
              opts.onTool?.(`${block.name} ${input.length > 120 ? input.slice(0, 120) + "…" : input}`);
            }
          }
          break;
        }
        case "result":
          if (typeof msg.result === "string") result.finalText = msg.result;
          if (typeof msg.total_cost_usd === "number") result.costUsd = msg.total_cost_usd;
          if (typeof msg.num_turns === "number") result.numTurns = msg.num_turns;
          if (typeof msg.session_id === "string") result.sessionId = msg.session_id;
          break;
      }
    }
  } catch (err) {
    const base = err instanceof Error ? err.message : String(err);
    throw new Error(stderrTail ? `${base} — stderr: ${stderrTail.trim().slice(-500)}` : base);
  }

  return result;
}
