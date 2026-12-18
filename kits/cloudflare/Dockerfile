# FROM scratch OCI Kit Image for the `cloudflare` CLI Kit (ADR-0009).
# Requires the `node` Toolchain (declared via requiresToolchain: ["node"] in kit.json).
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

ARG VERSION=4.171.0
ARG PNPM_VERSION=11.0.0

# Install pinned pnpm with scripts disabled (ADR-0001).
RUN npm install -g --ignore-scripts "pnpm@${PNPM_VERSION}"

# Install pinned wrangler into a self-contained hoisted node_modules tree under
# /opt/dev-setup/kits/cloudflare/ enforcing ADR-0001 pnpm supply-chain policy,
# and expose a minimal POSIX wrapper at /usr/local/bin/wrangler.
RUN mkdir -p /rootfs/usr/local/bin /rootfs/opt/dev-setup/kits/cloudflare \
 && printf '{"name":"dev-setup-kit-cloudflare","version":"0.0.0","private":true}\n' \
    > /rootfs/opt/dev-setup/kits/cloudflare/package.json \
 && printf 'allowBuilds:\n  esbuild: false\n  workerd: false\n' \
    > /rootfs/opt/dev-setup/kits/cloudflare/pnpm-workspace.yaml \
 && pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true \
    pnpm --dir /rootfs/opt/dev-setup/kits/cloudflare add \
      --save-exact --config.node-linker=hoisted \
      "wrangler@${VERSION}" \
 && printf '#!/bin/sh\nexec node /opt/dev-setup/kits/cloudflare/node_modules/.bin/wrangler "$@"\n' \
    > /rootfs/usr/local/bin/wrangler \
 && chmod 0755 /rootfs/usr/local/bin/wrangler \
 && find /rootfs/opt/dev-setup/kits/cloudflare/node_modules -type f \( -path '*/@esbuild/*/bin/esbuild' -o -path '*/@cloudflare/workerd-*/bin/workerd' \) -exec chmod 0755 {} + \
 && chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
