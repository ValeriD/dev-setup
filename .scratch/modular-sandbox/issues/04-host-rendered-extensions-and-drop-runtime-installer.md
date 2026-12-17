Status: closed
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

- [x] `installer/` unit tests pass on host (`installer/test/host-render.test.mjs`, `npm run test:installer`, `skills/dev-container/scripts/test/render-extensions.test.mjs`); container test verifies read-only mounted skills, plugins, hooks, and MCP configs work inside `dev` with zero `/opt/dev-setup/installer` present (`tests/host-extensions-smoke.test.mjs`).

## Comments

### Resolution (2026-12-16)

- **Built & committed:**
  - `installer/src/install.mjs`, `installer/src/claude.mjs`, `installer/src/files.mjs`, `installer/src/index.mjs`: added `renderHostExtensions(...)` and `normalizeWorldReadable(...)` to validate and merge manifests, fetch pinned skills/plugins/hooks on the host, stage and render `.devcontainer/generated/` with container-side paths (`/opt/dev-setup/{marketplaces,hooks}/host/...`), gateway HTTP MCP URLs, `mcp-gateway.json` (when stdio MCPs exist), `egress-proxy.json` (preserving `injectRoutes`), `secrets`, and `0644`/`0755` permissions for non-root read-only bind mounts.
  - `skills/dev-container/scripts/commands.mjs`: added `render-extensions DIR [--variant NAME] [--git-base URL] [--gateway-url URL]` subcommand and normalized `generated/` permissions in `render-template`.
  - `base/install.sh` & `variants/node/Dockerfile`: removed `--installer-dir`, `/opt/dev-setup/installer`, `pnpm install --prod`, and build-mode installer execution while keeping `/opt/dev-setup/manifests/{base,node}.json` (for host `image-layers.mjs`), Base policy files, and read-only extension mount targets.
  - `templates/node/.devcontainer/docker-compose.yml` & starter `templates/node/.devcontainer/generated/`: added 5 read-only extension mounts into `dev` (`claude`, `codex`, `marketplaces`, `hooks`, `secrets`) with starter files so fresh templates boot cleanly with zero extensions.
  - Reconciled `ARCHITECTURE.md` and added Tier 1 (`installer/test/host-render.test.mjs`, `skills/dev-container/scripts/test/render-extensions.test.mjs`, updated `tests/compose-template.test.mjs` and `skills/dev-container/scripts/test/helper.test.mjs`) and Tier 2 (`tests/host-extensions-smoke.test.mjs`) tests.
  - Commits on `arch/modular-sandbox`: `4da0dfc` (implementation + architecture reconciliation) and `ef77da2` (code-review fixes).
- **Verification results:**
  - `npm run test:installer`: 57/57 pass.
  - `node --test skills/dev-container/scripts/test/render-extensions.test.mjs skills/dev-container/scripts/test/helper.test.mjs tests/compose-template.test.mjs`: 32/32 pass.
  - `node --test tests/host-extensions-smoke.test.mjs tests/compose-smoke.test.mjs`: 9/9 pass (zero `/opt/dev-setup/installer`, working RO skills/plugins/hooks/MCP/secrets, plus INV-1..INV-6 & INV-9).
- **Not checked here / deferred:**
  - Full `npm test` acceptance suite was intentionally skipped per `docs/agents/testing.md`.
  - Dynamic `mcp-gateway` Compose service + mount assembly when stdio MCPs exist is owned by Ticket 06 (Host Assembler).
- **Review findings disposition (3-axis review against `da21633`):**
  - *Design axis:* 0 material findings.
  - *Standards — `installer/src/claude.mjs` `writeJson` duplicated `writeAtomic`:* **Fixed** (`ef77da2`).
  - *Standards — unused `containerMarketplaces`/`containerHooks` options on `renderHostExtensions`:* **Fixed** (`ef77da2`).
  - *Standards — starter policy files in `templates/node/.devcontainer/generated/` could drift from `base/`:* **Fixed** (`ef77da2`, added Tier 1 drift guard in `tests/compose-template.test.mjs`).
  - *Standards — redundant host-file assertions in `tests/host-extensions-smoke.test.mjs` and mode checks in `render-extensions.test.mjs`:* **Fixed** (`ef77da2`).
  - *Standards — duplicated bare-git/Compose test helpers, full `generated/` list in `helper.test.mjs`, regex guard in `compose-template.test.mjs`:* **Declined** (keeps test suites independently runnable without cross-layer coupling; preserves fast Tier 1 guards).
  - *Spec — `mcp-gateway` mount not in starter `templates/node/docker-compose.yml`:* **Declined** (`mcp-gateway` is optional and omitted when zero stdio MCPs exist per ADR-0007; dynamic assembly is owned by Ticket 06).
  - *Spec — `host-extensions-smoke.test.mjs` checks mounted MCP configs rather than running live `mcp-gateway`:* **Declined** (live `mcp-gateway` execution is verified in `tests/mcp-gateway-smoke.test.mjs` per Tier 2 scoping in `docs/agents/testing.md`).
  - *Spec — per-entry `rmSync` + `renameSync` commit loop in `renderHostExtensions`:* **Declined** (staging catches all validation/fetch failures before mutating `outDir`, and per-entry update preserves `outDir`'s directory inode).
