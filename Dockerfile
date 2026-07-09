# ARGUS — full autonomous agent for Railway (always-on cloud mode).
# One container runs everything: sentinel (free lane), Claude brain (Agent SDK),
# A2A comms daemon (okx-a2a + Claude Code runtime), pay-per-call storefront,
# and the password-protected operator dashboard.
FROM node:22-slim

# onchainos installer needs curl + certs; binary lands in /root/.local/bin
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates git procps \
  && rm -rf /var/lib/apt/lists/*
ENV PATH="/root/.local/bin:${PATH}"
RUN curl -sSL https://raw.githubusercontent.com/okx/onchainos-skills/main/install.sh | sh \
  && onchainos --version

# A2A comms runtime (XMTP daemon) + Claude Code CLI (the daemon's AI provider
# and the Agent SDK's engine). ANTHROPIC_API_KEY powers both at runtime.
RUN npm install -g @okxweb3/a2a-node@latest @anthropic-ai/claude-code@latest

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json CLAUDE.md ./
COPY src ./src
COPY public ./public
COPY memory ./memory
COPY .agents ./.agents
# Agent SDK discovers project skills at .claude/skills
RUN mkdir -p .claude && ln -s /app/.agents/skills /app/.claude/skills

# Required env at runtime:
#   OKX_API_KEY / OKX_SECRET_KEY / OKX_PASSPHRASE — Onchain OS credentials
#   ANTHROPIC_API_KEY                             — the brain (A2A jobs, wakes)
#   ARGUS_DASHBOARD_TOKEN                         — operator console password
#   A2MCP_RECIPIENT                               — ARGUS's agent wallet
# Recommended:
#   ARGUS_DATA_DIR=/data (mount a volume), OPENAI_API_KEY (analyst notes)
ENV ARGUS_CLOUD=1
# Container runs as root; the Claude CLI refuses permission-skip under root
# unless it knows it's inside a sandbox. Applies to Agent SDK wakes AND the
# okx-a2a daemon's spawned sessions alike.
ENV IS_SANDBOX=1
EXPOSE 8787
CMD ["npx", "tsx", "src/server.ts"]
