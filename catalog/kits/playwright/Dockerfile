# FROM scratch OCI Kit Image for the `playwright` Kit: the `playwright-cli`
# executable and its config (ADR-0009). The browser itself runs in the Kit's
# sidecar. Requires the `node` Toolchain.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

# @playwright/cli version; package.json and pnpm-lock.yaml pin the same one.
ARG VERSION=0.1.18
ARG PNPM_VERSION=11.0.0

# Install pinned pnpm with scripts disabled (ADR-0001).
RUN npm install -g --ignore-scripts "pnpm@${PNPM_VERSION}"

WORKDIR /rootfs/opt/dev-setup/kits/playwright
COPY package.json pnpm-lock.yaml ./
COPY cli.config.json /rootfs/etc/dev-setup/kits/playwright/cli.config.json
RUN pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true \
    pnpm install --frozen-lockfile --prod --config.node-linker=hoisted \
 && test "$(node -p 'require("./node_modules/@playwright/cli/package.json").version')" = "${VERSION}" \
 && mkdir -p /rootfs/usr/local/bin \
 && printf '#!/bin/sh\nexec node /opt/dev-setup/kits/playwright/node_modules/@playwright/cli/playwright-cli.js "$@"\n' \
    > /rootfs/usr/local/bin/playwright-cli \
 && chmod 0755 /rootfs/usr/local/bin/playwright-cli \
 && chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
