# syntax=docker/dockerfile:1.7
# Starter Compose Dev Container image (ADR-0009): layers default Agent Kit Images and renders Agent Add-ons at build time.

FROM ${templateOption:addonBuilderImage} AS addon-builder
COPY --from=${templateOption:claudeKitImage} /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY --from=${templateOption:codexKitImage} /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY addons.resolved.json /in/addons.resolved.json
RUN --mount=type=cache,target=/root/.cache/dev-setup-git \
    node /opt/addon-builder/cli.mjs \
      --input /in/addons.resolved.json \
      --kits-etc /etc/dev-setup/kits \
      --out /out \
      --git-cache /root/.cache/dev-setup-git

FROM ${templateOption:image}
USER root
COPY --from=${templateOption:claudeKitImage} / /
COPY --from=${templateOption:codexKitImage} / /
COPY --from=addon-builder /out/ /
RUN mkdir -p /home/node/.claude /home/node/.codex && chown node:node /home/node/.claude /home/node/.codex
USER node
