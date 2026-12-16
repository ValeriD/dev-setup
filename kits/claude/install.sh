#!/bin/sh
# Agent Kit installer for Claude Code (POSIX sh).
# Installs the pinned @anthropic-ai/claude-code binary, claude-yolo wrapper,
# managed policy template, extension mount targets, and dev-user login mount point.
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
[ -n "$version" ] || { echo "kits/claude/install.sh: missing pinned version" >&2; exit 1; }

dev_home=$(awk -F: -v u="$dev_user" '$1 == u { print $6 }' /etc/passwd)
[ -n "$dev_home" ] || { echo "kits/claude/install.sh: user '$dev_user' not found in /etc/passwd" >&2; exit 1; }

# Install scripts stay disabled globally; Claude Code's postinstall only copies
# the platform binary into place, so run it as one explicit, reviewed step.
npm install -g --ignore-scripts "@anthropic-ai/claude-code@${version}"
node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs"
claude --version

mkdir -p /usr/local/bin /opt/dev-setup /etc/claude-code/.claude/skills
cp "$kit_dir/bin/claude-yolo" /usr/local/bin/claude-yolo
cp "$kit_dir/managed-settings.json" /opt/dev-setup/claude-policy.json
cp "$kit_dir/managed-settings.json" /etc/claude-code/managed-settings.json

mkdir -p "$dev_home/.claude"
chown "${dev_user}:${dev_user}" "$dev_home/.claude"

chmod 755 /usr/local/bin/claude-yolo
chmod 644 /opt/dev-setup/claude-policy.json
chmod -R u=rwX,go=rX /etc/claude-code
