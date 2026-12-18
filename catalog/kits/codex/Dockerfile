# FROM scratch OCI Kit Image for the `codex` Agent Kit (ADR-0009).
# ABI contract: standalone musl-static Rust binary, requiring zero Node.js
# runtime in the target Toolchain.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS build

ARG VERSION=0.164.0
ARG TARGETARCH

# Install scripts stay disabled globally; extract the native Rust binary for TARGETARCH.
RUN npm install -g --ignore-scripts "@openai/codex@${VERSION}" \
 && arch="${TARGETARCH:-$(uname -m)}" \
 && case "$arch" in \
      amd64|x86_64) pkg="@openai/codex-linux-x64"; triple="x86_64-unknown-linux-musl" ;; \
      arm64|aarch64) pkg="@openai/codex-linux-arm64"; triple="aarch64-unknown-linux-musl" ;; \
      *) echo "catalog/kits/codex: unsupported architecture '$arch'" >&2; exit 1 ;; \
    esac \
 && bin="$(npm root -g)/@openai/codex/node_modules/${pkg}/vendor/${triple}/bin/codex" \
 && [ -x "$bin" ] || { echo "catalog/kits/codex: native binary not found at $bin" >&2; exit 1; } \
 && mkdir -p /rootfs/usr/local/bin /rootfs/etc/dev-setup/kits/codex \
 && cp -L "$bin" /rootfs/usr/local/bin/codex \
 && /rootfs/usr/local/bin/codex --version

COPY bin/codex-yolo /rootfs/usr/local/bin/codex-yolo
COPY config.toml /rootfs/etc/dev-setup/kits/codex/config.toml

RUN chmod 0755 /rootfs/usr/local/bin/codex /rootfs/usr/local/bin/codex-yolo \
 && chmod 0644 /rootfs/etc/dev-setup/kits/codex/config.toml \
 && chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

FROM scratch
COPY --from=build /rootfs/ /
