# 08: The cloudflare Kit's MCP server does not install

**Status:** resolved

## Problem

`@cloudflare/mcp-server-cloudflare@0.2.0` depends on `undici@5.29.0`, which pnpm refuses with `ERR_PNPM_TRUST_DOWNGRADE` (`trustPolicy: no-downgrade`, ADR-0001). The MCP Gateway then exits, and with it every other stdio MCP server of the project. `dev`, the browser and `wrangler` keep working. The fault is older than the one-command setup.

## Decision needed

- Remove the MCP server from the Kit and keep `wrangler` with its proxied token (recommended: 0.2.0 is the newest version).
- Or add a trust exception for this dependency, which weakens ADR-0001.

## Acceptance criteria

- [x] In a project with the `cloudflare` Kit no service exits, and `wrangler` runs in `dev`.
- [x] The `todo` test in `tests/one-command-smoke.test.mjs` is replaced by one that passes.

## Comments

Decided: the MCP server is removed from the Kit; `wrangler` and its proxied token stay. The Kit Image now installs `wrangler` from a committed `pnpm-lock.yaml` (ticket 09). The `todo` test is replaced by two: no service exits with the `cloudflare` Kit added, and a stdio MCP server from npm is served by the MCP Gateway. `wrangler` in `dev` is asserted by the Kit-added test.
