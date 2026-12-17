Status: closed
Blocked by: 01, 02, 03

# 08: POSIX CI scripts, multi-image release matrix, and Renovate coverage

## Goal

Eliminate single-variant hardcoding in CI/Renovate and migrate build/CI glue scripts to POSIX `sh`.

## Requirements

1. **POSIX shell scripts:**
   - Replace `scripts/check-pins.mjs` with `scripts/check-pins.sh` (auto-discovering `.github/workflows/*.y*ml`, `variants/*/Dockerfile`, `egress-proxy/Dockerfile`, `mcp-gateway/Dockerfile`).
   - Extract `scripts/ci-changes.sh` (including `.dockerignore`, `egress-proxy/`, `mcp-gateway/`, `kits/`, and per-Variant detection) with unit tests.
2. **Matrix-driven `.github/workflows/ci.yml`:**
   - Build, test, sign (`cosign`), and attest (SBOM + SLSA provenance) each changed Variant and sidecar image (`egress-proxy`, `mcp-gateway`).
   - Tighten all `cosign verify` steps to `^https://github\.com/${REPO}/\.github/workflows/ci\.yml@refs/heads/main$`.
   - Stage only the changed Variant's Template before calling `devcontainers/action`.
3. **Renovate (`renovate.json`):**
   - Generalize Dockerfile regex managers to `variants/*/Dockerfile`, add `presets/*.json` to the `git-refs` manager, and track `egress-proxy` / `mcp-gateway` base images.

## Verification

- [x] Unit tests for `scripts/check-pins.sh`, `scripts/ci-changes.sh`, and `tests/renovate.test.mjs`.

## Comments

### Resolution (2026-12-17)

- **Built & committed:** Replaced `scripts/check-pins.mjs` with POSIX `scripts/check-pins.sh`, added POSIX `scripts/ci-changes.sh`, updated `.github/workflows/ci.yml` to matrix-driven multi-Variant + sidecar release with strict `cosign verify` (`ci.yml@refs/heads/main`) and isolated Template staging, generalized `renovate.json`, reconciled `ARCHITECTURE.md`, and added `tests/ci-changes.test.mjs` (`ba51f58` + review fixes commit).
- **Verified (Tier 1, zero Docker):** `sh -n scripts/*.sh`, `sh scripts/check-pins.sh` (`pins ok (4 files)`), and `node --test tests/pins.test.mjs tests/ci-changes.test.mjs tests/renovate.test.mjs tests/agent-kits.test.mjs tests/reference-kits.test.mjs tests/compose-template.test.mjs` (**32/32 pass** in 1s). Live GitHub Actions workflow execution will run on push.
- **3-axis review dispositions (fixed point `83214ab`):**
  - *Design #1 + Spec (c)(2) (`egress-proxy/*` push didn't trigger `template` republish) + Standards (b)(2) (duplicated sidecar case arms):* **Fixed** — collapsed sidecar case arm and set `all_tpl=true` when `egress-proxy/*` changes; updated `tests/ci-changes.test.mjs`.
  - *Design validation note (remaining Tier 1 contract suites not in `pins` job):* **Fixed** — added `agent-kits.test.mjs`, `reference-kits.test.mjs`, and `compose-template.test.mjs` to `pins`.
  - *Standards (c)(1–2) (redundant `FROM` loop in `renovate.test.mjs`; live-repo `['node']` coupling in `ci-changes.test.mjs`):* **Fixed** — kept `docker:pinDigests` check only, parameterized `ci-changes.test.mjs` with `withVariants`, and kept one default-discovery assertion.
  - *Spec (b)(1–3) (extra Tier 1 suites in `pins`, `egressProxyImage` pinning in `template`, `pnpm` ARG tracking in `mcp-gateway/Dockerfile`):* **Declined** — required to keep modular-sandbox tests and sidecar pins in sync.
  - *Spec (c)(1) (rebuilding sidecar in `publish-sidecars`):* **Declined** — `publish-sidecars` runs only after `pins` (Go + `mcp-gateway` unit suites) and `acceptance` succeed; avoids cross-matrix artifact coupling.
  - *Standards (b)(1) (YAML duplication between `publish` and `publish-sidecars`):* **Declined** — keeps all pinned third-party Action SHAs inline and auditable by `check-pins.sh` and Renovate.
