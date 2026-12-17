---
status: accepted
extends: ADR-0008
---

# OCI overlay Kits, unified secret declarations, and build-time extension rendering

ADR-0008 introduced composable Kits, but the first implementation relied on three inconsistent delivery mechanisms (`kits/{claude,codex}/install.sh` baked into `variants/node/Dockerfile`, host-staged local `devFeature` directories for `kits/cloudflare`, and parameterized sidecar tags for `kits/playwright`), required host-side Node and `git` execution to render `.devcontainer/generated/` before starting a container, and forced Kit authors to duplicate secret declarations across `devEnv`, `injectRoutes`, and MCP `env`.

We standardize Kits around three explicit types (`agent`, `cli`, `service`) and move all binary and extension delivery into Docker builds:

- **`agent` and `cli` Kits** publish immutable, multi-arch (`linux/amd64`, `linux/arm64`), `cosign`-signed, `FROM scratch` OCI overlay images containing additive-only files strictly under `/usr/local/bin/`, `/opt/dev-setup/kits/<name>/`, and `/etc/dev-setup/kits/<name>/`. Projects compose them in `.devcontainer/Dockerfile` via `COPY --from=<kit>:<ver>@sha256:... / /`.
- **`service` Kits** run as isolated sidecars on `sandbox-net` (with an optional `overlay` and parameterized version matching for `playwright`).
- **Pure toolchain Variants:** Variant images (e.g., `variants/node/Dockerfile`) contain only the base OS hardening and language toolchain — zero Agents baked in. JS-only CLI Kits declare `requiresVariant: ["node"]` and use self-contained `node_modules` with a POSIX wrapper script so `base/` and non-Node Variants stay Node-free.
- **Unified `secrets[]` declaration:** Each Kit declares its external proxy-injected secrets once in `secrets[]` (`name`, `routeId`, `upstream`, `auth` supporting `bearer`/`basic`/`header`, optional `baseUrlEnv`, optional `allowedPathRegex`). The assembler automatically wires real host env to `egress-proxy` only, generates `egress-proxy.json` `injectRoutes` (without auto-opening `allowDomains` for direct `:3128` `CONNECT`), and sets `proxy-managed` (+ optional `baseUrlEnv`) in `dev` and `mcp-gateway`. Missing-secret warnings are reported by `egress-proxy`'s `GET /status` endpoint (names only, zero values) and queried by `post-start.sh`, rather than checking `dev`'s placeholder env.
- **Multi-stage `extension-builder` with clean authoring/boot split:** Host `assemble` resolves all config and writes declarative `.devcontainer/` files (including `.devcontainer/extensions.resolved.json`, `egress-proxy.json`, and optional `mcp-gateway.json`). At `docker build` time, a throwaway `extension-builder` stage copies pinned Kit policy templates via `COPY --from=<agent-kit>`, fetches pinned skills/plugins/hooks by 40-char SHA (using a BuildKit cache mount), and copies `/out/` into `dev`. Private GitHub extension repositories are supported via conditional BuildKit `git_pat` secret mounts (emitted in `docker-compose.yml` only when an extension is marked `"private": true`, never persisted in any layer, never present in `dev`).

## Consequences

- Building and starting a configured project requires only Docker and `@devcontainers/cli` (or VS Code) — zero Node, `pnpm`, or `git` on the host.
- A Consuming Project's `.devcontainer/` holds only small, reviewable declarative files (`docker-compose.yml`, `Dockerfile`, `devcontainer.json`, `extensions.json`, `extensions.resolved.json`, `egress-proxy.json`, optional `mcp-gateway.json`) — no `.devcontainer/generated/` tree or staged `.devcontainer/features/`.
- Runtime secret isolation (ADR-0006) is strengthened: `egress-proxy` injects all real Named Secrets and reports missing secret names via `/status`, `injectRoutes` do not implicitly widen `allowDomains`, and `dev`/`mcp-gateway` hold only `proxy-managed` placeholders.
- Updating a Kit version is a single digest bump in `.devcontainer/Dockerfile` (or sidecar image), with Docker layer caching and Renovate support.
