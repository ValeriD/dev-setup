#!/bin/sh
# Variant-agnostic Base setup for hardened dev containers (POSIX sh, zero extra deps).
#
# Subcommands:
#   packages
#       Install Base OS packages (git, ca-certificates, curl, dnsmasq-base, nftables).
#   setup --user USER --variant NAME --base-dir DIR --installer-dir DIR \
#         --base-manifest FILE --variant-manifest FILE
#       Install Base material, Extension Installer, Base+Variant manifests,
#       dev-user login mount points, permissions, and strip all setuid/setgid bits.
set -eu

usage() {
  echo "usage: $0 packages | setup --user USER --variant NAME --base-dir DIR --installer-dir DIR --base-manifest FILE --variant-manifest FILE" >&2
  exit 2
}

install_packages() {
  apt-get update
  apt-get install -y --no-install-recommends git ca-certificates curl dnsmasq-base nftables
  rm -rf /var/lib/apt/lists/*
}

install_setup() {
  dev_user= variant= base_dir= installer_dir= base_manifest= variant_manifest=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --user) dev_user=$2; shift 2 ;;
      --variant) variant=$2; shift 2 ;;
      --base-dir) base_dir=$2; shift 2 ;;
      --installer-dir) installer_dir=$2; shift 2 ;;
      --base-manifest) base_manifest=$2; shift 2 ;;
      --variant-manifest) variant_manifest=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  [ -n "$dev_user" ] && [ -n "$variant" ] && [ -n "$base_dir" ] && [ -n "$installer_dir" ] \
    && [ -n "$base_manifest" ] && [ -n "$variant_manifest" ] || usage

  dev_home=$(awk -F: -v u="$dev_user" '$1 == u { print $6 }' /etc/passwd)
  [ -n "$dev_home" ] || { echo "base/install.sh: user '$dev_user' not found in /etc/passwd" >&2; exit 1; }

  # Base material: root-owned policy files, scripts, and wrappers at fixed system paths.
  mkdir -p /usr/local/bin /opt/dev-setup/manifests /opt/dev-setup/mcp /opt/dev-setup/installer \
    /etc/codex /etc/dev-setup /etc/profile.d /usr/local/share/egress /usr/local/share/dev-setup
  cp "$base_dir"/bin/* /usr/local/bin/
  cp "$base_dir/claude/managed-settings.json" /opt/dev-setup/claude-policy.json
  cp "$base_dir/codex/config.toml" /etc/codex/config.toml
  cp "$base_dir"/egress/* /usr/local/share/egress/
  cp "$base_dir/mcp/check-secrets.sh" /usr/local/share/dev-setup/check-secrets.sh
  cp "$base_dir/post-start.sh" /usr/local/share/dev-setup/post-start.sh

  # Host-credential isolation: VS Code bridge scrubber (profile.d + bash.bashrc hook)
  # and read-only git config pointing at the PAT-only credential helper.
  cp "$base_dir/vscode/dev-setup-scrub.sh" /etc/profile.d/dev-setup-scrub.sh
  cp "$base_dir/git/gitconfig" /etc/dev-setup/gitconfig
  if [ -f /etc/bash.bashrc ] && ! grep -q '/etc/profile.d/dev-setup-scrub.sh' /etc/bash.bashrc; then
    sed -i '1i . /etc/profile.d/dev-setup-scrub.sh' /etc/bash.bashrc
  fi

  # Extension installer + Base and Variant Extension Manifests.
  cp -R "$installer_dir"/. /opt/dev-setup/installer/
  rm -rf /opt/dev-setup/installer/node_modules
  cp "$base_manifest" /opt/dev-setup/manifests/base.json
  cp "$variant_manifest" "/opt/dev-setup/manifests/${variant}.json"

  # Install the installer's own prod dependencies under the ADR 0001 supply-chain policy
  # (build steps do not see devcontainer.json containerEnv metadata).
  (
    cd /opt/dev-setup/installer
    pnpm_config_minimum_release_age=10080 \
    pnpm_config_minimum_release_age_strict=true \
    pnpm_config_trust_policy=no-downgrade \
    pnpm_config_strict_dep_builds=true \
    pnpm_config_block_exotic_subdeps=true \
    pnpm_config_frozen_lockfile=true \
    pnpm install --prod
  )

  # Build-mode install: validate and install Base + Variant layers, assemble the Base Egress Allowlist.
  node /opt/dev-setup/installer/src/cli.mjs install --mode build \
    --manifest /opt/dev-setup/manifests/base.json \
    --manifest "/opt/dev-setup/manifests/${variant}.json"
  rm -rf /root/.local/share/pnpm /root/.cache

  # Login-volume mount points exist and belong to the dev user so new named volumes inherit ownership.
  mkdir -p "$dev_home/.claude" "$dev_home/.codex"
  chown "${dev_user}:${dev_user}" "$dev_home/.claude" "$dev_home/.codex"

  # Normalize permissions in a single pass and strip all setuid/setgid bits.
  chmod 755 /usr/local/bin/claude-yolo /usr/local/bin/codex-yolo /usr/local/bin/git-credential-dev-setup \
    /usr/local/share/dev-setup/check-secrets.sh /usr/local/share/dev-setup/post-start.sh \
    /usr/local/share/egress/*.sh
  chmod 644 /etc/profile.d/dev-setup-scrub.sh /etc/dev-setup/gitconfig
  chmod -R u=rwX,go=rX /etc/claude-code /etc/codex /etc/dev-setup \
    /usr/local/share/egress /usr/local/share/dev-setup /opt/dev-setup
  find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +
  ! find / -xdev -type f \( -perm -4000 -o -perm -2000 \) | grep -q .
}

case "${1:-}" in
  packages) shift; install_packages "$@" ;;
  setup) shift; install_setup "$@" ;;
  *) usage ;;
esac
