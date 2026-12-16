Status: ready-for-agent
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

- Acceptance tests prove INV-1 (no direct internet/IPv6/raw IP from `dev`), INV-2 (SNI mismatch & port 80 blocked), INV-3 (`DEV_SETUP_GITHUB_PAT` is `proxy-managed` inside `dev`), INV-4 (git works for configured repo, Gist/foreign repo returns 403), INV-5 (zero root caps in `dev`), INV-6 (no Docker socket), and INV-9 (4 RO overlays intact).
