# syntax=docker/dockerfile:1.7
# Starter Compose dev image (ADR-0009): layers default Agent Kits and renders extensions at build time.

FROM ${templateOption:extensionBuilderImage} AS ext-builder
COPY --from=${templateOption:claudeKitImage} /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY --from=${templateOption:codexKitImage} /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY extensions.resolved.json /in/extensions.resolved.json
RUN --mount=type=cache,target=/root/.cache/dev-setup-git \
    node /opt/extension-builder/cli.mjs \
      --input /in/extensions.resolved.json \
      --kits-etc /etc/dev-setup/kits \
      --out /out \
      --git-cache /root/.cache/dev-setup-git

FROM ${templateOption:image}
USER root
COPY --from=${templateOption:claudeKitImage} / /
COPY --from=${templateOption:codexKitImage} / /
COPY --from=ext-builder /out/ /
RUN mkdir -p /home/node/.claude /home/node/.codex && chown node:node /home/node/.claude /home/node/.codex
USER node
