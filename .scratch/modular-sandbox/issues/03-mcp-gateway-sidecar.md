Status: ready-for-agent
Blocked by: 01, 02

# 03: Isolated `mcp-gateway` sidecar for stdio MCP servers

## Goal

Move stdio MCP server execution (`kind: "mcp"`) out of the dev container into an optional `mcp-gateway` sidecar on `sandbox-net` (ADR-0007).

## Requirements

1. **`mcp-gateway/` image & runtime:**
   - Runs on `sandbox-net` only (`cap_drop: [ALL]`, `no-new-privileges:true`), routing outbound traffic via `HTTPS_PROXY=http://egress-proxy:3128`.
   - Reads `/etc/mcp-gateway/config.json` (mounted read-only), installs pinned npm stdio MCP servers under ADR-0001 `pnpm` policy, and exposes each server over internal HTTP/SSE (`http://mcp-gateway:8090/mcp/<name>`).
   - Holds zero real API secrets (uses `egress-proxy:8080/<route>` for credentialed upstream calls) and has no mount of `~/.claude`, `~/.codex`, or `/workspace`.
2. **Agent MCP config translation:**
   - Update `installer/src/mcp.mjs` so `kind: "mcp"` entries render as `mcp-gateway.json` entries for the sidecar and internal HTTP MCP URLs (`http://mcp-gateway:8090/mcp/<name>`) in Claude's `managed-mcp.json` and Codex's `config.toml`.
3. **Optional inclusion:**
   - Projects with zero stdio MCP servers omit `mcp-gateway` from `docker-compose.yml`.

## Verification

- Unit tests for `mcp-gateway.json` generation and Agent HTTP MCP rendering.
- Container test proving an Agent in `dev` invokes a stdio MCP tool hosted in `mcp-gateway` while `mcp-gateway` cannot see `~/.claude`, `/workspace`, or real host secrets.
