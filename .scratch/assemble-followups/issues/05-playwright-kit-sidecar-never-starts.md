Status: resolved
Type: task
Blocked by: none

# 05: The `playwright` Kit's sidecar never starts listening

Found 2026-12-22 by running the Kit's real image and command, which `.scratch/modular-sandbox/issues/07-*.md` left untested.

## Problem

`catalog/kits/playwright/kit.json` starts the sidecar with `npx -y playwright@<version> run-server`. The `mcr.microsoft.com/playwright` image ships browsers but no `playwright` package, so `npx` has to download it. The sidecar is only on `internal-net` and gets no proxy variables, so the download hangs.

## Evidence (`v1.63.0-noble`)

| Setup | Result |
|---|---|
| Kit command on an internal-only network | not listening after 45 s, no log output |
| Same, with `HTTP_PROXY`/`HTTPS_PROXY=http://egress-proxy:3128` | listening after 4 s |
| `chromium.connect(ws)` from `dev` to a server on `dev`'s localhost | `ERR_CONNECTION_REFUSED` |
| Same, with `exposeNetwork: '<loopback>'` | page loads |
| `chromium.launch()` in `dev` with `PW_TEST_CONNECT_WS_ENDPOINT` set | ignores the sidecar; fails, no local browser |

## Decisions

- Build a small local sidecar image (e.g. `.devcontainer/Dockerfile.playwright`) from `mcr.microsoft.com/playwright:v<version>-noble` with `playwright@<version>` installed during `docker build`. This supports any project version and keeps the runtime sidecar strictly on `internal-net` with zero internet route (unlike the proxy option).
- Add a Compose `healthcheck` so startup failures are visible immediately.

## Acceptance Criteria

- [ ] The assembled sidecar listens, and has a healthcheck so a failure is visible at start.
- [ ] A page served on `dev`'s localhost opens in the sidecar browser.
- [ ] The Playwright MCP server (`@playwright/mcp` 0.0.28) is checked against the sidecar's version. Not tested yet.
- [ ] A smoke test runs the real image and command.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the browser work (B) will cover it.
