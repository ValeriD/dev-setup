Status: closed
Type: grilling
Blocked by: none

# 09: Redesign Kits to be host-independent (Dockerfile / container-built or binary-delivered)

## Problem

Currently, Kits and Project extensions depend on the **host machine** to install, fetch, stage, and assemble them before container start:

- `skills/dev-container/scripts/assembler.mjs` and `installer/` require Node 24, `git`, and host filesystem staging to fetch skills/plugins/hooks into `.devcontainer/generated/` and copy local `devFeature` directories into `.devcontainer/features/<kit>/`.
- Kits currently use **three inconsistent delivery mechanisms**:
  1. Build-time `kits/<name>/install.sh` baked into `variants/node/Dockerfile` via `ARG AGENT_KITS` (`kits/claude`, `kits/codex`).
  2. Host-staged local Dev Container Features (`kits/cloudflare/feature/`).
  3. Parameterized sidecar images (`kits/playwright/kit.json`).
- Upgrading a Kit's tool version or switching Kits requires re-running host tooling and depends on what is installed on the host.

## Goal

Redesign Kits so they **do not depend on the host being able to install anything**:

- Each Kit should be built/delivered cleanly via a Dockerfile (e.g., OCI image / multi-stage `COPY --from=<kit-image>` / self-contained static binary / pre-built sidecar image) rather than host-side scripts.
- Changing a Kit version (e.g. Playwright, Cloudflare `wrangler`, Claude Code, Codex) should be a clean, reproducible version/digest bump with zero host dependency.
- Unify the 3 divergent Kit installation mechanisms into one coherent, predictable model.

## Questions to Grill / Decide

1. **Delivery primitive:** Should Kits be published OCI artifact/stage images (`COPY --from=ghcr.io/.../kit-cloudflare@sha256:...`), pre-built static binaries, Dev Container Features published to GHCR, or a hybrid (CLI Kits as `COPY --from` stages + Service Kits as sidecar images)?
2. **Where does composition happen?** If the host no longer runs `assembler.mjs` with Node/git, does a lightweight derived `.devcontainer/Dockerfile` (`FROM base` + `COPY --from=kit-a` + `COPY --from=kit-b`) or a containerized assembler image (`docker run ... assemble`) generate the Compose stack?
3. **Extensions (skills/plugins/hooks):** Should `renderHostExtensions` also run inside an ephemeral builder container (zero Node/git required on host) or bake into a project-layer image/volume?
4. **Version pinning & Renovate:** How does a project bump a single Kit's version (e.g. `wrangler` or `playwright`) without rebuilding unrelated Kits?
5. **Standardization:** What minimal interface contract makes a Kit easy to author, version, sign (`cosign`), and share across repos later?

## Comments

### Resolution (2026-12-17)

Grilling completed across Q1–Q13. Settled decisions recorded in:
- [docs/adr/0009-oci-overlay-kits-and-build-time-extensions.md](../../../docs/adr/0009-oci-overlay-kits-and-build-time-extensions.md)
- [.scratch/host-independent-kits/spec.md](../../host-independent-kits/spec.md)
