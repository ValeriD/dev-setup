# syntax=docker/dockerfile:1.7
# Starter Compose dev image (ADR-0009): layers default Agent Kits and renders extensions at build time.

FROM ${templateOption:extensionBuilderImage} AS ext-builder
COPY --from=ghcr.io/valerid/dev-setup/kits/claude:2.1.310@sha256:0000000000000000000000000000000000000000000000000000000000000000 /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY --from=ghcr.io/valerid/dev-setup/kits/codex:0.164.0@sha256:0000000000000000000000000000000000000000000000000000000000000000 /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY extensions.resolved.json /in/extensions.resolved.json
RUN --mount=type=cache,target=/root/.cache/dev-setup-git \
    node /opt/extension-builder/cli.mjs \
      --input /in/extensions.resolved.json \
      --kits-etc /etc/dev-setup/kits \
      --out /out \
      --git-cache /root/.cache/dev-setup-git

FROM ${templateOption:image}
USER root
COPY --from=ghcr.io/valerid/dev-setup/kits/claude:2.1.310@sha256:0000000000000000000000000000000000000000000000000000000000000000 / /
COPY --from=ghcr.io/valerid/dev-setup/kits/codex:0.164.0@sha256:0000000000000000000000000000000000000000000000000000000000000000 / /
COPY --from=ext-builder /out/ /
RUN mkdir -p /home/node/.claude /home/node/.codex && chown node:node /home/node/.claude /home/node/.codex
USER node
