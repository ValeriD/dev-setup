# Build context is the repository root:
#   docker build -f core/addon-builder/Dockerfile .
# Digest-pinned throwaway build-time Agent Add-on renderer (ADR-0009).

FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS deps

ARG PNPM_VERSION=11.0.0

ENV pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true

WORKDIR /deps
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}
COPY skills/dev-container/scripts/package.json \
     skills/dev-container/scripts/pnpm-lock.yaml \
     skills/dev-container/scripts/pnpm-workspace.yaml \
     ./
RUN pnpm install --frozen-lockfile --ignore-scripts --config.node-linker=hoisted --prod

FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && (find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod ug-s {} + 2>/dev/null || true)

COPY --from=deps /deps/node_modules /opt/skills/dev-container/scripts/node_modules
COPY --chmod=0444 skills/dev-container/scripts/addons/ /opt/skills/dev-container/scripts/addons/
# Place cli.mjs at /opt/core/addon-builder/cli.mjs so its relative ../../skills/... ESM import
# resolves identically on the host and in-container, while keeping /opt/addon-builder/cli.mjs stable.
COPY --chmod=0555 core/addon-builder/cli.mjs /opt/core/addon-builder/cli.mjs
RUN mkdir -p /opt/addon-builder && ln -s /opt/core/addon-builder/cli.mjs /opt/addon-builder/cli.mjs

ENTRYPOINT ["node", "/opt/addon-builder/cli.mjs"]

ARG REVISION=
LABEL org.opencontainers.image.revision=${REVISION}
