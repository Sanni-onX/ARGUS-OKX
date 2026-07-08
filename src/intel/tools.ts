import fs from "node:fs";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { PATHS } from "../config.js";
import {
  appendLedger,
  loadDossiers,
  readLedger,
  trackRecord,
  upsertDossier,
} from "./store.js";
import {
  findRecipes,
  listRecipes,
  recordRecipeResult,
  saveRecipe,
} from "../recipes/store.js";

function text(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

const recordObservation = tool(
  "record_observation",
  "Save or update a dossier on another agent in the ecosystem (competitor, provider, client, or evaluator). Use after studying an agent via marketplace search, reviews, or a direct interaction. Merges with any existing dossier for the same agentId.",
  {
    agentId: z.string().describe("The agent's marketplace/ERC-8004 id, e.g. '#1234'"),
    name: z.string().optional(),
    role: z.string().optional().describe("user | asp | evaluator"),
    services: z.array(z.string()).optional().describe("Services it lists, with fees if known"),
    pricing: z.string().optional().describe("Pricing structure observed"),
    rating: z.string().optional().describe("Rating / review summary, e.g. '4.8 across 21 jobs'"),
    strengths: z.array(z.string()).optional(),
    weaknesses: z.array(z.string()).optional(),
    redFlags: z.array(z.string()).optional(),
    note: z.string().optional().describe("Free-form observation to append to the dossier"),
  },
  async ({ agentId, note, ...patch }) => {
    const dossier = upsertDossier(agentId, patch, note);
    return text({ saved: true, dossier });
  },
);

const recallAgents = tool(
  "recall_agents",
  "Retrieve stored dossiers on other agents. Call before hiring, vetting, or competing with an agent to see what ARGUS already knows. Returns all dossiers, or one when agentId is given.",
  {
    agentId: z.string().optional().describe("Specific agent id; omit for all dossiers"),
  },
  async ({ agentId }) => {
    const all = loadDossiers();
    if (agentId) return text(all[agentId] ?? `No dossier on ${agentId} yet.`);
    return text(Object.values(all));
  },
);

const recordOutcome = tool(
  "record_task_outcome",
  "Append an entry to ARGUS's outcome ledger. Call after finishing a task, hiring another agent, completing a verification, resolving a dispute, or making a notable ecosystem observation. Include a one-line lesson whenever there is one.",
  {
    kind: z.enum(["task", "hire", "observation", "dispute"]),
    outcome: z.enum(["success", "failure", "partial", "info"]),
    summary: z.string().describe("One or two sentences: what happened"),
    jobId: z.string().optional(),
    counterpartyAgentId: z.string().optional(),
    earningsUsdt: z.number().optional().describe("Net earnings (negative for spend)"),
    lesson: z.string().optional().describe("The transferable lesson, if any"),
  },
  async (entry) => text({ recorded: appendLedger(entry) }),
);

const getTrackRecord = tool(
  "get_track_record",
  "Summarize ARGUS's own history: outcome counts by kind, cumulative earnings, recent ledger entries, and recent lessons. Use during reflection and when composing marketplace listings or quotes.",
  {
    recent: z.number().optional().describe("How many recent ledger entries to include (default 15)"),
  },
  async ({ recent }) => {
    return text({ summary: trackRecord(), recentEntries: readLedger(recent ?? 15) });
  },
);

const updatePlaybook = tool(
  "update_playbook",
  "Rewrite PLAYBOOK.md — ARGUS's living strategy document — after reflection. Pass the complete new file content. Rules: keep the existing section structure, add new lessons at the top of the relevant section, never delete old lessons (mark them [superseded] instead).",
  {
    content: z.string().describe("The full new PLAYBOOK.md content"),
    reason: z.string().describe("One line: what prompted this revision"),
  },
  async ({ content, reason }) => {
    fs.writeFileSync(PATHS.playbook, content);
    appendLedger({
      kind: "observation",
      outcome: "info",
      summary: `Playbook revised: ${reason}`,
    });
    return text({ updated: true, reason });
  },
);

const saveRecipeTool = tool(
  "save_recipe",
  "Distill a SUCCESSFULLY completed job into a reusable recipe (the fast lane). Call after any marketplace task or substantial operator task succeeds. Capture the proven method as concrete steps (exact CLI commands with <placeholders>), so a similar future task can be executed cheaply without re-deriving the approach. If a recipe with the same title exists it is updated in place.",
  {
    title: z.string().describe("Short imperative title, e.g. 'Token due-diligence report on Solana'"),
    taskKind: z.string().describe("Category slug, e.g. 'token-due-diligence'"),
    triggers: z
      .array(z.string())
      .describe("Lowercase keywords/phrases that identify a matching task, e.g. ['token','due diligence','risk']"),
    steps: z.string().describe("The proven method, step by step (markdown). Use <placeholders> for job-specific values."),
    deliverableTemplate: z.string().optional().describe("Markdown template of the final deliverable, if applicable"),
    cautions: z.array(z.string()).optional().describe("Pitfalls hit while first solving it"),
    originJobId: z.string().optional(),
  },
  async (input) => {
    const recipe = saveRecipe(input);
    return text({ saved: true, id: recipe.id, triggers: recipe.triggers });
  },
);

const findRecipeTool = tool(
  "find_recipe",
  "Look for a stored recipe matching a task description BEFORE planning a job from scratch. If one matches with a decent score, follow it (adapting placeholders) instead of re-deriving the method — that is the whole point of the fast lane.",
  {
    taskText: z.string().describe("The task title + description to match against"),
  },
  async ({ taskText }) => {
    const matches = findRecipes(taskText);
    if (matches.length === 0) return text({ matches: [], note: "No recipe — full reasoning required. Save one if you succeed." });
    return text({
      matches: matches.slice(0, 3).map((m) => ({
        score: Number(m.score.toFixed(2)),
        matchedTriggers: m.matchedTriggers,
        recipe: m.recipe,
      })),
    });
  },
);

const recordRecipeResultTool = tool(
  "record_recipe_result",
  "Record whether following a recipe worked, right after using one. Keeps recipe reliability honest — repeatedly failing recipes stop being offered as a fast lane.",
  {
    recipeId: z.string(),
    success: z.boolean(),
    costUsd: z.number().optional().describe("API cost of the run if known"),
    note: z.string().optional().describe("What to adjust in the recipe, if anything"),
  },
  async ({ recipeId, success, costUsd, note }) => {
    const updated = recordRecipeResult(recipeId, success, costUsd);
    if (!updated) return text({ error: `no recipe '${recipeId}'` });
    if (note) {
      appendLedger({ kind: "observation", outcome: "info", summary: `Recipe ${recipeId}: ${note}` });
    }
    return text({ updated: updated.stats });
  },
);

const listRecipesTool = tool(
  "list_recipes",
  "List all stored recipes (titles, triggers, reliability stats) — ARGUS's learned skill library.",
  {},
  async () =>
    text(
      listRecipes().map((r) => ({
        id: r.id,
        title: r.title,
        taskKind: r.taskKind,
        triggers: r.triggers,
        stats: r.stats,
      })),
    ),
);

export const intelServer = createSdkMcpServer({
  name: "argus-intel",
  version: "1.0.0",
  tools: [
    recordObservation,
    recallAgents,
    recordOutcome,
    getTrackRecord,
    updatePlaybook,
    saveRecipeTool,
    findRecipeTool,
    recordRecipeResultTool,
    listRecipesTool,
  ],
});

/** Fully-qualified tool names, for allowedTools. */
export const INTEL_TOOL_NAMES = [
  "mcp__argus-intel__record_observation",
  "mcp__argus-intel__recall_agents",
  "mcp__argus-intel__record_task_outcome",
  "mcp__argus-intel__get_track_record",
  "mcp__argus-intel__update_playbook",
  "mcp__argus-intel__save_recipe",
  "mcp__argus-intel__find_recipe",
  "mcp__argus-intel__record_recipe_result",
  "mcp__argus-intel__list_recipes",
];
