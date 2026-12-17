# Starter FROM scratch OCI Kit Image for an `agent` Kit (ADR-0009).
# Pin the builder base image by digest (Renovate updates digests automatically).
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

ARG VERSION=1.0.0
ARG TARGETARCH

# Stage additive-only files strictly under:
#   /rootfs/usr/local/bin/
#   /rootfs/opt/dev-setup/kits/my-agent/
#   /rootfs/etc/dev-setup/kits/my-agent/
RUN mkdir -p /rootfs/usr/local/bin \
             /rootfs/opt/dev-setup/kits/my-agent \
             /rootfs/etc/dev-setup/kits/my-agent

# Copy or install the pinned standalone binary (prefer native binaries with zero Node runtime dependency),
# wrapper script, and default policy template here, then normalize permissions and strip setuid/setgid:
RUN chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
