# Spec: Host-Independent Kits & Build-Time Extension Rendering

**ADR:** [ADR-0009](../../docs/adr/0009-oci-overlay-kits-and-build-time-extensions.md) (extends ADR-0008)
**Originating ticket:** [09-host-independent-kit-installation.md](../modular-sandbox/issues/09-host-independent-kit-installation.md)

## Goal

Make Kits and Project extensions completely independent of host-side installation tooling so that:

1. **Building and starting** any configured Consuming Project requires **only Docker + `@devcontainers/cli` (or VS Code)** — zero Node, `pnpm`, or `git` required on the host.
2. Every Kit follows one explicit, documented, schema-validated format with three clear types (`agent`, `cli`, `service`) and copy-pasteable authoring templates.
3. Updating any Kit version is a clean, reproducible digest bump with full `cosign` verification and Renovate tracking.
4. Runtime security invariants from `.scratch/modular-sandbox/spec.md` (`INV-1`–`INV-9`) remain strictly preserved — zero real secrets in `dev` or `mcp-gateway`, zero root capabilities in `dev`, zero Docker socket mounts.

---

## 1. Kit Types & Common Manifest Contract (`kits/<name>/kit.json`)

Every Kit lives in `kits/<name>/` and declares an explicit `"type"` discriminator validated by `kits/kit.schema.json` (Draft-07 JSON Schema with `if/then` rules):

### Common Fields (all Kit types)
| Field | Required | Description |
|---|---|---|
| `name` | Yes | Lowercase identifier matching directory name `kits/<name>/` |
| `type` | Yes | `"agent"` \| `"cli"` \| `"service"` |
| `version` | Yes | Exact pinned version string (e.g. `"2.1.310"`, `"4.14.0"`) |
| `description` | Yes | One-line human summary |
| `devEnv` | No | Non-secret environment variables for `dev` (no `${...}` host-env expansions allowed) |
| `egress` | No | Additional lower-case domains for `egress-proxy` `allowDomains` |
| `secrets` | No | Unified external Named Secret declarations for `egress-proxy` injection (auto-wired to `egress-proxy`, `dev`, `mcp-gateway`, and `egress-proxy` `/status`) |
| `extensions` | No | Pinned Agent Extensions (skills, plugins, hooks, MCP servers) |

### Type-Specific Requirements

1. **`type: "agent"`** (e.g., `kits/claude`, `kits/codex`)
   - **Required:** `overlay` (published OCI image ref `ghcr.io/valerid/dev-setup/kits/<name>:<ver>@sha256:...`), `loginVolume` (e.g. `{ "name": "claude", "target": ".claude" }`), `policyPath` (e.g. `/etc/dev-setup/kits/claude/managed-settings.json`).
   - **Required file:** `kits/<name>/Dockerfile` producing a `FROM scratch` overlay.
   - Prefers native standalone binaries so the Agent works on any Linux Variant (`node`, `python`, `go`, `rust`) without requiring Node.

2. **`type: "cli"`** (e.g., `kits/cloudflare`, `kits/terraform`, `kits/gh`)
   - **Required:** `overlay` (published OCI image ref).
   - **Optional:** `requiresVariant` (e.g. `["node"]` for JS-only CLIs like `wrangler`, or omitted for native/self-contained binaries).
   - **Required file:** `kits/<name>/Dockerfile` producing a `FROM scratch` overlay.

3. **`type: "service"`** (e.g., `kits/playwright`, `kits/postgres`, `kits/redis`)
   - **Required:** `sidecar` (Compose service definition running exclusively on `sandbox-net`, `cap_drop: [ALL]`, `no-new-privileges:true`).
   - **Optional:** `params` (e.g. `version` auto-detected from `package.json:@playwright/test`), `overlay` (optional companion CLI overlay, e.g. `psql` for `postgres`).
   - `kits/<name>/Dockerfile` is only required when `overlay` is present.

---

## 2. `FROM scratch` OCI Overlay Contract

Every `agent` and `cli` Kit builds a `FROM scratch` OCI image containing **additive-only** files strictly under three reserved prefixes:

- `/usr/local/bin/<tool>` — executable binary or POSIX wrapper script (`0755`, root-owned)
- `/opt/dev-setup/kits/<name>/` — Kit-private libraries/bundles (`0755`/`0644`, root-owned)
- `/etc/dev-setup/kits/<name>/` — default policy/config templates (`0644`, root-owned)

Rules:
- Zero setuid/setgid bits (`chmod a-s` verified during build).
- Never overwrites OS files (`/etc/passwd`, `/etc/profile`, shared system libs).
- **Multi-arch & ABI:** Overlays are published as multi-arch OCI manifests (`linux/amd64`, `linux/arm64`) with a documented ABI contract (static or Debian/glibc-compatible, verified against target Variants).
- **Self-contained JS/pnpm overlays:** JS-based `cli` Kits (e.g. `kits/cloudflare` `wrangler`) must produce a self-contained `node_modules` tree under `/opt/dev-setup/kits/<name>/` with no dangling store or absolute symlinks, invoked via a small POSIX wrapper script in `/usr/local/bin/<tool>` (`exec node /opt/dev-setup/kits/<name>/node_modules/.bin/<tool> "$@"`).
- Published to `ghcr.io/valerid/dev-setup/kits/<name>:<version>` (plus digest), signed with keyless `cosign` and attested with SBOM + SLSA provenance in CI.

---

## 3. Unified Secret Wiring (`secrets[]`)

`secrets[]` is scoped strictly to **external Named Secrets injected by `egress-proxy`** (local dev-only sidecar credentials such as a `postgres` password belong in `devEnv` + `sidecar.environment`).

A Kit declares each external Named Secret **once**:

```json
"secrets": [
  {
    "name": "CLOUDFLARE_API_TOKEN",
    "routeId": "cloudflare",
    "upstream": "https://api.cloudflare.com",
    "auth": { "type": "bearer" },
    "baseUrlEnv": "CLOUDFLARE_API_BASE_URL",
    "allowedPathRegex": "^/client/v4/.*"
  }
]
```

Schema details:
- `auth.type` supports:
  - `"bearer"` — injects `Authorization: Bearer <secret>`
  - `"basic"` (requires `username`) — injects `Authorization: Basic <base64(username:secret)>`
  - `"header"` (requires `header`, e.g. `"x-api-key"`) — injects `<header>: <secret>`
- `baseUrlEnv` is **optional** (some CLIs accept the proxy URL via flags or config rather than a single environment variable).

From this single declaration, the assembler automatically derives all four outputs:
1. **`docker-compose.yml` (`egress-proxy` only):** passes `${CLOUDFLARE_API_TOKEN:-}` from host env exclusively to `egress-proxy`.
2. **`egress-proxy.json`:** adds the `injectRoutes` entry (`id: "cloudflare"`, `upstream`, `allowedPathRegex`, `auth`). Does **not** auto-add `upstream` to `allowDomains` — the `:8080` inject listener dials `upstream` directly without opening an unauthenticated `:3128` `CONNECT` tunnel that would bypass `allowedPathRegex`. (Kits that also need direct unauthenticated `CONNECT` access declare that host explicitly in `egress[]`.)
3. **`docker-compose.yml` (`dev` and, if referenced by a Kit MCP, `mcp-gateway`):** sets `CLOUDFLARE_API_TOKEN=proxy-managed` and (when `baseUrlEnv` is set) `CLOUDFLARE_API_BASE_URL=http://egress-proxy:8080/cloudflare`.
4. **Missing-secret detection via `egress-proxy` `/status`:** `dev` holds only `"proxy-managed"` placeholders and therefore cannot tell whether a real secret is unset on the host. Instead, `egress-proxy` (the only container holding real host env vars) exposes an unauthenticated `GET http://egress-proxy:8080/status` endpoint returning `{"missingSecrets": ["..."]}` (secret **names** only, zero values, derived from `injectRoutes`). `base/post-start.sh` / `check-secrets.sh` queries `egress-proxy:8080/status` at container start and prints a warning instructing the user to export the variable on the host (never instructing `remoteEnv` injection into `dev`, preserving INV-3).

---

## 4. Pure Toolchain Variants, Assembler Boundary & `.devcontainer/` Layout

### Pure Toolchain Variants
- `variants/node/Dockerfile` removes `ARG AGENT_KITS` and ships only Node 24 + hardened `pnpm` (ADR-0001) + `base/` (zero Agents baked in).
- Future Variants (`python`, `go`, `rust`) follow the exact same shape and require zero Node/pnpm.

### Clear Split: Authoring Time (`assemble`) vs Clone-and-Boot Time (`docker build`)
To prevent config split-brain between `dev` and sidecars (`egress-proxy`, `mcp-gateway`), responsibilities are strictly separated:
- **Host `assemble` (authoring/editing time):** owns all config resolution. It validates Base + Variant + selected Kits + `.devcontainer/extensions.json`, resolves Kit `params`, checks collisions, and writes all declarative `.devcontainer/` files (`docker-compose.yml`, `Dockerfile`, `devcontainer.json`, `egress-proxy.json`, optional `mcp-gateway.json`, and `.devcontainer/extensions.resolved.json` containing the merged Base + Variant + Kit + Project extension list for `dev`).
- **`ext-builder` inside `.devcontainer/Dockerfile` (clone-and-boot time):** requires zero host Node/`git`. It reads only committed `.devcontainer/` inputs plus pinned Kit policy templates copied from the Kit overlays, fetches pinned git artifacts (skills, plugins, hooks) by 40-char SHA, and renders `/out/` exclusively for `dev` (`/etc/claude-code/`, `/etc/codex/`, `/opt/dev-setup/{marketplaces,hooks}/`).
- **`extension-builder` implementation:** wraps the same shared extension library (no forked renderer) so if the host CLI is later rewritten as a static binary (Ticket 10), that same binary becomes the `FROM scratch` `extension-builder` image.

### Minimal Project `.devcontainer/` Files
A Consuming Project's `.devcontainer/` contains **only** small, reviewable declarative files (no `.devcontainer/generated/` tree, no `.devcontainer/features/`):
- `.devcontainer/docker-compose.yml` — `dev` (built from `.devcontainer/Dockerfile` with `context: .`) + `egress-proxy` + optional `mcp-gateway` + optional Kit sidecars on `sandbox-net` (`internal: true`).
- `.devcontainer/Dockerfile` — tiny generated multi-stage file:
  1. `FROM ghcr.io/valerid/dev-setup/extension-builder@sha256:... AS ext-builder`
     - `COPY --from=<agent-kit>@sha256:... /etc/dev-setup/kits/ /etc/dev-setup/kits/` (for each selected `agent` Kit, giving `ext-builder` the exact pinned policy templates).
     - `COPY extensions.resolved.json /in/extensions.resolved.json`
     - `RUN --mount=type=cache,target=/root/.cache/dev-setup-git` (and `--mount=type=secret,id=git_pat,required=false` when private extensions are declared) to fetch pinned skills/plugins/hooks by 40-char SHA and render `/out/`.
  2. `FROM ghcr.io/valerid/dev-setup/<variant>@sha256:...`
  3. `COPY --from=<kit-1>@sha256:... / /` (one line per selected `agent`/`cli` Kit)
  4. `COPY --from=ext-builder /out/ /` (root-owned skills, marketplaces, hooks, `/etc/claude-code/managed-settings.json`, `/etc/claude-code/managed-mcp.json`, `/etc/codex/config.toml`)
  5. Single `RUN mkdir -p ... && chown ...` step creating `loginVolume` mount points for selected Agent Kits, then `USER <variant-user>`.
- `.devcontainer/devcontainer.json` — points at `dockerComposeFile` + `service: dev`.
- `.devcontainer/extensions.json` — Project Extension Layer (human-edited source of truth).
- `.devcontainer/extensions.resolved.json` — Assembler-merged extension input for `ext-builder` (includes Kit-declared extensions + active Agent list so `ext-builder` is self-contained).
- `.devcontainer/egress-proxy.json` — L7 allowlist & secret-injection routes (mounted `:ro` into `egress-proxy`).
- `.devcontainer/mcp-gateway.json` — omitted unless stdio MCPs exist (mounted `:ro` into `mcp-gateway`).

### Private Extension Repositories at Build Time
- `docker-compose.yml` **only** emits the top-level `secrets: { git_pat: { environment: DEV_SETUP_GITHUB_PAT } }` and `dev.build.secrets: [git_pat]` stanzas when at least one extension entry is marked `"private": true`. This prevents Docker Compose from failing public-only builds when `DEV_SETUP_GITHUB_PAT` is unset on the host.
- When present, `ext-builder` reads the token from `/run/secrets/git_pat` in tmpfs for that single `RUN` step only.
- The token is never written to any file, never appears in `docker history`, and never exists in the final `dev` image.

---

## 5. Standard Kit Layout & Authoring Templates

- `kits/README.md`: documents the 3 Kit types, common fields, `secrets[]` wiring, `FROM scratch` overlay contract (including multi-arch/ABI and JS wrapper rules), and CI publishing.
- `kits/_template/`: copy-pasteable starter templates ignored by Kit discovery (leading `_`):
  - `kits/_template/agent/` (`kit.json` + `Dockerfile`)
  - `kits/_template/cli/` (`kit.json` + `Dockerfile`)
  - `kits/_template/service/` (`kit.json`)

---

## 6. Non-Goals & Follow-Ups

- **Repository layout (monorepo during co-evolution):** First-party Kits (`kits/`) remain in `dev-setups` rather than a separate repository while `kits/kit.schema.json`, `egress-proxy`, `assembler`, and CI `cosign` identity checks (`--certificate-identity-regexp` pinned to this repo's `ci.yml`) tightly co-evolve. Because Kits are self-contained OCI overlays + `kit.json`, supporting external/third-party Kit repositories later remains straightforward once the contract stabilizes.
- **Kit authoring skill (`create-kit`):** Building an interactive Agent skill (e.g. `skills/create-kit/`) that researches a requested capability (such as `mysql`), proposes a Kit configuration, scaffolds `kit.json` + `Dockerfile` against `kits/kit.schema.json`, and advises on extension/MCP integration is tracked separately in [Ticket 11](../modular-sandbox/issues/11-kit-authoring-skill-and-repo-strategy.md).
- **Build-time / cached `mcp-gateway` installs:** `mcp-gateway` currently installs pinned stdio MCP npm packages at container startup through `egress-proxy`. Moving those installs to build time (or a cached layer) so non-Node Variants don't need `registry.npmjs.org` in runtime egress is a natural follow-up outside this spec.
- **Native static host CLI:** Tracked separately in [Ticket 10](../modular-sandbox/issues/10-host-cli-native-binary-rewrite.md).

---

## 7. Acceptance Criteria

1. `kits/kit.schema.json` enforces `"type": "agent" | "cli" | "service"` and validates `kits/claude`, `kits/codex`, `kits/cloudflare`, `kits/playwright`, and all three `kits/_template/*` starters.
2. `kits/claude`, `kits/codex`, and `kits/cloudflare` each build a `FROM scratch` OCI overlay image strictly under `/usr/local/bin/`, `/opt/dev-setup/kits/<name>/`, and `/etc/dev-setup/kits/<name>/` with zero setuid bits and no broken symlinks.
3. `variants/node/Dockerfile` builds with zero Agents baked in; composing `node` + `kits/claude` yields a working `claude` container with zero `codex` and `openai.com` blocked by `egress-proxy`.
4. Declaring a secret once in `kits/cloudflare/kit.json` `secrets[]` automatically populates `egress-proxy.json` (`injectRoutes` without auto-opening `allowDomains`), `egress-proxy` Compose env, `dev` `proxy-managed` + `CLOUDFLARE_API_BASE_URL`, `mcp-gateway` env, and `egress-proxy` `/status` missing-secret reporting (with `post-start.sh` warning when unset on the host and never suggesting `remoteEnv` injection).
5. `egress-proxy` supports `bearer`, `basic`, and custom `header` auth types and exposes `GET /status` returning missing secret names only (zero values).
6. A fresh machine with **only Docker** can build and run an assembled project (both public-only projects with zero host env vars set, and private-repo projects via conditional BuildKit `git_pat` secret) with zero Node, `pnpm`, or `git` on the host, and zero `git_pat` leakage in the built image.
7. All `INV-1`–`INV-9` security invariants remain green under the 4-tier testing strategy (`docs/agents/testing.md`).
