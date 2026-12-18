# Build context is the repository root (see devcontainer.json "build.context").

# Pinned base image (Node 24, Debian 12). Renovate updates the digest.
FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

# Exact tool versions: the single place to change them.
ARG PNPM_VERSION=11.0.0

# Read by the dev-container skill's verify-image to show what an update changes
# (the revision label is set at the end of this file).
LABEL io.github.valerid.dev-setup.pnpm.version=${PNPM_VERSION}

# Base OS packages (git, ca-certificates, curl).
RUN --mount=type=bind,source=core/base/install.sh,target=/tmp/dev-setup-base-install.sh \
    sh /tmp/dev-setup-base-install.sh packages

# Install scripts stay disabled globally.
RUN npm install -g --ignore-scripts pnpm@${PNPM_VERSION}

# Base material, Base+Toolchain manifests, Add-on/login mount points,
# permissions, and setuid/setgid stripping — all owned by base/install.sh.
RUN --mount=type=bind,source=core/base,target=/tmp/dev-setup-ctx/base \
    --mount=type=bind,source=core/base/addons.json,target=/tmp/dev-setup-ctx/base.json \
    --mount=type=bind,source=catalog/toolchains/node/addons.json,target=/tmp/dev-setup-ctx/toolchain.json \
    sh /tmp/dev-setup-ctx/base/install.sh setup \
      --user node \
      --toolchain node \
      --base-dir /tmp/dev-setup-ctx/base \
      --base-manifest /tmp/dev-setup-ctx/base.json \
      --toolchain-manifest /tmp/dev-setup-ctx/toolchain.json

USER node
WORKDIR /workspace
ENV GIT_CONFIG_GLOBAL=/etc/dev-setup/gitconfig \
    pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true \
    pnpm_config_frozen_lockfile=true \
    NPM_CONFIG_IGNORE_SCRIPTS=true \
    NPM_CONFIG_MIN_RELEASE_AGE=7 \
    NPM_CONFIG_SAVE_EXACT=true \
    NPM_CONFIG_UPDATE_NOTIFIER=false

# The commit this image was built from (devcontainer.json passes it from the
# host env DEV_SETUP_REVISION; CI and tests/lib.mjs set it). Last, so a new
# commit does not invalidate the cached layers above.
ARG REVISION=
LABEL org.opencontainers.image.source="https://github.com/ValeriD/dev-setup" \
      org.opencontainers.image.revision=${REVISION}
