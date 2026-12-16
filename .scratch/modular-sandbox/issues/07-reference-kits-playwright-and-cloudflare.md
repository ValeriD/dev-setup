Status: ready-for-agent
Blocked by: 06

# 07: Reference Kits — `kits/playwright` and `kits/cloudflare`

## Goal

Prove the composable Kit model end-to-end with two real-world Kits exercising both delivery modes: sidecar-only (`playwright`) and CLI + proxy secret injection (`cloudflare`).

## Requirements

1. **`kits/playwright/`:**
   - Sidecar running digest-pinned `mcr.microsoft.com/playwright` browser server on `sandbox-net` (`cap_drop: [ALL]`, `init: true`, zero internet route).
   - Sets `PW_TEST_CONNECT_WS_ENDPOINT=ws://playwright:3000/` in `dev` (zero Chromium binaries in `dev`).
   - Wires Playwright MCP server into `mcp-gateway` and auto-detects `@playwright/test` version from `package.json`.
2. **`kits/cloudflare/`:**
   - Installs pinned `wrangler` CLI into `dev`.
   - Adds `api.cloudflare.com` to `egress-proxy` allowlist and injects `CLOUDFLARE_API_TOKEN` exclusively on `https://api.cloudflare.com/*` (`dev` sees `CLOUDFLARE_API_TOKEN=proxy-managed` + `CLOUDFLARE_API_BASE_URL=http://egress-proxy:8080/cloudflare`).
   - Wires Cloudflare MCP server into `mcp-gateway`.

## Verification

- Acceptance test running `pnpm exec playwright test` from `dev` CLI against the `playwright` sidecar (verifying zero Chromium inside `dev`).
- Acceptance test verifying `CLOUDFLARE_API_TOKEN` is `proxy-managed` inside `dev` while requests to `http://egress-proxy:8080/cloudflare` carry the real token.
