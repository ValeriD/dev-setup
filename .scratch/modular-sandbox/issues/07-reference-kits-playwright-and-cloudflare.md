Status: closed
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

- [x] Tier 1 contract & assembly tests validating `kits/playwright/kit.json`, `kits/cloudflare/kit.json`, local `wrangler` Dev Container Feature, `@playwright/test` auto-detection, proxy-only `CLOUDFLARE_API_TOKEN`, `mcp-gateway.json` + env wiring, and clean Kit removal (`tests/reference-kits.test.mjs`).
- [x] Scoped Tier 2 Compose smoke test verifying `CLOUDFLARE_API_TOKEN=proxy-managed` inside `dev` while requests to `http://egress-proxy:8080/cloudflare/*` carry the real Bearer token to an HTTPS upstream, plus zero Chromium in `dev` and `sandbox-net` WebSocket connectivity to the hardened `playwright` sidecar (`tests/reference-kits-smoke.test.mjs`).

## Resolution

- **Built (commits `955b83a`, `35a4018`):**
  - Added `kits/playwright/kit.json` declaring the `playwright` browser sidecar on internal `sandbox-net` (`cap_drop: [ALL]`, `no-new-privileges:true`, `init: true`, `shm_size: 1gb`), `params.version` auto-detected from `package.json:@playwright/test`, `PW_TEST_CONNECT_WS_ENDPOINT=ws://playwright:3000/` in `dev` and `mcp-gateway`, and pinned `@playwright/mcp@0.0.28`.
  - Added `kits/cloudflare/kit.json` and local Dev Container Feature `kits/cloudflare/feature/{devcontainer-feature.json,install.sh}` installing pinned `wrangler@4.14.0` under the ADR-0001 `pnpm` policy, allowing `api.cloudflare.com`, injecting `CLOUDFLARE_API_TOKEN` exclusively in `egress-proxy` (`dev` and `mcp-gateway` receive `CLOUDFLARE_API_TOKEN=proxy-managed` and `CLOUDFLARE_API_BASE_URL=http://egress-proxy:8080/cloudflare`), and wiring pinned `@cloudflare/mcp-server-cloudflare@0.2.0` into `mcp-gateway`.
  - Updated `skills/dev-container/scripts/assembler.mjs` to stage local `devFeature` directories into `.devcontainer/features/<kit>/` (reusing `normalizeWorldReadable` and cleaning up stale features on Kit removal) and forward declared non-secret `kitDevEnv` keys to `services.mcp-gateway.environment`.
  - Added Tier 1 tests (`tests/reference-kits.test.mjs`, 26/26 passing alongside `assembler.test.mjs`, `agent-kits.test.mjs`, `pins.test.mjs`, `renovate.test.mjs`) and Tier 2 scoped Compose smoke tests (`tests/reference-kits-smoke.test.mjs`, 2/2 passing against pre-built `dev-setup-node:smoke` + `dev-setup-egress-proxy:smoke`).
  - Reconciled `ARCHITECTURE.md`.
- **Skipped / not checked:**
  - Full `pnpm exec playwright test` against the ~2 GB `mcr.microsoft.com/playwright` image and full `devcontainer build` executing `kits/cloudflare/feature/install.sh` (deferred to Tier 4 CI matrix per `docs/agents/testing.md`; `tests/reference-kits-smoke.test.mjs` preserves the real sidecar command whenever `DEV_SETUP_PLAYWRIGHT_IMAGE` is provided).
- **3-Axis Code Review Dispositions:**
  - **Design #1 + Spec (c)(1) & (c)(2)** (`mcp-gateway` missing `PW_TEST_CONNECT_WS_ENDPOINT`, `CLOUDFLARE_API_TOKEN=proxy-managed`, and `CLOUDFLARE_API_BASE_URL` env wiring): **Fixed** in `35a4018` (`env` declared on both MCP entries and non-secret `kitDevEnv` keys forwarded to `services.mcp-gateway.environment` in `assembler.mjs`).
  - **Design #2 + Spec (a)(2)** (`tests/reference-kits-smoke.test.mjs` unconditionally overrode `playwright.command` even when `DEV_SETUP_PLAYWRIGHT_IMAGE` was set): **Fixed** in `35a4018` (real image keeps its assembled command; full browser pull & `devcontainer build` documented as Tier 4 matrix checks).
  - **Standards (b)(1)** (duplicated `normalizeFeaturePerms` tree walk in `assembler.mjs`): **Fixed** in `35a4018` (reuses `normalizeWorldReadable` from `installer/src/index.mjs`).
  - **Standards (b)(2)** (redundant `case` guard in `kits/cloudflare/feature/install.sh`): **Fixed** in `35a4018`.
  - **Spec (a)(1)** (Playwright sidecar uses `v${param:version}-noble` tag instead of hardcoded `@sha256:` digest): **Declined** — `.scratch/modular-sandbox/design.md` Section 4 specifies `mcr.microsoft.com/playwright:v${param:version}-noble` because `version` is auto-detected from `package.json:@playwright/test` and digests vary per version; `kits/playwright/kit.json` documents appending `@sha256:...` when strict digest pinning is required.
  - **Spec (a)(3)** (Cloudflare skills in Spec UX §3): **Declined** — Ticket 07 Requirements (§2) and `design.md` Section 4 omit any pinned Cloudflare GitHub skill repo/SHA; inventing an unverified external SHA would violate ADR-0004.
  - **Spec (c)(3)** (`npx -y playwright@${param:version} run-server` command on `sandbox-net`): **Declined** — matches `design.md` Section 4 verbatim; altering the upstream Playwright container command without live Tier 4 verification against the 2 GB Microsoft image risks breaking it.
  - **Standards (b)(3) & (c)** (`snapshotTree` helper and real-Kit contract overlap in `tests/reference-kits.test.mjs`): **Declined** — keeping `tests/reference-kits.test.mjs` self-contained avoids coupling `tests/` to `skills/dev-container/scripts/test/` and protects the real Kit manifests against drift.
