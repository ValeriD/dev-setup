# Build context is the repository root (see devcontainer.json "build.context").

# Pinned base image (Node 24, Debian 12). Renovate updates the digest.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

# Exact tool versions: the single place to change them. tests/ reads these.
ARG PNPM_VERSION=11.0.0
ARG CLAUDE_CODE_VERSION=2.1.310
ARG CODEX_VERSION=0.164.0

# Read by the dev-container skill's verify-image to show what an update changes
# (the revision label is set at the end of this file).
LABEL io.github.valerid.dev-setup.claude-code.version=${CLAUDE_CODE_VERSION} \
      io.github.valerid.dev-setup.codex.version=${CODEX_VERSION} \
      io.github.valerid.dev-setup.pnpm.version=${PNPM_VERSION}

# Base OS packages (git, ca-certificates, curl).
RUN --mount=type=bind,source=base/install.sh,target=/tmp/dev-setup-base-install.sh \
    sh /tmp/dev-setup-base-install.sh packages

# Install scripts stay disabled globally. Codex needs none. Claude Code's
# postinstall only copies the platform binary into place, so run it as one
# explicit, reviewed step.
RUN npm install -g --ignore-scripts \
      pnpm@${PNPM_VERSION} \
      @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
      @openai/codex@${CODEX_VERSION} \
 && node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" \
 && claude --version && codex --version

# Base material, Extension Installer (Base + Variant layers), login mount points,
# permissions, and setuid/setgid stripping — all owned by base/install.sh.
RUN --mount=type=bind,source=base,target=/tmp/dev-setup-ctx/base \
    --mount=type=bind,source=installer,target=/tmp/dev-setup-ctx/installer \
    --mount=type=bind,source=extensions/base.json,target=/tmp/dev-setup-ctx/base.json \
    --mount=type=bind,source=variants/node/extensions.json,target=/tmp/dev-setup-ctx/variant.json \
    sh /tmp/dev-setup-ctx/base/install.sh setup \
      --user node \
      --variant node \
      --base-dir /tmp/dev-setup-ctx/base \
      --installer-dir /tmp/dev-setup-ctx/installer \
      --base-manifest /tmp/dev-setup-ctx/base.json \
      --variant-manifest /tmp/dev-setup-ctx/variant.json

USER node
WORKDIR /workspace
ENV GIT_CONFIG_GLOBAL=/etc/dev-setup/gitconfig

# The commit this image was built from (devcontainer.json passes it from the
# host env DEV_SETUP_REVISION; CI and tests/lib.mjs set it). Last, so a new
# commit does not invalidate the cached layers above.
ARG REVISION=
LABEL org.opencontainers.image.revision=${REVISION}
