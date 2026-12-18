Status: closed
Type: research
Blocked by: host-independent-kits

# 11: Kit authoring skill (`build-kit`) and Kit repository strategy

## Decisions

- **Name & packaging (Q2):** Shipped as `skills/build-kit/` alongside `skills/dev-container/` in this repository so it reads `catalog/kits/kit.schema.json`, `catalog/kits/README.md`, and `catalog/kits/_template/` directly.
- **Format & invocation:** Pure Markdown with zero new host JS/runtime dependencies (aligned with ticket 10's goal to remove JS), user-invoked via `disable-model-invocation: true`, with progressive disclosure across `references/{agent,cli,service}.md`.
- **Workflow:** Interactive 4-step flow — pick target → spawn a **read-only** exploration subagent (making zero file edits) → present proposal + `INV-1`–`INV-9` checklist (+ explicit go/no-go gate for Agent Kit `dev-container` wiring) and wait for approval → scaffold, wire `renovate.json` + Tier 1 tests, verify, and provide Consuming Project integration guidance.
- **Verification depth (Q3):** Required Tier 1 contract/schema/assembly tests (`tests/kits-contract.test.mjs` auto-discovers every Kit via `listKits()`, plus `scripts/check-pins.sh` and `tests/renovate.test.mjs`) **plus** required scoped Tier 2 `docker build` + `scripts/check-kit-image.sh` (and non-Node `debian:bookworm-slim` check for Agent Kits; optional `--internal` boot check for Service Kits). `linux/arm64` is checked via `buildx` when available or flagged as untested locally.
- **Catalog discovery:** `catalog/kits/` itself remains the directory-as-registry manifest (`listKits()`, `scripts/ci-changes.sh`, `tests/kit-fixtures.mjs`, `tests/kits-contract.test.mjs`, and `renovate.json` all auto-discover from `catalog/kits/`).

## Repository Strategy Rationale (Decided for Now)

Keep first-party Kits (`catalog/kits/`) and `skills/build-kit/` inside `dev-setups` rather than splitting into a separate git repository while the platform is actively evolving:

- **Tight co-evolution:** `catalog/kits/kit.schema.json`, `egress-proxy` (auth types, `/status`), `assembler`, `catalog/kits/_template/`, and Tier 1–3 tests change together; a separate repo would introduce schema drift and double PRs.
- **CI & `cosign` trust boundary:** Keyless `cosign` verification currently pins `--certificate-identity-regexp` to this repository's `release.yml` on `main`; splitting Kits requires defining a multi-repo trust policy first.
- **Future extensibility preserved:** Because ADR-0009 packages each Kit as a self-contained OCI Kit Image + `kit.json`, adding support for external/third-party Kit repos (or splitting out a `dev-setup-kits` repo) later is clean once the Kit contract stabilizes.

## Remaining Future Question

1. **External/third-party Kit repos (future):** Once ADR-0009 stabilizes, should `dev-container` support consuming Kits from external git/OCI sources, and what `cosign` trust policy should apply?
