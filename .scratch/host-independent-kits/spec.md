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
| `secrets` | No | Unified Named Secret declarations (auto-wired to `egress-proxy`, `dev`, `mcp-gateway`, and `check-secrets.sh`) |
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

- `/usr/local/bin/<tool>` — executable binary or wrapper (`0755`, root-owned)
- `/opt/dev-setup/kits/<name>/` — Kit-private libraries/bundles (`0755`/`0644`, root-owned)
- `/etc/dev-setup/kits/<name>/` — default policy/config templates (`0644`, root-owned)

Rules:
- Zero setuid/setgid bits (`chmod a-s` verified during build).
- Never overwrites OS files (`/etc/passwd`, `/etc/profile`, shared system libs).
- Published to `ghcr.io/valerid/dev-setup/kits/<name>:<version>` (plus digest), signed with keyless `cosign` and attested with SBOM + SLSA provenance in CI.

---

## 3. Unified Secret Wiring (`secrets[]`)

A Kit declares each Named Secret **once**:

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

From this single declaration, the assembler automatically derives all four outputs:
1. **`docker-compose.yml` (`egress-proxy` only):** passes `${CLOUDFLARE_API_TOKEN:-}` from host env exclusively to `egress-proxy`.
2. **`egress-proxy.json`:** adds the `injectRoutes` entry (`id: "cloudflare"`, `upstream`, `allowedPathRegex`, `auth`) and ensures `api.cloudflare.com` is in `allowDomains`.
3. **`docker-compose.yml` (`dev` and, if referenced by a Kit MCP, `mcp-gateway`):** sets `CLOUDFLARE_API_TOKEN=proxy-managed` and `CLOUDFLARE_API_BASE_URL=http://egress-proxy:8080/cloudflare`.
4. **Missing-secret warnings (`check-secrets.sh`):** adds `CLOUDFLARE_API_TOKEN` to `/etc/dev-setup/secrets` so unset host variables are reported at start without exposing values.

---

## 4. Pure Toolchain Variants & Project `.devcontainer/` Layout

### Pure Toolchain Variants
- `variants/node/Dockerfile` removes `ARG AGENT_KITS` and ships only Node 24 + hardened `pnpm` (ADR-0001) + `base/` (zero Agents baked in).
- Future Variants (`python`, `go`, `rust`) follow the exact same shape and require zero Node/pnpm.

### Minimal Project `.devcontainer/` Files
A Consuming Project's `.devcontainer/` contains **only** small, reviewable declarative files (no `.devcontainer/generated/` tree, no `.devcontainer/features/`):
- `.devcontainer/docker-compose.yml` — `dev` (built from `.devcontainer/Dockerfile`) + `egress-proxy` + optional `mcp-gateway` + optional Kit sidecars on `sandbox-net` (`internal: true`).
- `.devcontainer/Dockerfile` — tiny generated multi-stage file:
  1. `FROM ghcr.io/valerid/dev-setup/extension-builder@sha256:... AS ext-builder` — reads `.devcontainer/extensions.json` (plus Kit policy templates), fetches pinned skills/plugins/hooks by 40-char SHA, and renders `/out/` (supporting private GitHub repos via BuildKit `RUN --mount=type=secret,id=git_pat,required=false`).
  2. `FROM ghcr.io/valerid/dev-setup/<variant>@sha256:...`
  3. `COPY --from=<kit-1>@sha256:... / /` (one line per selected `agent`/`cli` Kit)
  4. `COPY --from=ext-builder /out/ /` (root-owned skills, marketplaces, hooks, `managed-settings.json`, `managed-mcp.json`, `codex/config.toml`, `/etc/dev-setup/secrets`)
  5. Single `RUN mkdir -p ... && chown ...` step creating `loginVolume` mount points for selected Agent Kits, then `USER <variant-user>`.
- `.devcontainer/devcontainer.json` — points at `dockerComposeFile` + `service: dev`.
- `.devcontainer/extensions.json` — Project Extension Layer.
- `.devcontainer/egress-proxy.json` — L7 allowlist & secret-injection routes (mounted `:ro` into `egress-proxy`).
- `.devcontainer/mcp-gateway.json` — omitted unless stdio MCPs exist (mounted `:ro` into `mcp-gateway`).

### Private Extension Repositories at Build Time
- `extension-builder` accepts an optional BuildKit secret (`--mount=type=secret,id=git_pat,required=false`).
- When present, `git` reads the token from `/run/secrets/git_pat` in tmpfs for that single `RUN` step only.
- The token is never written to any file, never appears in `docker history`, and never exists in the final `dev` image.

---

## 5. Standard Kit Layout & Authoring Templates

- `kits/README.md`: documents the 3 Kit types, common fields, `secrets[]` wiring, `FROM scratch` overlay contract, and CI publishing.
- `kits/_template/`: copy-pasteable starter templates ignored by Kit discovery (leading `_`):
  - `kits/_template/agent/` (`kit.json` + `Dockerfile`)
  - `kits/_template/cli/` (`kit.json` + `Dockerfile`)
  - `kits/_template/service/` (`kit.json`)

---

## 6. Acceptance Criteria

1. `kits/kit.schema.json` enforces `"type": "agent" | "cli" | "service"` and validates `kits/claude`, `kits/codex`, `kits/cloudflare`, `kits/playwright`, and all three `kits/_template/*` starters.
2. `kits/claude`, `kits/codex`, and `kits/cloudflare` each build a `FROM scratch` OCI overlay image strictly under `/usr/local/bin/`, `/opt/dev-setup/kits/<name>/`, and `/etc/dev-setup/kits/<name>/` with zero setuid bits.
3. `variants/node/Dockerfile` builds with zero Agents baked in; composing `node` + `kits/claude` yields a working `claude` container with zero `codex` and `openai.com` blocked by `egress-proxy`.
4. Declaring a secret once in `kits/cloudflare/kit.json` `secrets[]` automatically populates `egress-proxy.json`, `egress-proxy` Compose env, `dev` `proxy-managed` + `CLOUDFLARE_API_BASE_URL`, `mcp-gateway` env, and `/etc/dev-setup/secrets`.
5. A fresh machine with **only Docker** can build and run an assembled project (including pinned skills, plugins, hooks, and private-repo fetch via BuildKit `--secret id=git_pat`) with zero Node, `pnpm`, or `git` on the host, and zero `git_pat` leakage in the built image.
6. All `INV-1`–`INV-9` security invariants remain green under the 4-tier testing strategy (`docs/agents/testing.md`).
