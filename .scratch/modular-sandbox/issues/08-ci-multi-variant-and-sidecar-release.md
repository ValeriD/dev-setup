Status: ready-for-agent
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

- Unit tests for `scripts/check-pins.sh`, `scripts/ci-changes.sh`, and `tests/renovate.test.mjs`.
