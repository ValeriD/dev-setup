Status: needs-triage
Type: task
Blocked by: none

# 01: Infisical host secrets setup and low-friction dev-setup integration

## Goal

Set up Infisical (cloud or self-hosted) as the host-side secret manager for Consuming Projects and design the glue so starting or onboarding a Dev Container requires minimal manual work while preserving strict secret isolation (`INV-3`).

## Scope & Questions to Resolve

1. **Hosting model:** Start with Infisical Cloud vs self-hosted Infisical (and how to keep switching painless via `--domain`).
2. **Project & Secret layout:**
   - One `dev-shared` Infisical project holding shared non-secret/shared vars (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, and optional read-only `DEV_SETUP_ADDONS_GITHUB_PAT` once ticket 12 lands).
   - One Infisical project per Consuming Project (`dev` environment) importing `dev-shared` via Secret Imports, plus project-specific secrets (`DEV_SETUP_GITHUB_PAT`, `CLOUDFLARE_API_TOKEN`, etc.).
3. **Zero-friction launch & `/dev-container` integration:**
   - Decide how a project declares its Infisical binding safely (e.g., `.infisical.json` containing non-secret `workspaceId`/`defaultEnvironment`, or a host-side wrapper/helper that runs `infisical run --env=dev -- ...`).
   - Check how `H up <dir>` in `skills/dev-container/` and VS Code ("Reopen in Container" launched via `infisical run -- code .`) should detect or wrap `infisical run` automatically without breaking users who don't use Infisical.
   - Document a one-time setup guide (or interactive wizard) for onboarding a new project into Infisical.
4. **Security boundary checks:**
   - Confirm `infisical` runs **strictly on the host** — zero Infisical CLI tokens, machine identities, or session files mounted into `dev`, `egress-proxy`, or `mcp-gateway`.
   - Confirm `infisical run` injects host env vars into Docker Compose so `egress-proxy` receives real Secrets while `dev` receives only `proxy-managed`.

## Acceptance Criteria

- [ ] Documented Infisical project/import convention (`dev-shared` + per-project `dev` env).
- [ ] Single-command container start flow (`infisical run` integrated or wrapped) requiring no manual `export` commands per project.
- [ ] Verified that no Infisical credentials or plaintext secret files ever enter `/workspace` or `dev`.
