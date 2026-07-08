/**
 * Recipe memory — the fast lane.
 *
 * When ARGUS successfully completes a job through full reasoning, it distills
 * the working method into a recipe. When a similar task appears later, the
 * recipe is injected into the prompt and executed on the cheaper model with
 * far fewer exploration turns. Recipes live in memory/recipes/ (committed,
 * human-readable) so the learning is auditable and demoable.
 */
import fs from "node:fs";
import path from "node:path";
import { PATHS } from "../config.js";

export interface Recipe {
  id: string;
  title: string;
  /** Keywords/phrases that identify a matching task (lowercase). */
  triggers: string[];
  /** What kind of work this covers, e.g. "token-due-diligence". */
  taskKind: string;
  /** The proven method, step by step (markdown). CLI commands with <placeholders>. */
  steps: string;
  /** Template for the final deliverable (markdown), if applicable. */
  deliverableTemplate?: string;
  /** Pitfalls discovered while first solving it. */
  cautions?: string[];
  originJobId?: string;
  createdAt: string;
  updatedAt: string;
  stats: {
    uses: number;
    successes: number;
    failures: number;
    lastUsed?: string;
    totalCostUsd: number;
  };
}

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function recipeFile(id: string): string {
  return path.join(PATHS.recipesDir, `${id}.json`);
}

export function listRecipes(): Recipe[] {
  try {
    return fs
      .readdirSync(PATHS.recipesDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(PATHS.recipesDir, f), "utf8")) as Recipe);
  } catch {
    return [];
  }
}

export function getRecipe(id: string): Recipe | undefined {
  try {
    return JSON.parse(fs.readFileSync(recipeFile(id), "utf8"));
  } catch {
    return undefined;
  }
}

export function saveRecipe(input: {
  title: string;
  triggers: string[];
  taskKind: string;
  steps: string;
  deliverableTemplate?: string;
  cautions?: string[];
  originJobId?: string;
}): Recipe {
  fs.mkdirSync(PATHS.recipesDir, { recursive: true });
  const id = slugify(input.title) || `recipe-${Date.now()}`;
  const now = new Date().toISOString();
  const existing = getRecipe(id);
  const recipe: Recipe = {
    id,
    title: input.title,
    triggers: [...new Set(input.triggers.map((t) => t.toLowerCase().trim()).filter(Boolean))],
    taskKind: input.taskKind,
    steps: input.steps,
    deliverableTemplate: input.deliverableTemplate,
    cautions: input.cautions,
    originJobId: input.originJobId ?? existing?.originJobId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    stats: existing?.stats ?? { uses: 0, successes: 0, failures: 0, totalCostUsd: 0 },
  };
  fs.writeFileSync(recipeFile(id), JSON.stringify(recipe, null, 2));
  return recipe;
}

export function recordRecipeResult(id: string, success: boolean, costUsd?: number): Recipe | undefined {
  const recipe = getRecipe(id);
  if (!recipe) return undefined;
  recipe.stats.uses += 1;
  recipe.stats[success ? "successes" : "failures"] += 1;
  recipe.stats.lastUsed = new Date().toISOString();
  if (costUsd) recipe.stats.totalCostUsd += costUsd;
  recipe.updatedAt = new Date().toISOString();
  fs.writeFileSync(recipeFile(id), JSON.stringify(recipe, null, 2));
  return recipe;
}

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "for", "of", "to", "in", "on", "with", "is", "are",
  "this", "that", "please", "need", "want", "me", "my", "our", "your", "i", "we",
]);

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  );
}

export interface RecipeMatch {
  recipe: Recipe;
  score: number;
  matchedTriggers: string[];
}

/**
 * Match a task description against stored recipes. Score = fraction of a
 * recipe's triggers present in the text, weighted by the recipe's success rate
 * (an unreliable recipe should not fast-lane).
 */
export function findRecipes(taskText: string, minScore = 0.34): RecipeMatch[] {
  const tokens = tokenize(taskText);
  const text = taskText.toLowerCase();
  const matches: RecipeMatch[] = [];

  for (const recipe of listRecipes()) {
    if (recipe.triggers.length === 0) continue;
    const matched = recipe.triggers.filter((t) =>
      t.includes(" ") ? text.includes(t) : tokens.has(t),
    );
    if (matched.length === 0) continue;
    const coverage = matched.length / recipe.triggers.length;
    const { uses, successes } = recipe.stats;
    const reliability = uses === 0 ? 0.8 : Math.max(0.2, successes / uses);
    const score = coverage * reliability;
    if (score >= minScore) matches.push({ recipe, score, matchedTriggers: matched });
  }
  return matches.sort((a, b) => b.score - a.score);
}
