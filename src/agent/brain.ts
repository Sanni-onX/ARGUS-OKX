import { query } from "@anthropic-ai/claude-agent-sdk";
import { CONFIG } from "../config.js";
import { intelServer, INTEL_TOOL_NAMES } from "../intel/tools.js";
import { buildSystemPromptAppend } from "./prompts.js";

export interface BrainTurnOptions {
  /** Resume a previous SDK session to keep conversational context. */
  resume?: string;
  /** Model override — CONFIG.fastModel for recipe-guided/low-stakes turns. */
  model?: string;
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
}

/**
 * Run one reasoning turn of ARGUS: a full agentic loop (Claude + skills + tools)
 * that ends when the model finishes acting on the prompt.
 */
export async function runBrainTurn(
  prompt: string,
  opts: BrainTurnOptions = {},
): Promise<BrainTurnResult> {
  const result: BrainTurnResult = { finalText: "" };

  const stream = query({
    prompt,
    options: {
      model: opts.model ?? CONFIG.model,
      cwd: CONFIG.rootDir,
      maxTurns: CONFIG.maxTurns,
      resume: opts.resume,
      // claude_code preset gives file/bash/skill behavior; the append makes it ARGUS.
      systemPrompt: { type: "preset", preset: "claude_code", append: buildSystemPromptAppend() },
      // Load .claude/ project settings so okx skills installed there are picked up.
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

  return result;
}
