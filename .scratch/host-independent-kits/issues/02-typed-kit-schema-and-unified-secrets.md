Status: closed
Blocked by: 01

# 02: Typed Kit schema v2, unified `secrets[]` wiring, starter templates, and `kit-loader.mjs`

**Spec:** [spec.md](../spec.md) (Sections 1, 3, 5)
**Design:** [design.md](../design.md) (Sections 1.1, 1.4, 5.1)

## Goal

Upgrade `kits/kit.schema.json` and `skills/dev-container/scripts/kit-loader.mjs` to enforce the three explicit Kit types (`agent`, `cli`, `service`), `requiresVariant`, `overlay` digest refs, and unified `secrets[]` declarations (without auto-opening `allowDomains`), and add `kits/README.md` + `kits/_template/{agent,cli,service}/`.

## Requirements

1. **`kits/kit.schema.json`:**
   - Add required `"type": { "enum": ["agent", "cli", "service"] }` and required `"version"` (exact semver).
   - Enforce type-specific Draft-07 `if/then` rules:
     - `agent`: requires `overlay`, `loginVolume` (`{ name, target }`), `policyPath` (under `/etc/dev-setup/kits/<name>/`); forbids `devFeature`, `sidecar`, `installScript`, `wrapper`, `policyTemplate`.
     - `cli`: requires `overlay`; optional `requiresVariant`; forbids `devFeature`, `sidecar`, `loginVolume`, `policyPath`.
     - `service`: requires `sidecar`; optional `overlay`, `requiresVariant`, `params`; forbids `devFeature`, `loginVolume`, `policyPath`.
   - Add `secrets[]` schema (`name`, `routeId`, `upstream`, `auth: bearer | basic | header`, optional `baseUrlEnv`, optional `allowedPathRegex`).
   - Allow optional `"private": true` boolean on git-backed extension entries in `skills/dev-container/scripts/extensions/extensions.schema.json`.
2. **`skills/dev-container/scripts/kit-loader.mjs`:**
   - Validate the new Kit schema, `requiresVariant` compatibility against the selected Variant, reserved route IDs (`healthz`, `status`), and `overlay` digest pinning.
   - Implement `expandKitSecrets(kit)`: derives `injectRoutes`, `egressProxyEnv`, `devEnv` (`proxy-managed` + optional `baseUrlEnv`), and `gatewayEnv` (when referenced by a stdio MCP) from `secrets[]` — and **does not** add `secrets[].upstream` to `allowDomains`.
   - Track ordered `overlays` and `hasPrivateExtensions` in the merged assembly plan; remove `devFeature` handling.
   - Resolve `loginVolume.target` to `/home/<variantUser>/<target>`.
3. **Authoring docs & templates:**
   - Add `kits/README.md` documenting the 3 Kit types, `secrets[]`, `FROM scratch` overlay rules (multi-arch, ABI, JS wrapper pattern), and CI publishing.
   - Add `kits/_template/{agent,cli,service}/` starter manifests and Dockerfiles; ensure Kit discovery ignores `_`-prefixed directories.

## Verification

- [x] Tier 1: Unit tests in `tests/agent-kits.test.mjs`, `tests/reference-kits.test.mjs`, and `skills/dev-container/scripts/test/` validate all 3 Kit types, reject missing type-specific fields, reject mismatched `requiresVariant`, verify `secrets[]` expansion (all 3 auth types, optional `baseUrlEnv`, and `upstream` NOT added to `allowDomains`), and validate all three `kits/_template/*` starters.
- [x] Tier 1: `npm run test:unit` passes.

## Comments

### Resolution

**Built & committed:**
- `ce27362` — Upgraded `kits/kit.schema.json` to Draft-07 discriminated `agent` | `cli` | `service` schema with exact `version`, `overlay` digest refs, `loginVolume` (`{ name, target }`), `policyPath`, `requiresVariant`, and unified `secrets[]` (`bearer` | `basic` | `header`, optional `baseUrlEnv`, optional `allowedPathRegex`); allowed optional `"private": true` on git-backed entries (`skill`, `plugin`, `hook`) in `skills/dev-container/scripts/extensions/extensions.schema.json`; updated `skills/dev-container/scripts/kit-loader.mjs` (`validateKit`, `listKits`, `expandKitSecrets`, `mergeAssembly` with `requiresVariant`, ordered `overlays`, `hasPrivateExtensions`, `loginVolume.target` -> `/home/<variantUser>/<target>`, no `devFeature`, and no auto-opening of `allowDomains` for `secrets[].upstream`); migrated `kits/{claude,codex,cloudflare,playwright}/kit.json` to v2 schema; added `kits/README.md` and `kits/_template/{agent,cli,service}/`; updated Tier 1 unit tests and reconciled `ARCHITECTURE.md`.
- `0d2a1a7` — Follow-up fixes from 3-axis code review: tightened `overlay` `<name>:<version>` identity matching, direct `devEnv` host-env `${...}` rejection (INV-3) in `validateKit`, intra-kit `secrets[]` `devEnv` collision detection in `validateKit` + `expandKitSecrets`, and membership-based `listKits` test assertions.

**Skipped / not checked & residual risk:**
- No Docker builds or Tier 2/3 smoke tests were run (Tier 1 unit/contract scope per Ticket 02 and `docs/agents/testing.md`). `kits/{claude,codex,cloudflare}/kit.json` currently carry placeholder `@sha256:0000...` overlay digests until Ticket 03 builds the `FROM scratch` Dockerfiles and Ticket 06 publishes signed multi-arch overlays. `compose-render.mjs` retains `resolveLocalDevFeature` / `syncLocalFeatures` cleanup until Ticket 05 removes them.

**Review findings & dispositions:**
- **Standards:**
  - Duplicated `gatewayEnv` loop (`expandKitSecrets` vs `mergeAssembly`) — **Declined**: Ticket 02 Req 2 explicitly specifies `expandKitSecrets(kit)` derives `gatewayEnv`, while `mergeAssembly` must also forward non-secret `kit.devEnv` keys across all layers.
  - Dead `plan.devFeatures` optional chain & `resolveLocalDevFeature` in `compose-render.mjs` — **Declined**: Ticket 05 explicitly owns removing `resolveLocalDevFeature()`, `syncLocalFeatures()`, and `features` emission from `compose-render.mjs`.
  - `allowLocalOverlay` option on `validateKit`/`loadKit` — **Declined**: Explicitly specified by Design §1.1.
  - `listKits` exact-list assertion in `assembler.test.mjs` — **Fixed** in `0d2a1a7`.
  - Direct `expandKitSecrets` assertions in `assembler.test.mjs` — **Declined**: Tests the explicit `expandKitSecrets(kit)` public contract specified in Ticket 02 Req 2 alongside `mergeAssembly`.
  - Manifest assertions in `tests/reference-kits.test.mjs` — **Declined**: Concise contract guards for real reference Kit pins (`overlay` version match, `requiresVariant`, `egress: []`, `secrets[]`, exact MCP semver).
- **Design:** 0 findings.
- **Spec:**
  - `overlay` `<name>:<version>` not checked against `kit.name`/`kit.version` — **Fixed** in `0d2a1a7`.
  - `devEnv` host-env `${...}` check only in `mergeAssembly`, not `validateKit` — **Fixed** in `0d2a1a7`.
  - `allowLocalOverlay` escape hatch — **Declined**: Explicitly specified by Design §1.1.
  - `ARCHITECTURE.md` update & existing Kit manifest migrations — **Declined**: Required by `implement` Step 4 and to keep `npm run test:unit` green against the strict v2 schema.
  - Intra-kit `secrets[]` `devEnv` collisions silently overwriting in `expandKitSecrets` — **Fixed** in `0d2a1a7`.
