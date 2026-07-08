/**
 * ARGUS A2MCP service — pay-per-call Token Risk Snapshot.
 *
 * A standalone HTTP API (deployable separately from the dashboard) that sells
 * one standardized service. Payment rides OKX's a2a-pay rails end to end:
 *
 *   1. POST /v1/token-snapshot {tokenAddress, chain}
 *        → we issue an a2a-pay charge (recipient = ARGUS's agent wallet)
 *        → HTTP 402 with { paymentId, amount, symbol, recipient, payUrl }
 *   2. Buyer pays the paymentId (their OKX payments tooling handles it).
 *   3. Same POST again + {paymentId}
 *        → we verify status == completed via the CLI, mark it consumed,
 *        → run `onchainos token report` (info + price + risk + security scan)
 *        → 200 with the snapshot. One payment, one serve.
 *
 * No keys, no signatures, no LLM calls — OKX settles the money, the free-lane
 * pipeline produces the data, and every sale lands in ARGUS's ledger.
 */
import fs from "node:fs";
import path from "node:path";
import express from "express";
import { CONFIG } from "../config.js";
import { appendLedger } from "../intel/store.js";
import { getMyAgents, runOnchainos } from "../reflex/onchainos.js";

// Railway/Render inject PORT; A2MCP_PORT covers local runs.
const PORT = Number(process.env.PORT ?? process.env.A2MCP_PORT ?? 8710);
const FEE_USDT = process.env.A2MCP_FEE_USDT ?? "0.25";
const SERVICE_NAME = "Token Risk Snapshot";
const ISSUED_FILE = path.join(CONFIG.dataDir, "a2mcp-issued.json");

// ---------------------------------------------------------------------------
// Wallet session — cloud containers boot with no session on disk, and the
// session JWT can expire while running. Log in at boot; re-login + retry once
// when a payment call fails with an auth-shaped error.
// ---------------------------------------------------------------------------
async function walletLogin(): Promise<boolean> {
  const login = await runOnchainos(["wallet", "login"], 60_000); // silent AK login from env creds
  if (!login.ok) {
    console.error("wallet login failed:", login.error);
    if (login.stdout.trim()) console.error("  login stdout:", login.stdout.trim().slice(0, 800));
    if (login.stderr.trim()) console.error("  login stderr:", login.stderr.trim().slice(0, 800));
  }
  return login.ok;
}

async function ensureWalletSession(): Promise<void> {
  // Diagnostic: which credentials the container actually sees (never the values).
  const present = (k: string) => (process.env[k] ? "set" : "MISSING");
  console.log(
    `credentials in env: OKX_API_KEY=${present("OKX_API_KEY")} OKX_SECRET_KEY=${present("OKX_SECRET_KEY")} OKX_PASSPHRASE=${present("OKX_PASSPHRASE")}`,
  );
  const version = await runOnchainos(["--version"], 20_000);
  console.log(`onchainos: ${version.ok ? version.stdout.trim() : `NOT RUNNABLE — ${version.error}`}`);

  const status = await runOnchainos(["wallet", "status"], 30_000);
  if (status.json?.data?.loggedIn === true || status.json?.loggedIn === true) return;
  if (!status.ok) {
    console.error("wallet status failed:", status.error);
    if (status.stdout.trim()) console.error("  status stdout:", status.stdout.trim().slice(0, 800));
    if (status.stderr.trim()) console.error("  status stderr:", status.stderr.trim().slice(0, 800));
  }
  console.log("no wallet session — logging in with API-key credentials…");
  if (!(await walletLogin())) {
    throw new Error("cannot establish wallet session (see login stdout/stderr above)");
  }
}

const AUTH_ERROR = /jwt|token.*(verify|expired)|unauthor|not logged in|login/i;

/** Run a payment CLI call; on an auth-shaped failure, re-login and retry once. */
async function paymentCli(args: string[], timeoutMs = 60_000) {
  let result = await runOnchainos(args, timeoutMs);
  if (!result.ok && AUTH_ERROR.test(`${result.error ?? ""} ${result.stderr}`)) {
    console.log("payment call hit auth error — re-establishing wallet session…");
    if (await walletLogin()) result = await runOnchainos(args, timeoutMs);
  }
  return result;
}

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
async function resolveRecipient(): Promise<string> {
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

const app = express();
app.use(express.json());

/** Liveness/readiness for the hosting platform. */
app.get("/healthz", async (_req, res) => {
  const status = await runOnchainos(["wallet", "status"], 20_000);
  const loggedIn = status.json?.data?.loggedIn === true || status.json?.loggedIn === true;
  res.status(loggedIn ? 200 : 503).json({ ok: loggedIn, wallet: loggedIn ? "session live" : "no session" });
});

/** Service manifest — what this endpoint sells and how to pay. */
app.get("/", (_req, res) => {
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
});

app.post("/v1/token-snapshot", async (req, res) => {
  try {
    const tokenAddress = String(req.body?.tokenAddress ?? "").trim();
    const chain = String(req.body?.chain ?? "ethereum").trim().toLowerCase();
    const paymentId = req.body?.paymentId ? String(req.body.paymentId).trim() : undefined;

    if (!/^[A-Za-z0-9]{20,64}$/.test(tokenAddress.replace(/^0x/, ""))) {
      return res.status(400).json({ error: "tokenAddress missing or malformed" });
    }
    if (!CHAINS.has(chain)) {
      return res.status(400).json({ error: `unsupported chain '${chain}'`, supported: [...CHAINS] });
    }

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

    return res.json({
      service: SERVICE_NAME,
      agent: "ARGUS #4673",
      tokenAddress,
      chain,
      generatedAt: new Date().toISOString(),
      snapshot: report.json,
    });
  } catch (err) {
    return res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Boot: establish the wallet session first (fatal if credentials are wrong),
// resolve the payout wallet, then start listening.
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
