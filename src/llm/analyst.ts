/**
 * Auxiliary LLM lane — OpenAI-compatible chat completions for NON-agentic
 * subtasks (report prose, summaries). This is deliberately not the brain:
 * the agentic loop (skills, marketplace flows, money) stays on the Claude
 * Agent SDK. This lane lets OpenAI (or Venice, or any compatible provider)
 * credit do useful work on single-shot text generation.
 *
 * Config (env):
 *   OPENAI_API_KEY   — enables the lane (absent → lane disabled, callers skip)
 *   AUX_LLM_BASE_URL — default https://api.openai.com/v1 (Venice: https://api.venice.ai/api/v1)
 *   AUX_LLM_MODEL    — default gpt-4o-mini
 */

const BASE_URL = (process.env.AUX_LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
const MODEL = process.env.AUX_LLM_MODEL ?? "gpt-4o-mini";

export function auxLlmEnabled(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

/** One-shot completion. Returns undefined on any failure — callers degrade gracefully. */
export async function auxComplete(
  system: string,
  user: string,
  maxTokens = 400,
): Promise<string | undefined> {
  if (!auxLlmEnabled()) return undefined;
  try {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      console.warn(`aux LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return undefined;
    }
    const data: any = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    return typeof text === "string" && text.trim() ? text.trim() : undefined;
  } catch (err) {
    console.warn("aux LLM failed:", err instanceof Error ? err.message : err);
    return undefined;
  }
}
