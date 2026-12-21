Status: needs-triage
Type: research
Blocked by: none

# 01: Make `dev-setups` forkable and extensible as an open-source project

## Goal

Identify and remove all single-owner assumptions so anyone can fork `dev-setups` (or consume upstream images + add their own Kits/Toolchains/Presets) cleanly without breaking builds, Kit validation, or signature verification.

## Known Hardcoded Assumptions to Audit & Design Around

1. **Registry & Kit Image references:**
   - `skills/dev-container/scripts/kit-loader.mjs` (`OVERLAY_REF_RE`) hardcodes `ghcr.io/valerid/dev-setup/kits/<name>:<version>@sha256:...`.
   - `core/images.json`, `catalog/toolchains/*/toolchain.json`, `catalog/kits/*/kit.json`, and `catalog/kits/_template/*/kit.json` hardcode `ghcr.io/valerid/dev-setup/...`.
   - Design a single repo/registry config (e.g., deriving from `GITHUB_REPOSITORY` in CI and a root config file in the repo) so a fork publishes to `ghcr.io/<fork-owner>/<fork-repo>/...` automatically.
2. **Cosign signing & provenance trust policy (`verify-image`):**
   - `skills/dev-container/scripts/docker.mjs` (`verify-image`) pins `--certificate-identity-regexp` to `ValeriD/dev-setup` `release.yml@refs/heads/main`.
   - Decide how forks configure their own trusted repo/workflow identity — and how a user who consumes **upstream** Toolchains/core images while adding **their own custom Kits** verifies mixed-origin images without weakening fail-closed verification.
3. **Container / Toolchain extensibility & base images:**
   - Audit which container base images, OCI labels (`org.opencontainers.image.source`, `io.github.valerid.dev-setup.*`), and runtime conventions (`node` user vs generic non-root user across Python/Go/Rust Toolchains) forks can reuse or extend.
   - Decide whether forks must rebuild `core/` images (`egress-proxy`, `mcp-gateway`, `addon-builder`) or can pin upstream signed core images while publishing only their own custom Kits/Toolchains.
4. **Schema `$id`, Renovate, and Presets:**
   - Update hardcoded `raw.githubusercontent.com/ValeriD/dev-setup/...` `$id`/`$schema` refs and personal preset repos (e.g. `ValeriD/skills` in `catalog/presets/engineering-workflow.json`).
   - Document fork bootstrap steps (GHCR package visibility, Renovate config, `LICENSE`, `CONTRIBUTING.md`, first `release.yml` run).

## Key Questions to Decide

1. **Fork-everything vs Upstream-core + Custom-Kits:** Should the primary extension model be "fork the repo and publish everything under your GHCR org", or "consume official signed `core/` + Toolchains and point `dev-container` at a separate custom Kits directory/repo" (connecting to Ticket 11 Q1)?
2. **Multi-origin `cosign` trust policy:** What minimal declarative trust config lets a Consuming Project trust official `dev-setups` images plus one organization's custom Kits without disabling verification?
3. **License & governance:** Pick an open-source license and separate personal Presets/notes (`.scratch/`, personal skill repos) from public catalog defaults.
