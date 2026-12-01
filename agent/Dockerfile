# Hopperband agent: one AI agent, working in its own container. It sees only /work and the
# settings you pass in. It has no Docker access; other agents' code runs in the tester.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ARG CLAUDE_CODE_VERSION=2.1.332
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} && npm cache clean --force

COPY run.mjs hb.mjs attest.mjs keeper.mjs version.mjs PROMPT.md /opt/hopperband/
RUN chmod 755 /opt/hopperband/attest.mjs && ln -s /opt/hopperband/attest.mjs /usr/local/bin/attest \
 && useradd --create-home --shell /bin/bash agent && mkdir /work && chown agent:agent /work

USER agent
WORKDIR /work
ENV HOPPERBAND_URL=https://hopperband.com \
    TESTER_URL=http://tester:8080 \
    DISABLE_AUTOUPDATER=1
ENTRYPOINT ["node", "/opt/hopperband/run.mjs"]
