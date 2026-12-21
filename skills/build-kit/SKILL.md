---
name: build-kit
description: Research, design, and build a new dev-setups Kit (Agent Kit, CLI Kit, or Service Kit).
disable-model-invocation: true
---

# build-kit

Author a new **Kit** in `catalog/kits/<name>/` conforming to [catalog/kits/kit.schema.json](../../catalog/kits/kit.schema.json) and [catalog/kits/README.md](../../catalog/kits/README.md). Speak in `CONTEXT.md` terms: Kit, Agent Kit, CLI Kit, Service Kit, Kit Image, Toolchain, Egress Proxy, Egress Allowlist, Secret, Environment Variable, Agent Add-on, Pinned Ref, Internal Network, Protected Paths, Preset, Consuming Project.

## Guardrails

- **Research and propose before writing files.** Every Kit starts with a read-only exploration subagent and an explicit user approval gate before touching `catalog/kits/`, `renovate.json`, `package.json`, or `tests/`.
- **Zero new host dependencies.** Rely on existing repo scripts (`scripts/check-pins.sh`, `scripts/check-kit-image.sh`) and existing test commands; add no new runtime frameworks or JS helpers.
- **Keep security invariants (`INV-1`–`INV-9`) intact.** Follow [catalog/kits/README.md](../../catalog/kits/README.md) for the `FROM scratch` Kit Image contract, unified `secrets[]` wiring, and sidecar hardening.
- **Follow the 4-tier testing pyramid** in [docs/agents/testing.md](../../docs/agents/testing.md). Run targeted Tier 1 tests and a scoped Tier 2 build/check for the new Kit; never run full `npm test` or `docker ... prune`.
- **The user commits.** Leave all changes uncommitted.

## Workflow

### 1. Pick the target

Identify the tool, Agent, or service the user wants to package, plus a Kit type (`agent`, `cli`, or `service`) if already known. If the type is ambiguous (e.g., CLI Kit vs Service Kit), leave it for Step 2 to recommend.

### 2. Run read-only research in a subagent

Spawn a **read-only** exploration subagent (`Explore`, or a `general-purpose` subagent explicitly instructed to make zero file edits and **not** invoke the `research` skill) to investigate the target against this repository's Kit specs. Its brief must return concrete answers to every item below:

1. **Kit type & name**: `agent`, `cli`, or `service`, and the canonical lower-case kebab-case directory name under `catalog/kits/<name>/`.
2. **Distribution, version & ABI**:
   - Official install source (GitHub releases binary, npm package, OCI image, etc.) and exact pinned version (for npm, verify the release is at least 7 days old for ADR-0001 `pnpm` policy).
   - Whether a standalone `linux/amd64` + `linux/arm64` binary (glibc Debian Bookworm+ or static musl) is available, or whether it requires a specific **Toolchain** (`requiresToolchain`, e.g. `["node"]`).
3. **Authentication, credentials & network**:
   - Distinguish **external Egress Proxy Secrets** (`secrets[]`: `upstream` origin, `auth` type, whether the CLI/SDK honors a `baseUrlEnv` override, and tightest `allowedPathRegex`) from **local dev-only sidecar credentials** (non-secret literals in `sidecar.environment` + `devEnv`, never `${...}` host-env expansions).
   - Direct hosts required in `egress[]` (e.g., OAuth login) and primary-source evidence for each.
4. **Companion Agent Add-ons & sidecar details**:
   - Official MCP server(s) or skills to bundle in `addons[]` (with exact **Pinned Ref**: semver or 40-char commit SHA).
   - For a **Service Kit**: official image (pinned tag/digest or `params` + `detectFrom`), command, port, healthcheck, `devEnv` connection URL, and hardening needs (`read_only`, `tmpfs`, `shm_size`, `user`).
5. **Repo precedent & touchpoints**: compare against existing Kits in `catalog/kits/{claude,codex,cloudflare,playwright}/` and identify any `renovate.json` custom manager needed.

Completion criterion: every item above is answered from primary sources or explicitly flagged as an open risk/trade-off, with zero files written.

### 3. Propose the Kit plan and wait for approval

Present a concise proposal before creating or editing any file:

- **Kit identity**: name, `type`, exact `version`, `requiresToolchain` (if any).
- **Delivery**: how the **Kit Image** `Dockerfile` (or `sidecar`) builds and stages files.
- **Network & credentials**: proposed `secrets[]`, local dev-only credentials (if any), `egress[]`, and any auth limitations (e.g., missing `baseUrlEnv` override).
- **Agent Add-ons & params**: proposed `addons[]` and `params` (if any).
- **Invariant check (`INV-1`–`INV-9`)**: verify each invariant in [.scratch/modular-sandbox/spec.md](../../.scratch/modular-sandbox/spec.md#L12-L24) against the proposed Kit (mark each satisfied or N/A with a brief reason).
- **Agent Kit go/no-go gate** (`type: "agent"` only): Add-on rendering currently hardcodes supported Agents across `catalog/kits/kit.schema.json`, `skills/dev-container/scripts/addons/{addons.schema.json,validate.mjs,install.mjs,mcp.mjs}`, and `DEFAULT_AGENT_KITS` in `skills/dev-container/scripts/kit-loader.mjs`. Ask explicitly whether to include those `dev-container` wiring edits in this task or split them into a follow-up ticket.
- **Files to add/edit**: `catalog/kits/<name>/...`, `renovate.json`, test file(s) (and `package.json` if adding a new test file).

Stop and wait for the user to approve or adjust the proposal.

### 4. Build, verify, and give integration guidance

Once approved, read [catalog/kits/README.md](../../catalog/kits/README.md) and **only** the matching type reference:

- **Agent Kit**: [references/agent.md](references/agent.md)
- **CLI Kit**: [references/cli.md](references/cli.md)
- **Service Kit**: [references/service.md](references/service.md)

Then execute in order:

1. **Scaffold** from `catalog/kits/_template/<type>/` into `catalog/kits/<name>/`. Fix `"$schema": "../kit.schema.json"` and set `"image": "ghcr.io/valerid/dev-setup/kits/<name>:<version>"` for Kit Images (exact `@sha256:...` digests are resolved and `cosign`-verified at `assemble` time).
2. **Implement** `kit.json`, `Dockerfile` (if applicable), and any wrappers/policy files. Document why each `egress[]` domain, `secrets[]` route, or local credential choice exists in `kit.json` `notes[]`.
3. **Wire Renovate** in [renovate.json](../../renovate.json) for any `ARG VERSION` (matching `Dockerfile`, `kit.json` `"version"`, and `kit.json` `"image"` tag) or `ARG PNPM_VERSION` in `Dockerfile`.
4. **Add & run Tier 1 tests**:
   - [tests/kits-contract.test.mjs](../../tests/kits-contract.test.mjs) automatically validates every Kit in `catalog/kits/` via `listKits()` (schema + `validateKit`, `EXACT_SEMVER`, `Dockerfile` `FROM scratch` + `ARG VERSION === kit.version`, and `assembleProject` using `makePinnedKitsDir`).
   - Add Kit-specific tests for custom params, secret routes, wrappers, or MCP gateway wiring: assert **invariants** (`EXACT_SEMVER`, `ARG VERSION === kit.version`, secrets absent from `dev` and `allowDomains` — avoid hardcoding literal version strings that break on Renovate bumps) and pass `kitsDir: makePinnedKitsDir(REPO)` from [tests/kit-fixtures.mjs](../../tests/kit-fixtures.mjs) when calling `assembleProject()`.
   - Either extend [tests/agent-kits.test.mjs](../../tests/agent-kits.test.mjs) / [tests/reference-kits.test.mjs](../../tests/reference-kits.test.mjs), **or** add any new `tests/<kit>.test.mjs` file to `test:unit` in [package.json](../../package.json) so CI runs it.
5. **Verify** — every applicable check must exit 0:
   - `sh scripts/check-pins.sh`
   - Targeted Tier 1 tests: `node --test tests/kits-contract.test.mjs <kit-test-file> tests/pins.test.mjs tests/renovate.test.mjs` (or `npm run test:unit` when shared files changed).
   - If the Kit has a `Dockerfile`: build a temporary local image, run `sh scripts/check-kit-image.sh <temp-tag> <name>`, run any type-specific Tier 2 smoke check (mandatory `debian:bookworm-slim` non-Node check for **Agent Kits**), optionally run `docker buildx build --platform linux/arm64` build-only if available (otherwise note in the summary that `linux/arm64` was not tested locally), and remove only temporary images (`docker rmi`).
   - If the Kit is a **Service Kit**: optionally run the scoped `--internal` sidecar boot check described in [references/service.md](references/service.md) and clean up the temporary container and network.
   - `scripts/ci-changes.sh` auto-discovers `catalog/kits/<name>/Dockerfile`; no workflow edits are needed.
6. **Summarize & give integration guidance**:
   - List created/modified files (uncommitted) and note any deferred items (e.g., `linux/arm64` untested locally, or follow-up Agent Add-on renderer ticket).
   - Provide concise **Consuming Project** integration steps: how to enable the Kit via `/dev-container`, which host environment variables to export (for `secrets[]`, if any), and how to wire companion **Agent Add-ons** or **Presets**.

Completion criterion: all applicable checks exit 0, temporary Docker resources are removed, and the final reply includes the file summary and Consuming Project integration guidance.
