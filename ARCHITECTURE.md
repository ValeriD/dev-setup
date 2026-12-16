# Architecture

What exists now, one row per module. The code is the detail; this page says where to look and which rules aren't obvious from the code. Reading rules: `docs/agents/architecture.md`. Terms: `CONTEXT.md`.

## How the pieces fit

```
extensions/base.json ─┐
kits/{claude,codex}/  ├─ image build ─► ghcr.io/valerid/dev-setup/node ◄──┐
variants/node/        │   (no installer/ in image; AGENT_KITS selectable)  ├─ Template (templates/node/)
base/                 ┘                                                    │
egress-proxy/ ────────── image build ─► ghcr.io/valerid/dev-setup/egress-proxy ◄┘
                                                                          │
                                                                          ▼
                               Consuming Project: .devcontainer/docker-compose.yml (rootless dev on
                               --internal sandbox-net + egress-proxy bridging to egress-net) +
                               extensions.json + host-rendered generated/ (mounted :ro)

mcp-gateway/  ────────── standalone sidecar image & runtime (not yet wired into templates/node/ or CI)
skills/dev-container/ (host, imports installer/) ─► renders .devcontainer/ and generated/, reads this repo and the image
```

Dependency direction: the Template references the image, never the reverse. The skill imports the installer library; the installer and image never know about the skill. `base/`, `kits/`, and `variants/` never depend on `installer/`. Tests depend on everything.

## Node devcontainer

| Module | Where | Owns | Rules that aren't obvious |
|---|---|---|---|
| Base material | `base/` | Universal OS hardening and root-owned system files: `git`/`ca-certificates`/`curl` packages, host-credential scrubbing (`vscode/`), read-only git proxy routing (`git/`), missing-secret warning (`mcp/`), `post-start.sh`, `install.sh` | `base/` owns zero Agent binaries, yolo wrappers, policies, or login directories (extracted to `kits/`). `base/install.sh` is POSIX sh with zero Node/`pnpm` requirement: it copies Base scripts, Base+Variant manifests (`/opt/dev-setup/manifests/`), and strips all setuid/setgid bits across the root filesystem (runs after Agent Kits). `git/gitconfig` rewrites `https://github.com/` to `http://egress-proxy:8080/github/` with no credential helper, so `dev` holds zero real PATs. `post-start.sh` runs as `node` (zero root start-up step, zero `dnsmasq`/`nftables`). |
| Agent Kits | `kits/claude/`, `kits/codex/` | Selectable Agent capability bundles: `kit.json` (pinned version, login volume, LLM egress domains), POSIX `install.sh`, yolo wrapper (`bin/claude-yolo`, `bin/codex-yolo`), and policy template (`managed-settings.json`, `config.toml`) | Composed at image build time via `ARG AGENT_KITS="claude codex"` in `variants/node/Dockerfile` and on the host via `render-extensions --agent-kits <list>`. Selecting `claude` alone installs no Codex binary/wrapper/config and excludes `openai.com`/`chatgpt.com` from `egress-proxy.json`. |
| Egress Proxy | `egress-proxy/` (`config.go`, `sni.go`, `proxy.go`, `main.go`, `Dockerfile`) | Standalone Go L7 HTTPS `CONNECT` allowlist (`:3128`) and path-scoped Named Secret injection listener (`:8080`, `/healthz`) | Zero external Go deps; distroless nonroot image. Peeks TLS `ClientHello` SNI before dialling upstream and rejects port 80, raw IPs, and SNI mismatches. Strips incoming auth and injects real Named Secrets from its own env (ADR 0006). |
| MCP Gateway | `mcp-gateway/` (`config.mjs`, `install.mjs`, `bridge.mjs`, `server.mjs`, `Dockerfile`, `test/gateway.test.mjs`) | Optional isolated sidecar running pinned npm stdio MCP servers and bridging them over internal HTTP/SSE (`:8090/mcp/<name>`, `/healthz`) | Zero external npm deps; digest-pinned `node:24-bookworm-slim` running as non-root `node` with `cap_drop: [ALL]`, `no-new-privileges`, and ADR-0001 `pnpm` policy. Holds zero real secrets and has no mount of `~/.claude`, `~/.codex`, or `/workspace`; omitted when no stdio MCP servers are declared (ADR 0007). |
| Extension installer | `installer/` (`src/index.mjs`, `src/install.mjs`, `src/claude.mjs`, `src/mcp.mjs`, `src/cli.mjs`), schema `installer/extensions.schema.json`, layers `extensions/base.json`, `variants/node/extensions.json` | Host-side library: validates Extension Manifests, fetches by exact SHA, merges layers (plus selected Kit `extraEgress`), and renders `.devcontainer/generated/` (`renderHostExtensions`: skills, Claude plugins/marketplaces/hooks, `managed-settings.json`, `managed-mcp.json`, Codex `config.toml`, `egress-proxy.json`, `mcp-gateway.json`, `secrets`) | Runs exclusively on the host (never copied into container images; `/opt/dev-setup/installer` is removed). `extensions/base.json` contains universal Base egress domains only (no Anthropic/OpenAI domains). Emits container-side paths (`/opt/dev-setup/{marketplaces,hooks}/host/...`) in `managed-settings.json`, gateway HTTP URLs (`http://mcp-gateway:8090/mcp/<name>`) for stdio MCPs (ADR 0007), and normalizes permissions to `0644`/`0755` for non-root read-only bind mounts. Omits `managed-mcp.json` (ADR 0004) and `mcp-gateway.json` (ADR 0007) when no MCPs exist. Writes secret names only, never values. |
| Node Variant | `variants/node/` | `Dockerfile` (pins base digest, `pnpm`, and Agent Kit versions; composes selected `AGENT_KITS` via `kits/<kit>/install.sh`) and the build-time `devcontainer.json` that becomes image metadata | Runs as `node` with zero added capabilities (`containerUser: node`, `no-new-privileges`) and zero `/opt/dev-setup/installer`. `AGENT_KITS` defaults to `"claude codex"` for compatibility and can be narrowed (e.g. `AGENT_KITS=claude`). `GIT_CONFIG_GLOBAL=/etc/dev-setup/gitconfig` is baked into both Dockerfile `ENV` and image metadata. Keeps `/opt/dev-setup/manifests/{base,node}.json` for host `image-layers.mjs`. pnpm policy: ADR 0001. |
| Node Template | `templates/node/` | 2-container Compose stack (`docker-compose.yml`, `devcontainer.json`, `extensions.json`, starter `generated/` tree) | `dev` sits exclusively on `--internal` `sandbox-net` (`cap_drop: [ALL]`, `no-new-privileges`, limits, 4 RO workspace overlays, 5 RO extension mounts from `./generated/`, `DEV_SETUP_GITHUB_PAT=proxy-managed`); real PAT is expanded from host env into `egress-proxy` only. Starter `generated/` files keep a fresh template bootable with zero extensions; `render-template` and `render-extensions` normalize `generated/` to `0755`/`0644`. |
| Acceptance & smoke tests | `tests/` (`agent-kits.test.mjs`, `agent-kits-smoke.test.mjs`, `compose-template.test.mjs`, `compose-smoke.test.mjs`, `mcp-gateway-smoke.test.mjs`, `host-extensions-smoke.test.mjs`, `lib.mjs`, `global-setup.mjs`, one file per area) | Tier 1 contract tests (`agent-kits.test.mjs`, `compose-template.test.mjs`, `pins.test.mjs`, `renovate.test.mjs`), Tier 2/3 scoped Compose smoke tests (`agent-kits-smoke.test.mjs` proving Claude-only Kit isolation; `compose-smoke.test.mjs` proving INV-1..INV-6 & INV-9; `mcp-gateway-smoke.test.mjs` proving INV-1/3/5/6/7; `host-extensions-smoke.test.mjs` proving host-rendered RO extensions with zero `/opt/dev-setup/installer`), and legacy acceptance tests | Follow `docs/agents/testing.md`: never run full `npm test` during scoped work. Teardown removes only what the run created; no prune, ever (`cleanup.test.mjs` proves it). The `@devcontainers/cli` pin lives in `tests/lib.mjs` and must match `ci.yml` and the skill (ci-efficiency 08). |
| CI/release | `.github/workflows/ci.yml`, `scripts/check-pins.mjs`, `renovate.json` | The `changes` job picks which jobs run. The image is built and tested once, then that same image is published, signed and attested. The Template is published after it. | The job that runs tests never gets `id-token` or registry write access. After the Template publish, a guard fails the run unless `node:latest` is still the image. Every `uses:` needs a full SHA and every base image a digest. |

Egress Proxy & secret injection: ADR 0006 (supersedes ADR 0002). Isolated MCP Gateway: ADR 0007. VS Code trade-offs: ADR 0003.

## dev-container host skill

| Module | Where | Owns | Rules that aren't obvious |
|---|---|---|---|
| Skill prompt | `skills/dev-container/SKILL.md`, `references/<operation>.md` | The conversation: routing, confirmations, guardrails | No commits. Secret values are never asked for, read or written. A digest is written only after `verify-image` passes. `docs/agents/` and `.scratch/` are left alone. |
| Skill helper | `skills/dev-container/scripts/` (`dev-container.mjs`, `commands.mjs`, `manifests.mjs`, `image-layers.mjs`, `inspect.mjs`, `status.mjs`) | All exact steps, as a JSON CLI (`--help` lists them): detecting the Variant, rendering the Template, rendering host extensions (`render-extensions`), validating, verifying the image, planning a removal, inspecting an extension, reporting status | Plans and `inspect` are read-only. Only `render-template`, `render-extensions`, and the lockfile commands write project files. The image layers are read from the image with `docker create` and `docker cp`, never by starting or pulling it. `verify-image` accepts only `ci.yml` on `main` and fails closed. |
| Variant metadata | `variants/<name>/variant.json` | Description and the files that identify a project's toolchain | |
| Presets | `presets/<name>.json` | Named sets of Agent Extensions, copied into a project with a `preset` tag | Copied, not referenced (ADR 0005). None exist yet; format in `presets/README.md`. |
