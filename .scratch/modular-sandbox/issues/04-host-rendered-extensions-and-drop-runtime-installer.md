Status: ready-for-agent
Blocked by: 02, 03

# 04: Host-rendered extensions and remove `installer/` from `dev` runtime

## Goal

Move Project-layer extension fetching and rendering (skills, Claude plugins/marketplaces, hooks, Agent configs) to the host side (mounted read-only into `dev`), removing `installer/` and the Node/`pnpm` runtime requirement from inside `dev` completely.

## Requirements

1. **Host-side rendering:**
   - `installer/` remains the host-side validation, fetching (`fetchBySha`), and config-rendering library imported by `skills/dev-container/`.
   - Host CLI renders `.devcontainer/generated/` (skills, marketplaces, hooks, `managed-settings.json`, `managed-mcp.json`, `codex/config.toml`, `egress-proxy.json`, `mcp-gateway.json`) and mounts them read-only into `dev`, `egress-proxy`, and `mcp-gateway`.
2. **Remove `installer/` from container images:**
   - Delete `installer/` copy and `pnpm install --prod` from `base/install.sh`.
   - `dev` no longer needs Node, `pnpm`, or root startup to apply Project-layer extensions.

## Verification

- `installer/` unit tests pass on host; container test verifies read-only mounted skills, plugins, hooks, and MCP configs work inside `dev` with zero `/opt/dev-setup/installer` present.
