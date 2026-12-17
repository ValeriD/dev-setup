Status: closed
Blocked by: 01

# 02: Compose Template (`dev` + `egress-proxy`) and drop root/firewall from `dev`

## Goal

Switch `templates/node/` to a 2-container Docker Compose setup (`dev` on `--internal` `sandbox-net`, `egress-proxy` bridging to `egress-net`), route GitHub git operations through `egress-proxy:8080/github`, and remove root startup, `NET_ADMIN`/`NET_RAW`/`DAC_READ_SEARCH`, `dnsmasq`, and `nftables` from `base/` and `variants/node/` (ADR-0006).

## Requirements

1. **`templates/node/.devcontainer/docker-compose.yml` & `devcontainer.json`:**
   - `sandbox-net` with `internal: true`; `egress-net` attached only to `egress-proxy`.
   - `dev` runs with `user: node`, `cap_drop: [ALL]`, `no-new-privileges:true`, `mem_limit: 8g`, `pids_limit: 2048`, `HTTPS_PROXY`/`HTTP_PROXY` pointing at `egress-proxy:3128`, `DEV_SETUP_GITHUB_PAT=proxy-managed`, and the 4 read-only bind mounts.
   - Real `DEV_SETUP_GITHUB_PAT` passed exclusively to `egress-proxy`.
2. **Git routing via `egress-proxy`:**
   - Update `base/git/gitconfig` to rewrite `https://github.com/` to `http://egress-proxy:8080/github/` (or configured repo route) so `git push/fetch` works with zero real PAT in `dev`.
3. **Strip root firewall from `base/` and `variants/node/`:**
   - Remove `dnsmasq-base`, `nftables`, `base/egress/*`, `variants/node/.devcontainer/features/egress/`, and `containerUser: root` / `capAdd` from `variants/node/devcontainer.json`.
   - Keep `base/post-start.sh` running `dev-setup-scrub.sh` (plus health check against `egress-proxy` if needed).

## Verification

- [x] Acceptance tests prove INV-1 (no direct internet/IPv6/raw IP from `dev`), INV-2 (SNI mismatch & port 80 blocked), INV-3 (`DEV_SETUP_GITHUB_PAT` is `proxy-managed` inside `dev`), INV-4 (git works for configured repo, Gist/foreign repo returns 403), INV-5 (zero root caps in `dev`), INV-6 (no Docker socket), and INV-9 (4 RO overlays intact).

## Comments

### Resolution (2026-12-16)

- **Built & committed:** Switched `templates/node/` to a 2-container Compose sandbox (`docker-compose.yml`, `devcontainer.json`, `generated/egress-proxy.json`, `devcontainer-template.json`), routed GitHub HTTPS through `http://egress-proxy:8080/github/` in `base/git/gitconfig`, removed `base/bin/git-credential-dev-setup`, `base/egress/*`, `variants/node/.devcontainer/features/egress/`, `dnsmasq-base`, `nftables`, and root `containerUser`/`capAdd`, updated `skills/dev-container/scripts/` (`manifests.mjs`, `commands.mjs`, `image-layers.mjs`) to support Compose `devcontainer.json` and `0644` permissions on `generated/` configs for distroless nonroot, added Tier 1 (`tests/compose-template.test.mjs`) and Tier 2/3 (`tests/compose-smoke.test.mjs`) tests, and reconciled `ARCHITECTURE.md`. Commits: `3a373f5`, `fffea67` on `arch/modular-sandbox`.
- **Verification:**
  - Tier 1: `tests/compose-template.test.mjs`, `skills/dev-container/scripts/test/helper.test.mjs`, `tests/pins.test.mjs`, `tests/renovate.test.mjs` (41/41 pass), `node scripts/check-pins.mjs` (ok), `go -C egress-proxy test ./...` (pass).
  - Tier 2/3: `tests/compose-smoke.test.mjs` booted one shared Compose stack (`egress-proxy` + `dev` on `--internal` `sandbox-net`) and passed 7/7 checks (INV-1, INV-2, INV-3, INV-4, INV-5, INV-6, INV-9).
- **What was skipped / deferred:** Full legacy `npm test` acceptance suite (`tests/acceptance.test.mjs`, `tests/credentials.test.mjs`, `tests/lib.mjs`) was not run or migrated per `docs/agents/testing.md` Rule 3; migrating the full `devcontainer up` acceptance suite spans Tickets 02–04 and 08.
- **Review findings disposition:**
  - *Standards — duplicated `dockerComposeFile` extraction (`commands.mjs`/`manifests.mjs`):* **Fixed** (`fffea67`, extracted `composeFiles()`).
  - *Standards — `GIT_AUTHOR_*`/`GIT_COMMITTER_*` in both `docker-compose.yml` and `devcontainer.json`:* **Fixed** (`fffea67`, documented intentional presence for both `docker compose` and `devcontainer exec` and preserved `helper.test.mjs` `remoteEnv` seam).
  - *Standards — overlapping `render-template`/`validate` plumbing & deleted-file checks in `tests/compose-template.test.mjs`:* **Fixed** (`fffea67`, trimmed overlap and asserted per-service secret isolation).
  - *Design — legacy acceptance suite not updated / `compose-smoke.test.mjs` uses `docker compose up` instead of `devcontainer up`:* **Declined** for Ticket 02 per `docs/agents/testing.md` Rule 3 (scoped Compose smoke test) and multi-ticket migration across Tickets 02–04/08.
  - *Design — `validate` does not enforce digest-pinning on `egress-proxy`:* **Declined** for Ticket 02 (`egress-proxy` is not yet published/rewritten by CI until Ticket 08 and existing skill tests invoke `render-template` with only `--image`; Ticket 06/08 will add sidecar digest pinning).
  - *Design — `ARCHITECTURE.md` still described runtime start-mode Project-layer install:* **Fixed** (`fffea67`, reconciled Extension installer row).
  - *Spec — INV-2 SNI mismatch probe could pass on false positives:* **Fixed** (`fffea67`, asserted `HTTP/1.1 200` on `CONNECT` and distinct exit code `42` on TLS abort).
  - *Spec — INV-4 upstream forwarding & unescaped `githubRepo` regex:* **Fixed** (`fffea67`, added upstream GitHub response verification in `compose-smoke.test.mjs` complementing Tier 1 Basic-auth injection tests in `egress-proxy/proxy_test.go`, and clarified regex-escaped `<owner>/<repo>` in `devcontainer-template.json`).
  - *Spec — `skills/dev-container/scripts/` and `ARCHITECTURE.md` scope creep:* **Declined** (`ARCHITECTURE.md` reconciliation is required by Step 4; skill updates were required so `render-template`/`validate` work with Compose and distroless nonroot `0644` config permissions).
