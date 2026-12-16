# Spec: Modular Multi-Container Sandbox (Egress Proxy, MCP Gateway, Composable Kits)

## Goal

Replace the single-container, root-firewall devcontainer model with a modular, defense-in-depth Compose sandbox where:

1. **Zero real secrets live inside the dev container** — real credentials are held exclusively by an **Egress Proxy** sidecar and injected only on approved host and path rules (ADR-0006).
2. **Zero root privileges exist in the dev container** — the dev container runs on an `--internal` **Sandbox Network** with `--cap-drop=ALL`, `no-new-privileges`, and no root start-up step (ADR-0006).
3. **Stdio MCP servers are isolated from Agents, login volumes, and `/workspace`** inside an optional **MCP Gateway** sidecar, freeing non-Node Variants from shipping Node/pnpm (ADR-0007).
4. **Projects compose only the capabilities they need via Kits** (e.g. `playwright`, `cloudflare`, `postgres`) without bloating the dev container or duplicating Variant Dockerfiles (ADR-0008).

## Security Invariants (Non-Negotiable)

| ID | Invariant | Verification |
|---|---|---|
| **INV-1** | **No direct internet from `dev`, `mcp-gateway`, or Kit sidecars.** All sit exclusively on `sandbox-net` (`internal: true`); only `egress-proxy` bridges to `egress-net`. | Direct IPv4/IPv6 connect, raw DNS, and non-proxy HTTPS from `dev` fail with network unreachable. |
| **INV-2** | **L7 SNI / Host allowlisting only (no port 80, no shared-CDN SNI bypass).** | `CONNECT` to an allowlisted CDN IP with a foreign SNI/Host header is rejected by `egress-proxy`; plaintext port 80 is rejected. |
| **INV-3** | **Zero real Named Secrets in `dev` or `mcp-gateway` env.** | `env` in `dev` and `mcp-gateway` contains only placeholder values (`proxy-managed`); real secret values exist only in `egress-proxy`. |
| **INV-4** | **Path-scoped credential injection for GitHub.** | `git push/pull` succeeds for the project's configured `<owner>/<repo>.git`; requests to GitHub Gists or other repositories with the injected PAT are rejected (403) by `egress-proxy`. |
| **INV-5** | **Zero root capabilities in `dev`, even at boot.** | `dev` runs with `--cap-drop=ALL`, `no-new-privileges`, `user: dev` (or `node`), no `NET_ADMIN`/`NET_RAW`/`DAC_READ_SEARCH`, no setuid binaries, no `sudo`. |
| **INV-6** | **No host Docker socket in any container.** | `/var/run/docker.sock` is never mounted into `dev`, `egress-proxy`, `mcp-gateway`, or any Kit sidecar. |
| **INV-7** | **Stdio MCP isolation.** | `mcp-gateway` has no access to `~/.claude`, `~/.codex`, or `/workspace` (unless a Kit explicitly opts into a read-only mount), and routes outbound calls through `egress-proxy`. |
| **INV-8** | **Fail closed on misconfiguration.** | Invalid manifest, invalid Kit, missing/invalid proxy config, or proxy start failure prevents `dev` from becoming ready. |
| **INV-9** | **Immutable sandbox files preserved.** | `.git/hooks`, `.git/config`, `.devcontainer`, and `.vscode` remain read-only bind mounts in `dev`. |

## User Experience & Customization (Kits)

1. **Selecting Kits:** A Consuming Project declares its Variant and Kits (e.g., `node` + `playwright`, `cloudflare`) via `/dev-container` on the host.
2. **Reference Kit 1 — `playwright`:**
   - Runs pinned `mcr.microsoft.com/playwright` browser server as a sidecar on `sandbox-net` (zero Chromium binaries in `dev`).
   - Sets `PW_TEST_CONNECT_WS_ENDPOINT=ws://playwright:3000/` in `dev` so `pnpm exec playwright test` works directly from the CLI.
   - Wires the Playwright MCP server into `mcp-gateway` connected to `ws://playwright:3000/`.
   - Takes a pinned `version` parameter matching the project's `@playwright/test` version.
3. **Reference Kit 2 — `cloudflare`:**
   - Installs pinned `wrangler` CLI into `dev`.
   - Adds `api.cloudflare.com` to `egress-proxy` allowlist and injects `CLOUDFLARE_API_TOKEN` exclusively on `https://api.cloudflare.com/*`.
   - Wires the Cloudflare MCP server into `mcp-gateway` and adds Cloudflare skills.
4. **Adding / Removing a Kit:** Adding or removing a Kit produces a single, explicit, reviewable diff in `.devcontainer/` (compose file, proxy config, extensions manifest) and removes all of that Kit's egress domains, secret rules, sidecars, and extensions cleanly.
5. **Existing Protections Retained:**
   - ADR-0001: Hardened `pnpm` policy in Node Variant.
   - ADR-0003: VS Code host settings + `dev-setup-scrub.sh` bridge scrubbing (with CLI-only documented as high-assurance mode).
   - ADR-0004: Unified Pinned Ref Extension Manifest, exclusive managed settings, no secret values committed to git.
   - ADR-0005: Presets remain copyable sets of Agent Extensions.

## Non-Goals

- Running one container per individual MCP server (single shared `mcp-gateway` is sufficient).
- Fighting VS Code Server internals beyond ADR-0003 host settings and socket scrubbing.
- Blocking host-side execution if the user manually runs untrusted project scripts outside the container.
- Supporting host Docker socket passthrough (if Docker-in-Docker is ever needed, it will be a separate rootless DinD Kit).

## Acceptance Criteria

1. A Consuming Project with Variant `node` starts via `devcontainer up` using Compose (`dev` + `egress-proxy`) and passes all INV-1 through INV-9 checks.
2. `git push`/`fetch` works against the configured repo via `egress-proxy` while `DEV_SETUP_GITHUB_PAT` inside `dev` is `proxy-managed` and Gist/foreign-repo requests are blocked.
3. Enabling `kits/playwright` allows `pnpm exec playwright test` to pass from `dev` CLI with zero Chromium installed in `dev`.
4. Enabling `kits/cloudflare` makes `wrangler` and Cloudflare MCP work with `CLOUDFLARE_API_TOKEN` present only in `egress-proxy`.
5. A non-Node Variant (e.g. `python`) can run npm-based stdio MCP servers via `mcp-gateway` with zero Node/pnpm installed in `dev`.
