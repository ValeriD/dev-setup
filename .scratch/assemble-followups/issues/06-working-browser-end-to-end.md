Status: resolved
Type: task
Blocked by: 04, 05

# 06: Agents and tests can use a browser right after setup

The end-to-end goal behind 04 (a Preset brings its Kits) and 05 (the sidecar starts). This ticket covers what is left once both are done: the tools inside `dev` that have to use the sidecar.

## Problem

With the sidecar running, these still have no browser:

- **`playwright-cli`:** the Preset installs the skill, not the executable. The CLI can use a remote browser (`attach --endpoint=<url>`, or `browser.remoteEndpoint` in its config). `@playwright/cli` 0.1.27 depends on Playwright `1.67.0-alpha-2026-12-17`, while the sidecar runs the project's version (1.63.0 here), so check for a version mismatch first.
- **Playwright MCP server:** pinned at `@playwright/mcp` 0.0.28 and given only `PW_TEST_CONNECT_WS_ENDPOINT`. Not tested whether it uses that variable or works with the sidecar's version.
- **Project tests that call `chromium.launch()`:** they ignore the sidecar. They need `chromium.connect(endpoint, { exposeNetwork: '<loopback>' })`, which was tested and works. That change belongs in the Consuming Project; dev-setups should document it.

## Suggested order

1. 05: make the sidecar start.
2. 01, then 04: keep generated files current, and have the Preset bring its Kit.
3. This ticket.

## Decisions

- Ship `playwright-cli` as a `cli` Kit.
- First test whether `@playwright/cli`'s alpha Playwright version can talk to the project's sidecar over WS; choose between a second browser server and CDP only if that fails.

## Acceptance Criteria

In a new project set up with only the `frontend-development` Preset, and no installs or edits by hand:

- [ ] `playwright-cli` is on the `PATH` in `dev` and opens a page served on `dev`'s localhost.
- [ ] The Playwright MCP server does the same, from Claude and from Codex.
- [ ] The skill's docs show how a project's own tests connect to the sidecar and fall back to `chromium.launch()`.
- [ ] A smoke test covers the first two.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the browser work (B) will cover it.
