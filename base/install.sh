#!/bin/sh
# Variant-agnostic Base setup for hardened dev containers (POSIX sh, zero extra deps).
#
# Subcommands:
#   packages
#       Install Base OS packages (git, ca-certificates, curl).
#   setup --user USER --variant NAME --base-dir DIR \
#         --base-manifest FILE --variant-manifest FILE
#       Install Base material, Base+Variant manifests, extension mount points,
#       dev-user login mount points, permissions, and strip all setuid/setgid bits.
set -eu

usage() {
  echo "usage: $0 packages | setup --user USER --variant NAME --base-dir DIR --base-manifest FILE --variant-manifest FILE" >&2
  exit 2
}

install_packages() {
  apt-get update
  apt-get install -y --no-install-recommends git ca-certificates curl
  rm -rf /var/lib/apt/lists/*
}

install_setup() {
  dev_user= variant= base_dir= base_manifest= variant_manifest=
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --user) dev_user=$2; shift 2 ;;
      --variant) variant=$2; shift 2 ;;
      --base-dir) base_dir=$2; shift 2 ;;
      --base-manifest) base_manifest=$2; shift 2 ;;
      --variant-manifest) variant_manifest=$2; shift 2 ;;
      *) usage ;;
    esac
  done
  [ -n "$dev_user" ] && [ -n "$variant" ] && [ -n "$base_dir" ] \
    && [ -n "$base_manifest" ] && [ -n "$variant_manifest" ] || usage

  dev_home=$(awk -F: -v u="$dev_user" '$1 == u { print $6 }' /etc/passwd)
  [ -n "$dev_home" ] || { echo "base/install.sh: user '$dev_user' not found in /etc/passwd" >&2; exit 1; }

  # Base material: root-owned policy files, scripts, wrappers, and read-only extension mount targets.
  mkdir -p /usr/local/bin /opt/dev-setup/manifests /opt/dev-setup/marketplaces /opt/dev-setup/hooks \
    /etc/claude-code/.claude/skills /etc/codex/skills /etc/dev-setup /etc/profile.d /usr/local/share/dev-setup
  cp "$base_dir"/bin/* /usr/local/bin/
  cp "$base_dir/claude/managed-settings.json" /opt/dev-setup/claude-policy.json
  cp "$base_dir/claude/managed-settings.json" /etc/claude-code/managed-settings.json
  cp "$base_dir/codex/config.toml" /etc/codex/config.toml
  cp "$base_dir/mcp/check-secrets.sh" /usr/local/share/dev-setup/check-secrets.sh
  cp "$base_dir/post-start.sh" /usr/local/share/dev-setup/post-start.sh

  # Host-credential isolation: VS Code bridge scrubber (profile.d + bash.bashrc hook)
  # and read-only git config routing GitHub HTTPS through egress-proxy (ADR-0006).
  cp "$base_dir/vscode/dev-setup-scrub.sh" /etc/profile.d/dev-setup-scrub.sh
  cp "$base_dir/git/gitconfig" /etc/dev-setup/gitconfig
  if [ -f /etc/bash.bashrc ] && ! grep -q '/etc/profile.d/dev-setup-scrub.sh' /etc/bash.bashrc; then
    sed -i '1i . /etc/profile.d/dev-setup-scrub.sh' /etc/bash.bashrc
  fi

  # Base and Variant Extension Manifests (read by host-side `image-layers.mjs`; extensions
  # themselves are fetched and rendered on the host and mounted read-only into `dev`).
  cp "$base_manifest" /opt/dev-setup/manifests/base.json
  cp "$variant_manifest" "/opt/dev-setup/manifests/${variant}.json"

  # Login-volume mount points exist and belong to the dev user so new named volumes inherit ownership.
  mkdir -p "$dev_home/.claude" "$dev_home/.codex"
  chown "${dev_user}:${dev_user}" "$dev_home/.claude" "$dev_home/.codex"

  # Normalize permissions in a single pass and strip all setuid/setgid bits.
  chmod 755 /usr/local/bin/claude-yolo /usr/local/bin/codex-yolo \
    /usr/local/share/dev-setup/check-secrets.sh /usr/local/share/dev-setup/post-start.sh
  chmod 644 /etc/profile.d/dev-setup-scrub.sh /etc/dev-setup/gitconfig
  chmod -R u=rwX,go=rX /etc/claude-code /etc/codex /etc/dev-setup \
    /usr/local/share/dev-setup /opt/dev-setup
  find / -xdev -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +
  ! find / -xdev -type f \( -perm -4000 -o -perm -2000 \) | grep -q .
}

case "${1:-}" in
  packages) shift; install_packages "$@" ;;
  setup) shift; install_setup "$@" ;;
  *) usage ;;
esac
