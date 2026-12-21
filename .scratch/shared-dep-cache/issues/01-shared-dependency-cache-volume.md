Status: needs-triage
Type: task
Blocked by: none

# 01: Shared dependency cache volume to avoid redownloading packages

## Goal

Optimize container rebuilds and installs by persisting downloaded package caches (starting with the `pnpm` content-addressable store in the `node` Toolchain, and extensible to future Toolchains like `python`/`go`/`rust` and `mcp-gateway`) in a Docker volume instead of redownloading all dependencies from scratch.

## Options & Trade-offs to Evaluate

1. **Per-project named Docker volume** (e.g., `<project>-pnpm-store` mounted at `/home/node/.local/share/pnpm/store`):
   - Survives container recreates (`devcontainer up --recreate`) for the same project.
   - Zero cross-project blast radius if an Agent in one project tries to tamper with cached files.
   - Still redownloads once per new project.
2. **Shared named Docker volume across projects** (e.g., `external: true` or shared `dev-setup-pnpm-store`):
   - Instant installs across *all* projects on the host.
   - **Security check required:** Because `dev` runs untrusted Agent commands with write access to the store mount, verify whether a compromised container could poison cached files for another project — check how strictly `pnpm`'s content-addressable store verifies SHA-512 SRI hashes from `pnpm-lock.yaml` on link/install, and whether ADR-0001 `minimumReleaseAge` metadata caches could be manipulated.
3. **Read-only shared seed / hybrid or sidecar registry proxy (optional):**
   - Investigate if a local read-through cache (or BuildKit cache mount for build-time stages like `mcp-gateway` / `addon-builder`) gives cross-project speed without a shared writable mount inside `dev`.

## Scope & Touchpoints

- Toolchain `pnpm` store path (`PNPM_HOME` / `pnpm_config_store_dir`) in `catalog/toolchains/node/` and `skills/dev-container/scripts/compose-render.mjs`.
- Volume ownership for non-root `node` user (`cap_drop: [ALL]`, zero root startup step — `INV-5`).
- Check interaction with `mcp-gateway` (already caches installed npm servers under its own volume/layer) and `addon-builder` (already uses a BuildKit `--git-cache` mount).
- Document cache pruning/reset without ever using `docker ... prune`.

## Acceptance Criteria

- [ ] Documented security decision on per-project vs cross-project shared cache volume (addressing cache poisoning).
- [ ] Container recreate reuses cached dependencies without hitting `registry.npmjs.org` for already-fetched packages.
- [ ] Works cleanly with non-root `node` user (`INV-5`) and ADR-0001 `pnpm` policy.
