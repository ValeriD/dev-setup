Status: ready-for-agent
Blocked by: 03, 04, 05

# 06: CI multi-arch Kit & `extension-builder` publishing, Renovate, and Tier 3 E2E smoke

**Spec:** [spec.md](../spec.md) (Sections 2, 7)
**Design:** [design.md](../design.md) (Sections 6, 7)

## Goal

Wire multi-arch (`linux/amd64`, `linux/arm64`) `cosign`-signed publishing for overlay Kits and `extension-builder` into CI, extend pin checks and Renovate tracking, update `ARCHITECTURE.md`, and verify the full ADR-0009 stack end-to-end in Tier 3 smoke tests.

## Requirements

1. **`scripts/ci-changes.sh`:**
   - Dynamically discover overlay Kits (`kits/*/Dockerfile`, skipping `kits/_*`) and `extension-builder/Dockerfile`.
   - Emit `test_kits`, `publish_kits`, `has_publish_kits`, and `publish_extension_builder` outputs.
   - Ensure changing a single `kits/<name>/*` does not trigger unnecessary full Variant rebuilds.
2. **`.github/workflows/ci.yml`:**
   - Add `build-kits` / `publish-kits` matrix jobs: multi-arch build (`linux/amd64`, `linux/arm64`), run `scripts/check-kit-overlay.sh`, publish to `ghcr.io/valerid/dev-setup/kits/<name>:<version>`, sign with keyless `cosign` (`--certificate-identity-regexp` pinned to `ci.yml@refs/heads/main`), and attest SBOM + SLSA provenance.
   - Add `publish-extension-builder` job (multi-arch + keyless `cosign` sign + attest).
3. **Pins & Renovate (`scripts/check-pins.sh`, `renovate.json`):**
   - Check digest pins across `kits/*/Dockerfile` and `extension-builder/Dockerfile`.
   - Track `kits/*/Dockerfile`, `extension-builder/Dockerfile`, and Kit overlay digests in `kits/*/kit.json`.
4. **Tier 3 E2E smoke tests & docs:**
   - Update `tests/agent-kits-smoke.test.mjs`, `tests/reference-kits-smoke.test.mjs`, `tests/host-extensions-smoke.test.mjs`, and `tests/compose-smoke.test.mjs` for the ADR-0009 layout: prove a fresh build+boot with Docker only (zero host Node/`git`), Claude-only isolation (`openai.com` blocked, zero `codex`), Cloudflare Bearer injection + `GET /status` missing-secret warning, Playwright WS connectivity, private-repo BuildKit `git_pat` fetch with zero leakage, and all `INV-1`–`INV-9`.
   - Update `ARCHITECTURE.md` rows to reflect the implemented ADR-0009 architecture.

## Verification

- [ ] Tier 1: `tests/ci-changes.test.mjs`, `tests/pins.test.mjs`, `tests/renovate.test.mjs`, and `npm run test:unit` pass.
- [ ] Tier 3: Scoped Compose smoke suites (`compose-smoke`, `agent-kits-smoke`, `reference-kits-smoke`, `host-extensions-smoke`) pass with all `INV-1`–`INV-9` green and clean teardown (`tests/cleanup.test.mjs`).
