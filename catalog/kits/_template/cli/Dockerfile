# Starter FROM scratch OCI Kit Image for a `cli` Kit (ADR-0009).
# Pin the builder base image by digest (Renovate updates digests automatically).
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

ARG VERSION=1.0.0
ARG TARGETARCH

# Stage additive-only files strictly under:
#   /rootfs/usr/local/bin/
#   /rootfs/opt/dev-setup/kits/my-cli/
#   /rootfs/etc/dev-setup/kits/my-cli/
# For JS/pnpm CLIs, commit package.json and pnpm-lock.yaml and `pnpm install --frozen-lockfile
# --config.node-linker=hoisted` them in /rootfs/opt/dev-setup/kits/my-cli/ (see catalog/kits/cloudflare/),
# and add a small POSIX wrapper script at /rootfs/usr/local/bin/my-cli:
#   #!/bin/sh
#   exec node /opt/dev-setup/kits/my-cli/node_modules/.bin/my-cli "$@"
RUN mkdir -p /rootfs/usr/local/bin \
             /rootfs/opt/dev-setup/kits/my-cli \
 && chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
