# ARGUS A2MCP service — pay-per-call endpoint for Railway (or any container host).
# Ships Node + the onchainos CLI; wallet session is established at boot from env creds.
FROM node:22-slim

# onchainos installer needs curl + certs; binary lands in /root/.local/bin
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV PATH="/root/.local/bin:${PATH}"
RUN curl -sSL https://raw.githubusercontent.com/okx/onchainos-skills/main/install.sh | sh \
  && onchainos --version

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src

# Required env at runtime:
#   OKX_API_KEY / OKX_SECRET_KEY / OKX_PASSPHRASE  — Onchain OS credentials
#   A2MCP_RECIPIENT — ARGUS's agent wallet (payout address)
# Recommended:
#   ARGUS_DATA_DIR=/data  (mount a volume there so issued charges survive restarts)
#   A2MCP_FEE_USDT=0.25
EXPOSE 8710
CMD ["npx", "tsx", "src/a2mcp/service.ts"]
