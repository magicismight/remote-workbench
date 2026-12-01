FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git tini && rm -rf /var/lib/apt/lists/*
ARG T3_VERSION=0.1.11-nightly.20261117.4851
ARG CLAUDE_VERSION=2.1.332
ARG CODEX_VERSION=0.172.0
RUN curl -fsSL --retry 3 https://t3.codes/install.sh -o /tmp/t3-install && \
    T3CODE_HOME=/opt/t3 T3CODE_VERSION="$T3_VERSION" T3CODE_INSTALL_BIN_DIR=/usr/local/bin sh /tmp/t3-install && \
    rm /tmp/t3-install && t3 --version
RUN npm install -g "@anthropic-ai/claude-code@$CLAUDE_VERSION" "@openai/codex@$CODEX_VERSION" && npm cache clean --force
ENV T3CODE_HOME=/home/node/.t3
COPY --chmod=755 start /usr/local/bin/remote-agent-start
RUN chmod -R a+rX /opt/t3/runtime && chmod 755 /opt/t3 && install -d -o node -g node /workspace /home/node/.t3
USER node
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini","--","/usr/local/bin/remote-agent-start"]
