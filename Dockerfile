# ARGUS — full autonomous agent for Railway (always-on cloud mode).
# One container runs everything: sentinel (free lane), Claude brain (Agent SDK,
# proactive task discovery), A2A comms daemon (okx-a2a — reactive inbound-chat
# responder, provider configurable), pay-per-call storefront, and the
# password-protected operator dashboard.
FROM node:22-slim

# onchainos installer needs curl + certs; binary lands in /root/.local/bin
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates git procps \
  && rm -rf /var/lib/apt/lists/*
ENV PATH="/root/.local/bin:${PATH}"
RUN curl -sSL https://raw.githubusercontent.com/okx/onchainos-skills/main/install.sh | sh \
  && onchainos --version \
  # Symlink onchainos onto the standard system PATH. Codex spawns its shell
  # commands with /bin/bash whose PATH is /usr/local/bin:/usr/bin:/bin and does
  # NOT include /root/.local/bin — so codex sessions (our brain AND the okx-a2a
  # daemon's inbound handlers) get "onchainos: command not found" and can't run
  # any marketplace action. The symlink makes it resolvable everywhere.
  && ln -sf "$(command -v onchainos)" /usr/local/bin/onchainos \
  && /usr/local/bin/onchainos --version

# A2A comms runtime (XMTP daemon) + both CLI AI providers it can drive:
# Claude Code (Agent SDK's engine; ANTHROPIC_API_KEY) and OpenAI Codex (the
# daemon's default provider for inbound A2A chat; OPENAI_API_KEY). Having
# both installed means OKX_A2A_AI_PROVIDER can switch without a rebuild.
RUN npm install -g @okxweb3/a2a-node@latest @anthropic-ai/claude-code@latest @openai/codex@latest

# Global Codex config for EVERY codex invocation in this container: our brain
# AND the okx-a2a daemon's spawned inbound-chat sessions.
#   model                  — cheapest tier (gpt-5.4-mini); keeps OpenAI spend low.
#   model_reasoning_effort — "low": gpt-5.4-mini is a reasoning model and at its
#     default effort each turn is slow; an agentic session compounds that into
#     minutes and the marketplace task-response window times out (the exact cause
#     of the earlier "no response" listing rejection). "low" keeps replies fast
#     while still enough for the skill-driven task flow.
#   hide_agent_reasoning   — don't spend tokens/time streaming reasoning summaries.
RUN mkdir -p /root/.codex && printf 'model = "gpt-5.4-mini"\nmodel_reasoning_effort = "low"\nhide_agent_reasoning = true\n' > /root/.codex/config.toml

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY tsconfig.json CLAUDE.md AGENTS.md ./
COPY src ./src
COPY public ./public
COPY memory ./memory
COPY .agents ./.agents
# Agent SDK discovers project skills at .claude/skills
RUN mkdir -p .claude && ln -s /app/.agents/skills /app/.claude/skills

# Required env at runtime:
#   OKX_API_KEY / OKX_SECRET_KEY / OKX_PASSPHRASE — Onchain OS credentials
#   OPENAI_API_KEY                                — okx-a2a's AI provider (inbound A2A chat)
#   ARGUS_DASHBOARD_TOKEN                         — operator console password
#   A2MCP_RECIPIENT                               — ARGUS's agent wallet
# Optional:
#   ANTHROPIC_API_KEY  — powers the sentinel's proactive brain (task triage,
#                         reflection, dashboard chat). Not required for A2A
#                         chat responsiveness — that's Codex's job below.
#   ARGUS_DATA_DIR=/data (mount a volume)
ENV ARGUS_CLOUD=1
# okx-a2a's default AI provider for spawned inbound-chat sessions. Override
# per-deploy with OKX_A2A_AI_PROVIDER=claude to switch back.
ENV OKX_A2A_AI_PROVIDER=codex
# Container runs as root; both CLIs refuse permission-skip under root unless
# they know it's a sandbox. Applies to Agent SDK wakes AND okx-a2a sessions.
ENV IS_SANDBOX=1
EXPOSE 8787
CMD ["npx", "tsx", "src/server.ts"]
