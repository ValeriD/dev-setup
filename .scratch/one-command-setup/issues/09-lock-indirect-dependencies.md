# 09: Lock indirect npm dependencies

**Status:** resolved
**Model:** Opus

## What to build

An exact package version still let its dependencies float, so a compromised release of an indirect dependency could reach a project. Every npm install dev-setups makes uses a lock: images of this repository from a committed `pnpm-lock.yaml`, and a project's sidecar packages and stdio MCP servers from locks in its `addons.lock.json`.

## Acceptance criteria

- [x] `addons.lock.json` holds a `pnpm-lock.yaml` for each set of packages a sidecar or stdio MCP server installs, accepting only registry packages pinned by checksum.
- [x] Sidecar builds and the MCP Gateway install with `--frozen-lockfile` under the ADR-0001 policy.
- [x] A plain `H up` with unchanged inputs resolves nothing; a failed resolution writes no file and shows pnpm's reason.
- [x] `H update` resolves the locks again and lists the indirect packages that change.
- [x] The `cloudflare` Kit Image installs from a committed lockfile, and Renovate updates it with the Kit version.

## Technical context

- **Modules:** `skills/dev-container/scripts/npm-lock.mjs`, `core/mcp-gateway/`, `catalog/kits/cloudflare/`; ADR 0001 and 0011.
- **Not covered:** the browsers a locally built Playwright server downloads with `playwright install`; the Agent CLIs and `pnpm`, one exact version each with only exact platform packages; OS packages of images.

## Blocked by

- 08: The cloudflare Kit's MCP server does not install

## Comments

Playwright 1.63.0 does not verify a checksum of its browser downloads: it checks the HTTP status and the length, over HTTPS. A project migrated to the lockfile gets a newly resolved MCP Gateway image, since an older one refuses the `lockfile` field.
