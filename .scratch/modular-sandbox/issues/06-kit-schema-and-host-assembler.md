Status: ready-for-agent
Blocked by: 02, 03, 05

# 06: Kit manifest format and host Compose assembler

## Goal

Define a pragmatic initial `kits/<name>/kit.json` schema (deferring any broader cross-repo standard to a later stage) and add a host CLI assembler in `skills/dev-container/scripts/` that composes Variant + selected Kits + Presets into `.devcontainer/`.

## Requirements

1. **Kit schema (`kits/kit.schema.json`):**
   - Supports optional `params`, `devFeature` (CLI install), `sidecar` (Compose service fragment on `sandbox-net`), `devEnv`, `egress`, `injectRoutes`, and `extensions` (all Pinned Refs enforced).
2. **Host assembler (`dev-container assemble`):**
   - Merges Base + Variant + selected Kits + project `extensions.json` cleanly, failing closed on collisions or unpinned refs.
   - Generates `.devcontainer/docker-compose.yml`, `.devcontainer/devcontainer.json`, `.devcontainer/generated/egress-proxy.json`, and (when needed) `.devcontainer/generated/mcp-gateway.json`.
   - Adding or removing a Kit produces a clean, reviewable diff and removes all of that Kit's sidecars, egress domains, secret routes, and extensions.
3. **Also clean up `commands.mjs` seam** while wiring the assembler (extract `assembler.mjs` as a deep module rather than growing `commands.mjs`).

## Verification

- Unit tests covering Kit validation, multi-Kit merge, collision detection, and clean add/remove diffs.
