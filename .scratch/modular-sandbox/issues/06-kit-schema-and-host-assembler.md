Status: closed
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

- [x] Unit tests covering Kit validation, multi-Kit merge, collision detection, parameter substitution, omitting `mcp-gateway` when zero stdio MCPs exist, and clean add/remove diffs (`skills/dev-container/scripts/test/assembler.test.mjs`).

## Resolution

- **Built (commits `83234f7`, `1926ece`):**
  - Added Draft-07 Kit manifest schema `kits/kit.schema.json` covering `name`, `description`, optional `params`, `devFeature`, `sidecar` (enforcing `sandbox-net` only), `devEnv`, `egress`, `injectRoutes`, `loginVolume`, Agent Kit fields (`kits/claude/kit.json`, `kits/codex/kit.json`), and `extensions`.
  - Exported `compileSchema` from `installer/src/validate.mjs` and added optional `extraLayers` support to `renderHostExtensions` in `installer/src/install.mjs` so Kit extensions reuse full `extensions.schema.json` + Pinned Ref + `mergeLayers` validation.
  - Created deep cohesive module `skills/dev-container/scripts/assembler.mjs` handling Kit schema & invariant validation (INV-1, INV-3, INV-4, INV-6), `${param:<key>}` resolution/substitution (`package.json:<pkg>` auto-detect + explicit overrides), fail-closed multi-Kit merge & collision detection (Base + Variant + Kits + Project), deterministic `docker-compose.yml` / `devcontainer.json` generation (omitting `mcp-gateway` when zero stdio MCPs exist), and clean add/remove diffs.
  - Wired thin `assemble` dispatch in `skills/dev-container/scripts/commands.mjs` and deduplicated `loadAgentKitEgress` onto `assembler.mjs`.
  - Reconciled `ARCHITECTURE.md` (including ADR-0008 link).
  - Verified with 99/99 Tier 1 unit tests passing (`assembler.test.mjs`, `render-extensions.test.mjs`, `helper.test.mjs`, `tests/agent-kits.test.mjs`, `tests/compose-template.test.mjs`, `npm run test:installer`).
- **Skipped / not checked:**
  - Tier 2–4 Docker/Compose runtime tests (not applicable to Ticket 06 per `docs/agents/testing.md`; live reference Kits `playwright` and `cloudflare` are built and smoke-tested in Ticket 07).
- **3-Axis Code Review Dispositions:**
  - **Design #1** (unpinned `:latest` defaults/validation for `egressProxyImage`/`mcpGatewayImage`): **Fixed** in `1926ece` (digest-pinning enforced on both; negative Tier 1 tests added).
  - **Design #2 + Spec (c)(3)** (INV-3 host-env expansion guard missed aliased `devEnv` and `sidecar.environment`): **Fixed** in `1926ece` (rejects any `${...}` in `kitDevEnv` and `sidecar.environment`; negative Tier 1 tests added).
  - **Spec (c)(1)** (Base & Variant extensions omitted from `mergeAssembly`): **Fixed** in `1926ece` (`baseManifest` and `variantManifest` now merged in `mergeAssembly`; test added).
  - **Spec (c)(2)** (unescaped/unvalidated `githubRepo` in `allowedPathRegex`, INV-4): **Fixed** in `1926ece` (strict `<owner>/<repo>` validation + regex escaping; test added).
  - **Spec (c)(4)** (hardcoded `variantUser: 'node'`): **Fixed** in `1926ece` (read from template `devcontainer.json` `remoteUser` with `'node'` fallback).
  - **Spec (a)(3) + Standards (b)** (`commands.mjs` duplicating `DEFAULT_AGENT_KITS`/`KIT_NAME_RE`/`loadAgentKitEgress` and repeated lists in `assembler.mjs`): **Fixed** in `1926ece`.
  - **Standards (a)** (`ARCHITECTURE.md:39` missing ADR-0008 link): **Fixed** in `1926ece`.
  - **Standards (c)** (redundant `validateKit` call after `loadKit` and service-scoped INV-3 Compose assertion in `assembler.test.mjs`): **Fixed** in `1926ece`.
  - **Spec (a)(1)** (Preset support in `assemble`): **Declined** — per ADR-0005, Presets are copied into `.devcontainer/extensions.json`, which `assemble` already merges.
  - **Spec (a)(2)** (`devFeature` directory copy/existence check): **Declined** — reference Kits with `devFeature` directories are delivered in Ticket 07 and `devcontainer.json` `features` also supports OCI feature refs.
  - **Standards (b)** (Divergent Change / file length of `assembler.mjs`): **Declined** — Ticket 06 Req 3 explicitly specifies `assembler.mjs` as a single deep module rather than scattering files or growing `commands.mjs`.
