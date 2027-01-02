# 06: Working browser Kit

**Status:** resolved
**Model:** Sonnet

## What to build

A project with the `playwright` Kit gets a browser that starts with the stack. `playwright-cli` in `dev` opens pages from `dev`'s localhost, and ordinary Playwright tests run unchanged. The browser has no internet route.

The Kit pins one matching pair: `playwright-cli` and its browser server. When the project uses another Playwright major.minor, a second server at the project's version is added for its tests.

Tested sidecar settings (from the spike in `.scratch/one-command-setup/browser-spike/`):

```yaml
network_mode: "service:dev"
depends_on:
  dev: { condition: service_started, restart: true }
healthcheck:
  test: ["CMD", "node", "-e", "if(!require('os').networkInterfaces().eth0)process.exit(1);require('http').get('http://127.0.0.1:3333/',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"]
```

The spike's server listened on `0.0.0.0`; this one must listen on `127.0.0.1`. The CLI endpoint must end in `?browser=chromium`.

## Acceptance criteria

- [x] With the assembled Compose stack, the sidecar becomes healthy without downloading anything at start.
- [x] `playwright-cli` is on the `PATH` in `dev` and, with no arguments about the endpoint, opens a page bound to `127.0.0.1` in `dev`.
- [x] An unchanged `@playwright/test` test using the `page` fixture passes, using `PW_TEST_CONNECT_WS_ENDPOINT`.
- [x] The browser cannot open `https://example.com` or a raw public IP, and another container on `internal-net` cannot connect to the browser server.
- [x] The sidecar runs as a non-root user with all capabilities dropped and `no-new-privileges`.
- [x] With no `@playwright/test` in the project, the Kit's pinned version is used. Root and pnpm workspace `package.json` files are searched. Conflicting versions are an error naming both files.
- [x] A project on another Playwright major.minor gets a second server on its own port for its tests, while `playwright-cli` keeps working. One server is used when they match.
- [x] The validator allows `network_mode` only as `service:dev`, and a locally built sidecar only from a digest-pinned base; everything else in INV-1 still fails.
- [x] A contract test fails when the pinned `playwright-cli` and browser server versions do not match. Renovate proposes them together.
- [x] The Kit has no MCP server, and `playwright` is no longer in `NO_PROXY`.
- [x] The Kit docs say how a project's own `chromium.launch()` scripts connect, and that ports 3333 and the second server's port are taken.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, section 7.

- **Modules:** `catalog/kits/playwright/` (Kit, sidecar image, CLI Kit Image), `catalog/kits/kit.schema.json`, `kit-loader.mjs` (validation, version detection), `compose-render.mjs` and the assembler (sidecar build file), `renovate.json`.
- **Implementation anchors:** `catalog/kits/cloudflare/Dockerfile` for a Node CLI Kit Image under `/opt/dev-setup/kits/`; `detectParamFromProject`; `tests/reference-kits*.test.mjs`; `scripts/check-kit-image.sh`; `scripts/ci-changes.sh`.
- **Reuse:** The official Playwright image and npm packages. The Kit Image contract from ADR-0009. pnpm policy from ADR-0001.
- **Dependency direction:** Kit definition → loader → renderer. The renderer has no Playwright-specific branches beyond generic, validated sidecar fields.
- **Must not introduce:** CDP, a TCP forwarder, a proxy route for the browser, a general `network_mode` or arbitrary build support, or a table mapping Playwright versions to CLI versions. Do not edit `frontend-development` (04).
- **Validation seam:** The rendered Compose file and a running stack.
- **Coverage:** Tier 1: `reference-kits.test.mjs`, `kits-contract.test.mjs`, `assembler.test.mjs`, `renovate.test.mjs`, `pins.test.mjs`. Tier 2: only `tests/reference-kits-smoke.test.mjs`. Replaces assemble-followups 05 and most of 06.

## Blocked by

None (can start immediately)

## Comments

Built in 5fa5e60, 1cd79a5 and 7d4d729. Reviewed; the smoke test passed with Playwright 1.63.0 and 1.62.1 on real containers. Pins `@playwright/cli` 0.1.18, not 0.1.19: 0.1.19 has no provenance and ADR-0001 blocks it. Open: a change only under `catalog/kits/playwright/` does not trigger the smoke test in CI (for 07).
