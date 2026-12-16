#!/bin/sh
# Agent Kit installer for OpenAI Codex (POSIX sh).
# Installs the pinned @openai/codex binary, codex-yolo wrapper,
# system config template, extension mount targets, and dev-user login mount point.
set -eu

usage() {
  echo "usage: $0 --user USER --kit-dir DIR [--version VERSION]" >&2
  exit 2
}

dev_user= kit_dir= version=
while [ "$#" -gt 0 ]; do
  case "$1" in
    --user) dev_user=$2; shift 2 ;;
    --kit-dir) kit_dir=$2; shift 2 ;;
    --version) version=$2; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$dev_user" ] && [ -n "$kit_dir" ] || usage

if [ -z "$version" ]; then
  version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$kit_dir/kit.json" | head -n 1)
fi
[ -n "$version" ] || { echo "kits/codex/install.sh: missing pinned version" >&2; exit 1; }

dev_home=$(awk -F: -v u="$dev_user" '$1 == u { print $6 }' /etc/passwd)
[ -n "$dev_home" ] || { echo "kits/codex/install.sh: user '$dev_user' not found in /etc/passwd" >&2; exit 1; }

# Install scripts stay disabled globally. Codex needs none.
npm install -g --ignore-scripts "@openai/codex@${version}"
codex --version

mkdir -p /usr/local/bin /etc/codex/skills
cp "$kit_dir/bin/codex-yolo" /usr/local/bin/codex-yolo
cp "$kit_dir/config.toml" /etc/codex/config.toml

mkdir -p "$dev_home/.codex"
chown "${dev_user}:${dev_user}" "$dev_home/.codex"

chmod 755 /usr/local/bin/codex-yolo
chmod -R u=rwX,go=rX /etc/codex
