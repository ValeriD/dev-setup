# Architecture

What exists now, one row per module. The code is the detail; this page says where to look and which rules aren't obvious from the code. Reading rules: `docs/agents/architecture.md`. Terms: `CONTEXT.md`.

## How the pieces fit

```
extensions/base.json ─┐
variants/node/        ├─ image build ─► ghcr.io/valerid/dev-setup/node ◄──┐
installer/  ──────────┘   (Base + Variant layers baked in)                ├─ Template (templates/node/)
egress-proxy/ ────────── image build ─► ghcr.io/valerid/dev-setup/egress-proxy ◄┘
                                                                          │
                                                                          ▼
                               Consuming Project: .devcontainer/docker-compose.yml (rootless dev on
                               --internal sandbox-net + egress-proxy bridging to egress-net) +
                               generated/egress-proxy.json + extensions.json

skills/dev-container/ (host) ─► writes a project's .devcontainer/, reads this repo and the image
```

Dependency direction: the Template references the image, never the reverse. The skill imports the installer library; the installer and image never know about the skill. Tests depend on everything.

## Node devcontainer

| Module | Where | Owns | Rules that aren't obvious |
|---|---|---|---|
| Base material | `base/` | Files copied to root-owned system paths: Agent policy (`claude/`, `codex/`), yolo wrappers, host-credential scrubbing (`vscode/`), read-only git proxy routing (`git/`), missing-secret warning (`mcp/`), `post-start.sh` | `git/gitconfig` rewrites `https://github.com/` to `http://egress-proxy:8080/github/` with no credential helper, so `dev` holds zero real PATs. `post-start.sh` runs as `node` (zero root start-up step, zero `dnsmasq`/`nftables`). |
| Egress Proxy | `egress-proxy/` (`config.go`, `sni.go`, `proxy.go`, `main.go`, `Dockerfile`) | Standalone Go L7 HTTPS `CONNECT` allowlist (`:3128`) and path-scoped Named Secret injection listener (`:8080`, `/healthz`) | Zero external Go deps; distroless nonroot image. Peeks TLS `ClientHello` SNI before dialling upstream and rejects port 80, raw IPs, and SNI mismatches. Strips incoming auth and injects real Named Secrets from its own env (ADR 0006). |
| Extension installer | `installer/` (`src/index.mjs`, `src/cli.mjs`), schema `installer/extensions.schema.json`, layers `extensions/base.json`, `variants/node/extensions.json` | Validates Extension Manifests, fetches by exact SHA, merges layers, installs skills, Claude plugins and hooks, and MCP servers, and writes the egress allowlist and the secret-name list | Build mode installs the Base and Variant layers into the image. Start mode remains in `installer/` (unit-tested in `installer/test/`) but is no longer invoked at boot after root `base/egress/start.sh` was removed (ADR 0006). It writes secret names only, never values (ADR 0004). Codex plugins and hooks are unsupported. |
| Node Variant | `variants/node/` | `Dockerfile` (the only place that pins the base digest, pnpm, Claude Code and Codex) and the build-time `devcontainer.json` that becomes image metadata | Runs as `node` with zero added capabilities (`containerUser: node`, `no-new-privileges`). `GIT_CONFIG_GLOBAL=/etc/dev-setup/gitconfig` is baked into both Dockerfile `ENV` and image metadata. pnpm policy: ADR 0001. |
| Node Template | `templates/node/` | 2-container Compose stack (`docker-compose.yml`, `devcontainer.json`, starter `generated/egress-proxy.json`, `extensions.json`) | `dev` sits exclusively on `--internal` `sandbox-net` (`cap_drop: [ALL]`, `no-new-privileges`, limits, 4 RO overlays, `DEV_SETUP_GITHUB_PAT=proxy-managed`); real PAT is expanded from host env into `egress-proxy` only. `render-template` writes `generated/` files mode `0644` for distroless nonroot. |
| Acceptance & smoke tests | `tests/` (`compose-template.test.mjs`, `compose-smoke.test.mjs`, `lib.mjs`, `global-setup.mjs`, one file per area) | Tier 1 contract tests (`compose-template.test.mjs`, `pins.test.mjs`, `renovate.test.mjs`), Tier 2/3 scoped Compose smoke test (`compose-smoke.test.mjs` proving INV-1..INV-6 & INV-9), and legacy acceptance tests | Follow `docs/agents/testing.md`: never run full `npm test` during scoped work. Teardown removes only what the run created; no prune, ever (`cleanup.test.mjs` proves it). The `@devcontainers/cli` pin lives in `tests/lib.mjs` and must match `ci.yml` and the skill (ci-efficiency 08). |
| CI/release | `.github/workflows/ci.yml`, `scripts/check-pins.mjs`, `renovate.json` | The `changes` job picks which jobs run. The image is built and tested once, then that same image is published, signed and attested. The Template is published after it. | The job that runs tests never gets `id-token` or registry write access. After the Template publish, a guard fails the run unless `node:latest` is still the image. Every `uses:` needs a full SHA and every base image a digest. |

Egress Proxy & secret injection: ADR 0006 (supersedes ADR 0002). VS Code trade-offs: ADR 0003.

## dev-container host skill

| Module | Where | Owns | Rules that aren't obvious |
|---|---|---|---|
| Skill prompt | `skills/dev-container/SKILL.md`, `references/<operation>.md` | The conversation: routing, confirmations, guardrails | No commits. Secret values are never asked for, read or written. A digest is written only after `verify-image` passes. `docs/agents/` and `.scratch/` are left alone. |
| Skill helper | `skills/dev-container/scripts/` (`dev-container.mjs`, `commands.mjs`, `manifests.mjs`, `image-layers.mjs`, `inspect.mjs`, `status.mjs`) | All exact steps, as a JSON CLI (`--help` lists them): detecting the Variant, rendering the Template, validating, verifying the image, planning a removal, inspecting an extension, reporting status | Plans and `inspect` are read-only. Only `render-template` and the lockfile commands write project files. The image layers are read from the image with `docker create` and `docker cp`, never by starting or pulling it. `verify-image` accepts only `ci.yml` on `main` and fails closed. |
| Variant metadata | `variants/<name>/variant.json` | Description and the files that identify a project's toolchain | |
| Presets | `presets/<name>.json` | Named sets of Agent Extensions, copied into a project with a `preset` tag | Copied, not referenced (ADR 0005). None exist yet; format in `presets/README.md`. |
