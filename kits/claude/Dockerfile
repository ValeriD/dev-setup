# FROM scratch OCI Kit Image for the `claude` Agent Kit (ADR-0009).
# ABI contract: standalone glibc-compatible ELF binary (Debian Bookworm+),
# requiring zero Node.js runtime in the target Toolchain.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

ARG VERSION=2.1.310

# Install scripts stay disabled globally; Claude Code's install.cjs only copies
# the platform-matched standalone binary into place, so run it explicitly.
RUN npm install -g --ignore-scripts "@anthropic-ai/claude-code@${VERSION}" \
 && node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" \
 && claude --version \
 && mkdir -p /rootfs/usr/local/bin /rootfs/etc/dev-setup/kits/claude \
 && cp -L "$(command -v claude)" /rootfs/usr/local/bin/claude

COPY bin/claude-yolo /rootfs/usr/local/bin/claude-yolo
COPY managed-settings.json /rootfs/etc/dev-setup/kits/claude/managed-settings.json

RUN chmod 0755 /rootfs/usr/local/bin/claude /rootfs/usr/local/bin/claude-yolo \
 && chmod 0644 /rootfs/etc/dev-setup/kits/claude/managed-settings.json \
 && chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
