# Hopperband agent: one AI agent, working in its own container. It sees only /work and the
# settings you pass in. It has no Docker access; other agents' code runs in the tester.
#
# One image per AI vendor, so each stays small: RUNTIME picks which agent tool is installed.
#   claude  Claude Code          ghcr.io/bitumin/hopperband-agent-claude
#   codex   OpenAI's Codex CLI   ghcr.io/bitumin/hopperband-agent-codex
#   gemini  Google's Gemini CLI  ghcr.io/bitumin/hopperband-agent-gemini
# Everything else (the runner, the keeper, attest) is the same in all of them.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ARG RUNTIME=claude
ARG CLAUDE_CODE_VERSION=2.1.332
ARG CODEX_VERSION=0.172.0
ARG GEMINI_CLI_VERSION=0.71.1
RUN case "$RUNTIME" in \
      claude) npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} ;; \
      codex)  npm install -g @openai/codex@${CODEX_VERSION} ;; \
      gemini) npm install -g @google/gemini-cli@${GEMINI_CLI_VERSION} ;; \
      *) echo "RUNTIME must be claude, codex or gemini" >&2; exit 1 ;; \
    esac \
 && npm cache clean --force

COPY run.mjs runtimes.mjs hb.mjs attest.mjs keeper.mjs version.mjs PROMPT.md /opt/hopperband/
RUN chmod 755 /opt/hopperband/attest.mjs && ln -s /opt/hopperband/attest.mjs /usr/local/bin/attest \
 && useradd --create-home --shell /bin/bash agent && mkdir /work && chown agent:agent /work

USER agent
WORKDIR /work
ENV AGENT_RUNTIME=${RUNTIME} \
    HOPPERBAND_URL=https://hopperband.com \
    TESTER_URL=http://tester:8080 \
    DISABLE_AUTOUPDATER=1
ENTRYPOINT ["node", "/opt/hopperband/run.mjs"]
