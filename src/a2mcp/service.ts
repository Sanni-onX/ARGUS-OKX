/**
 * Standalone entry for the A2MCP pay-per-call service (`npm run a2mcp`).
 * The unified cloud server (server.ts with ARGUS_CLOUD=1) mounts the same
 * router; this entry exists for running the storefront alone.
 */
import express from "express";
import { createA2mcpRouter, manifest, resolveRecipient, FEE_USDT, SERVICE_NAME } from "./router.js";
import { ensureWalletSession } from "../reflex/onchainos.js";

const PORT = Number(process.env.PORT ?? process.env.A2MCP_PORT ?? 8710);

const app = express();
app.get("/", manifest); // standalone: manifest also at root
app.use(createA2mcpRouter());

try {
  await ensureWalletSession();
  const to = await resolveRecipient();
  app.listen(PORT, () => {
    console.log(`ARGUS A2MCP service → listening on :${PORT}`);
    console.log(`selling: ${SERVICE_NAME} @ ${FEE_USDT} USDT per call (a2a-pay) → ${to}`);
  });
} catch (err) {
  console.error("A2MCP boot failed:", err instanceof Error ? err.message : err);
  process.exit(1);
}
