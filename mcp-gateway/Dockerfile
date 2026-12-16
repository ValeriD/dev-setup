# Digest-pinned image for the isolated mcp-gateway sidecar (ADR-0007).
# Runs as non-root `node` on internal sandbox-net with cap_drop: [ALL] and no-new-privileges.

FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

ARG PNPM_VERSION=11.0.0

LABEL io.github.valerid.dev-setup.pnpm.version=${PNPM_VERSION}

# Install pinned pnpm with scripts disabled (ADR-0001) and strip any setuid/setgid bits.
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION} \
 && find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod ug-s {} + 2>/dev/null || true \
 && mkdir -p /opt/mcp-gateway /etc/mcp-gateway /var/lib/mcp-gateway/servers \
 && chown -R node:node /var/lib/mcp-gateway

COPY --chmod=0444 config.mjs install.mjs bridge.mjs server.mjs /opt/mcp-gateway/

# Enforce ADR-0001 pnpm supply-chain policy for all runtime installs.
ENV pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true

USER node
WORKDIR /var/lib/mcp-gateway
EXPOSE 8090

HEALTHCHECK --interval=2s --timeout=2s --start-period=5s --retries=10 \
  CMD ["node", "/opt/mcp-gateway/server.mjs", "--healthcheck"]

ENTRYPOINT ["node", "/opt/mcp-gateway/server.mjs"]
