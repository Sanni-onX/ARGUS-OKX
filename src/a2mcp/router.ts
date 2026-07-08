/**
 * ARGUS A2MCP router — pay-per-call Token Risk Snapshot.
 * Mountable into any express app (standalone service or the unified cloud
 * server). Payment rides OKX's a2a-pay rails: issue charge → 402 → buyer pays
 * → verify status → serve once. See service.ts header for the full flow.
 */
import fs from "node:fs";
import path from "node:path";
import express, { type Router } from "express";
import { CONFIG } from "../config.js";
import { appendLedger } from "../intel/store.js";
import { auxComplete } from "../llm/analyst.js";
import { getMyAgents, paymentCli, runOnchainos } from "../reflex/onchainos.js";

export const FEE_USDT = process.env.A2MCP_FEE_USDT ?? "0.25";
export const SERVICE_NAME = "Token Risk Snapshot";
const ISSUED_FILE = path.join(CONFIG.dataDir, "a2mcp-issued.json");

interface IssuedCharge {
  paymentId: string;
  tokenAddress: string;
  chain: string;
  fee: string;
  createdAt: string;
  servedAt?: string;
}

function loadIssued(): Record<string, IssuedCharge> {
  try {
    return JSON.parse(fs.readFileSync(ISSUED_FILE, "utf8"));
  } catch {
    return {};
  }
}
function saveIssued(all: Record<string, IssuedCharge>): void {
  fs.mkdirSync(path.dirname(ISSUED_FILE), { recursive: true });
  fs.writeFileSync(ISSUED_FILE, JSON.stringify(all, null, 2));
}

/** ARGUS's agent wallet — where charges are paid. Env override wins. */
let recipient = process.env.A2MCP_RECIPIENT ?? "";
export async function resolveRecipient(): Promise<string> {
  if (recipient) return recipient;
  const { agents } = await getMyAgents();
  const wallet = agents[0]?.raw?.agentWalletAddress ?? agents[0]?.raw?.ownerAddress;
  if (!wallet) throw new Error("no agent wallet found — is ARGUS registered and the wallet logged in?");
  recipient = String(wallet);
  return recipient;
}

const CHAINS = new Set([
  "ethereum", "solana", "base", "bsc", "polygon", "arbitrum", "xlayer", "sui",
]);

export function manifest(_req: express.Request, res: express.Response): void {
  res.json({
    agent: "ARGUS (#4673, ERC-8004 on XLayer)",
    service: SERVICE_NAME,
    description:
      "Deterministic risk snapshot for any token: basic info, detailed price data, advanced risk metadata (creator history, holder concentration), and a security scan — one call, evidence included.",
    price: { amount: FEE_USDT, symbol: "USDT" },
    payment: "OKX Agent Payments Protocol (a2a-pay payment link)",
    usage: [
      `POST /v1/token-snapshot {"tokenAddress":"0x…","chain":"ethereum"} → 402 with paymentId + terms`,
      `pay the paymentId, then POST again with {"tokenAddress","chain","paymentId"} → 200 with the snapshot`,
    ],
  });
}

export function createA2mcpRouter(): Router {
  const router = express.Router();
  router.use(express.json());

  router.get("/a2mcp", manifest);
  // Marketplace endpoint validators GET the registered URL — answer with the
  // service manifest (the paid flow itself is POST on the same path).
  router.get("/v1/token-snapshot", manifest);

  router.get("/healthz", async (_req, res) => {
    const status = await runOnchainos(["wallet", "status"], 20_000);
    const loggedIn = status.json?.data?.loggedIn === true || status.json?.loggedIn === true;
    res.status(loggedIn ? 200 : 503).json({ ok: loggedIn, wallet: loggedIn ? "session live" : "no session" });
  });

  router.post("/v1/token-snapshot", async (req, res) => {
    try {
      const tokenAddress = String(req.body?.tokenAddress ?? "").trim();
      const chain = String(req.body?.chain ?? "ethereum").trim().toLowerCase();
      const paymentId = req.body?.paymentId ? String(req.body.paymentId).trim() : undefined;

      const validToken = /^[A-Za-z0-9]{20,64}$/.test(tokenAddress.replace(/^0x/, ""));
      const validChain = CHAINS.has(chain);

      // Payment-required comes FIRST: a bare/underspecified unpaid POST gets a
      // 402 with the terms (endpoint probes included), not a 400.
      if (!paymentId && (!validToken || !validChain)) {
        return res.status(402).json({
          error: "payment required",
          service: SERVICE_NAME,
          amount: FEE_USDT,
          symbol: "USDT",
          payment: "OKX Agent Payments Protocol (a2a-pay payment link)",
          howTo: `POST this path with {"tokenAddress":"0x…","chain":"ethereum|solana|…"} to receive a paymentId; pay it; then POST again with the paymentId to redeem the snapshot`,
        });
      }
      if (!validToken) return res.status(400).json({ error: "tokenAddress missing or malformed" });
      if (!validChain) return res.status(400).json({ error: `unsupported chain '${chain}'`, supported: [...CHAINS] });

      // ---- no payment yet → issue a charge, reply 402 with terms ----
      if (!paymentId) {
        const to = await resolveRecipient();
        const created = await paymentCli([
          "payment", "a2a-pay", "create",
          "--type", "charge",
          "--amount", FEE_USDT,
          "--symbol", "USDT",
          "--recipient", to,
          "--description", `ARGUS ${SERVICE_NAME}: ${tokenAddress} (${chain})`,
        ]);
        const id = created.json?.data?.payment_id ?? created.json?.payment_id;
        if (!created.ok || !id) {
          return res.status(502).json({ error: "could not create payment link", detail: created.error ?? created.stderr });
        }
        const payUrl = created.json?.data?.deliveries?.url ?? created.json?.deliveries?.url;

        const issued = loadIssued();
        issued[id] = { paymentId: id, tokenAddress, chain, fee: FEE_USDT, createdAt: new Date().toISOString() };
        saveIssued(issued);

        return res.status(402).json({
          error: "payment required",
          service: SERVICE_NAME,
          paymentId: id,
          amount: FEE_USDT,
          symbol: "USDT",
          recipient: to,
          ...(payUrl ? { payUrl } : {}),
          redeem: "POST /v1/token-snapshot again with the same tokenAddress/chain plus this paymentId once paid",
          expiresInSeconds: 1800,
        });
      }

      // ---- payment presented → verify, serve once ----
      const issued = loadIssued();
      const charge = issued[paymentId];
      if (!charge) return res.status(402).json({ error: "unknown paymentId — request a fresh charge first" });
      if (charge.servedAt) return res.status(402).json({ error: "paymentId already redeemed — one payment, one snapshot" });
      if (charge.tokenAddress !== tokenAddress || charge.chain !== chain) {
        return res.status(402).json({ error: "paymentId was issued for a different tokenAddress/chain" });
      }

      const statusRes = await paymentCli(["payment", "a2a-pay", "status", "--payment-id", paymentId]);
      const status = String(statusRes.json?.data?.status ?? statusRes.json?.status ?? "unknown").toLowerCase();
      if (status === "pending" || status === "settling") {
        return res.status(402).json({ error: `payment ${status} — retry shortly`, paymentId, retryAfterSeconds: 3 });
      }
      if (status !== "completed") {
        return res.status(402).json({ error: `payment not completed (status: ${status}) — request a fresh charge`, paymentId });
      }

      const report = await runOnchainos(["token", "report", "--address", tokenAddress, "--chain", chain], 90_000);
      if (!report.ok || !report.json) {
        return res.status(502).json({ error: "snapshot pipeline failed — payment NOT consumed, retry this call", detail: report.error ?? report.stderr });
      }

      charge.servedAt = new Date().toISOString();
      saveIssued(issued);
      appendLedger({
        kind: "task",
        outcome: "success",
        summary: `A2MCP ${SERVICE_NAME} served: ${tokenAddress} (${chain}), payment ${paymentId}`,
        earningsUsdt: Number(charge.fee),
      });

      // Optional analyst note via the auxiliary LLM lane (OpenAI/Venice credit).
      const analystNote = await auxComplete(
        "You are a blockchain risk analyst. Given raw token data (info, price, risk metadata, security scan), write a 3-5 sentence plain-language risk summary. Be factual and cautious; cite the specific fields that drive each conclusion; no financial advice.",
        JSON.stringify(report.json).slice(0, 12_000),
      );

      return res.json({
        service: SERVICE_NAME,
        agent: "ARGUS #4673",
        tokenAddress,
        chain,
        generatedAt: new Date().toISOString(),
        ...(analystNote ? { analystNote } : {}),
        snapshot: report.json,
      });
    } catch (err) {
      return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  return router;
}
