Status: closed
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

- [x] Unit tests for `mcp-gateway.json` generation and Agent HTTP MCP rendering (`installer/test/mcp.test.mjs`, `mcp-gateway/test/gateway.test.mjs`).
- [x] Container test proving an Agent in `dev` invokes a stdio MCP tool hosted in `mcp-gateway` while `mcp-gateway` cannot see `~/.claude`, `/workspace`, or real host secrets (`tests/mcp-gateway-smoke.test.mjs`).

## Comments

### Resolution (2026-12-16)

- **Built & committed:**
  - `mcp-gateway/` (`config.mjs`, `install.mjs`, `bridge.mjs`, `server.mjs`, `Dockerfile`, `test/gateway.test.mjs`): digest-pinned `node:24-bookworm-slim` non-root `node` sidecar with ADR-0001 `pnpm` policy, strict fail-closed `/etc/mcp-gateway/config.json` validation, exact-version cache reuse, zero-dependency stdio-to-HTTP/SSE JSON-RPC 2.0 bridge on `:8090/mcp/<name>` + `/healthz`, and `--healthcheck`.
  - `installer/src/mcp.mjs` & `installer/src/index.mjs`: added `DEFAULT_MCP_GATEWAY_URL`, `gatewayMcpUrl`, `hasStdioMcp`, `renderMcpGatewayConfig`, and gateway-mode rendering in `renderClaudeMcp`, `renderCodexMcp`, and `writeMcpConfig` (emitting `http://mcp-gateway:8090/mcp/<name>` for Claude/Codex and omitting `mcp-gateway.json` when zero stdio MCPs exist).
  - `tests/mcp-gateway-smoke.test.mjs`: scoped Tier 2/3 Compose smoke test proving HTTP/SSE tool invocation over `--internal` `sandbox-net` and INV-1/3/5/6/7 isolation.
  - `scripts/check-pins.mjs`, `package.json`, and `ARCHITECTURE.md` updated.
  - Commits on `arch/modular-sandbox`: `3a34fc7` (implementation + architecture reconciliation) and `c6500f4` (code-review fixes).
- **Verification results:**
  - `npm run test:installer`: 54/54 pass.
  - `npm run test:mcp-gateway`: 4/4 pass.
  - `node scripts/check-pins.mjs` & `node --test tests/pins.test.mjs`: pass (3 files, 2/2 tests).
  - `node --test tests/mcp-gateway-smoke.test.mjs`: 2/2 pass.
- **Not checked here / deferred:**
  - Full `npm test` acceptance suite was intentionally skipped per `docs/agents/testing.md`.
  - Wiring `mcp-gateway` into dynamic Compose assembly and host-rendered Agent configs is owned by Tickets 04 and 06; CI image publishing is owned by Ticket 08.
- **Review findings disposition (3-axis review against `bc82db0`):**
  - *Design axis:* 0 material findings.
  - *Standards — `ARCHITECTURE.md` diagram showed `mcp-gateway` already wired into `templates/node/` and CI:* **Fixed** (`c6500f4`).
  - *Standards & Spec — speculative `args` field in `mcp-gateway/config.mjs`, `install.mjs`, `bridge.mjs`:* **Fixed** (`c6500f4`).
  - *Standards — `gateway.test.mjs` looped over imported `PNPM_POLICY` constant:* **Fixed** (`c6500f4`, now asserts all 5 ADR-0001 literals directly).
  - *Standards — `gateway.test.mjs` commented `oversized body -> 413` without testing it:* **Fixed** (`c6500f4`, added real 413 check).
  - *Standards — redundant `gatewayMcpUrl` string assertion in `tests/mcp-gateway-smoke.test.mjs`:* **Fixed** (`c6500f4`).
  - *Spec — `scripts/check-pins.mjs` added `egress-proxy/Dockerfile` outside Ticket 03 scope:* **Fixed** (`c6500f4`).
  - *Standards — duplicated `resolveBinPath` in `mcp-gateway/config.mjs` vs `installer/src/mcp.mjs`:* **Declined** (keeps `mcp-gateway/` build context self-contained with zero dependency on `installer/`).
  - *Standards — inline JSON-RPC fixture in unit vs smoke test:* **Declined** (distinct tool behaviors; avoids cross-tier test coupling).
  - *Spec — conditional Compose service generation (Req 3):* **Declined** (`templates/node/` omits `mcp-gateway` with zero stdio MCPs; dynamic Compose assembly is owned by Ticket 06).
  - *Spec — `writeMcpConfig` opt-in `gateway = false` default / `install.mjs` untouched (Req 2):* **Declined** (preserves existing build/start unit tests ahead of Ticket 04 host-side rendering).
  - *Spec — smoke test uses lightweight `dev-client` without `egress-proxy`:* **Declined** (follows `docs/agents/testing.md` Tier 2 scoped component smoke; `egress-proxy` routing is verified in `tests/compose-smoke.test.mjs`).
