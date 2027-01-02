Status: resolved
Blocked by: none

# 12: Separate read-only GitHub PAT for private Agent Add-ons

## Problem

Today a single host variable (`DEV_SETUP_GITHUB_PAT`, overridable via `--pat-env-var`) is reused for two distinct jobs:

1. **Runtime project repository access (`egress-proxy`):** `git pull` / `git fetch` / `git push` inside the Dev Container, path-scoped by `egress-proxy` to the Consuming Project's `<owner>/<repo>` (`INV-4`).
2. **Build-time private Agent Add-on fetches (`addon-builder`):** When any entry in `addons.json` has `"private": true`, `docker-compose.yml` mounts the same `patEnvVar` as the BuildKit `git_pat` secret for `addon-builder`.

Because both reuse one token, a project that uses private skills/plugins cannot keep its runtime PAT strictly scoped to the single Consuming Project repository — and projects with no container `git push` need still have to supply a PAT under the repo-PAT variable name just to fetch private Add-ons.

## Options to Decide

### Option A: Separate read-only PAT for private Agent Add-ons (preferred for least privilege)
- Introduce a dedicated host variable (e.g. `DEV_SETUP_ADDONS_GITHUB_PAT`, overridable via `--addons-pat-env-var`) wired **only** to Compose `secrets.git_pat.environment` when `hasPrivateAddons` is true.
- Keep `DEV_SETUP_GITHUB_PAT` (`--pat-env-var`) strictly for the Consuming Project's own repository in `egress-proxy` (write access to one repo only).
- A single reusable read-only fine-grained PAT covering private skill repos can then be shared across all projects on the host, while each project's repo PAT stays isolated to that single repo (or omitted entirely).
- **Touchpoints:** `skills/dev-container/scripts/{manifests,kit-loader,assembler,compose-render,commands,status}.mjs`, `skills/dev-container/references/{onboard,addons,status}.md`, `README.md`, and Tier 1 tests (`assembler.test.mjs`, `status.test.mjs`).

### Option B: Keep a single PAT and document the combined scope
- Keep `patEnvVar` for both runtime `egress-proxy` and build-time `git_pat`.
- Document clearly in `README.md` and `/dev-container` (`addons.md` / `onboard.md`) that whenever a project includes `"private": true` Add-ons, its fine-grained PAT must grant read-only `Contents` access to those private Add-on repositories in addition to the Consuming Project repository.
- Zero schema/assembler changes, at the cost of coupling repo write tokens to shared private-skill read access.

## Acceptance Criteria (if Option A is chosen)

- [ ] `docker-compose.yml` maps `secrets.git_pat.environment` to `addonsPatEnvVar` (default `DEV_SETUP_ADDONS_GITHUB_PAT`, fallback behavior decided explicitly) only when `hasPrivateAddons` is true.
- [ ] `egress-proxy` continues to receive only `patEnvVar` (`DEV_SETUP_GITHUB_PAT`) and never receives the private Add-ons PAT.
- [ ] `status` reports whether the private Add-ons PAT is set on the host when `hasPrivateAddons` is true.
- [ ] Tier 1 tests cover both default and custom `--addons-pat-env-var` and verify `git_pat` is omitted when no private Add-ons exist.

## Comments

2026-12-22 Option A, built by `.scratch/one-command-setup/issues/03-separate-addons-pat.md`.
