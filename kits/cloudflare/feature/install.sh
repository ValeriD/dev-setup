#!/bin/sh
# Dev Container Feature install script for kits/cloudflare.
# Installs a pinned exact version of Cloudflare's wrangler CLI under the ADR-0001 pnpm policy.
set -eu

WRANGLER_VERSION="${WRANGLERVERSION:-4.14.0}"

case "$WRANGLER_VERSION" in
  *[!0-9.]*|""|.*|*.)
    echo "kits/cloudflare/feature: WRANGLER_VERSION must be an exact pinned semver (got '$WRANGLER_VERSION')" >&2
    exit 1
    ;;
esac

if ! printf '%s\n' "$WRANGLER_VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
  echo "kits/cloudflare/feature: WRANGLER_VERSION must be an exact X.Y.Z semver (got '$WRANGLER_VERSION')" >&2
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "kits/cloudflare/feature: pnpm is required to install wrangler@${WRANGLER_VERSION}" >&2
  exit 1
fi

INSTALL_DIR="/opt/dev-setup/cloudflare"
mkdir -p "$INSTALL_DIR"
cat > "$INSTALL_DIR/package.json" <<EOF
{"name":"dev-setup-kit-cloudflare","version":"0.0.0","private":true}
EOF

# Enforce ADR-0001 pnpm supply-chain policy explicitly.
export pnpm_config_minimum_release_age=10080
export pnpm_config_minimum_release_age_strict=true
export pnpm_config_trust_policy=no-downgrade
export pnpm_config_strict_dep_builds=true
export pnpm_config_block_exotic_subdeps=true

pnpm --dir "$INSTALL_DIR" add --save-exact --ignore-workspace "wrangler@${WRANGLER_VERSION}"

ln -sf "$INSTALL_DIR/node_modules/.bin/wrangler" /usr/local/bin/wrangler
chmod -R u+rwX,go-w,a+rX "$INSTALL_DIR"
