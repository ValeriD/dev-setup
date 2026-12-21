---
type: technical-design
status: proposed
touches:
  - base
  - egress-proxy
  - kits
  - extension-builder
  - variants
  - templates
  - skills/dev-container
  - scripts
  - .github
adrs:
  - ADR-0009
---

# Technical Design: Host-Independent Kits & Build-Time Extension Rendering

## Design capsule

Replace the three ad-hoc Kit delivery paths (`install.sh` in Variant Dockerfiles, host-staged local `devFeature` directories, and parameterized sidecars) and host-side `.devcontainer/generated/` rendering with a single OCI-native pipeline:

- **Typed Kits (`kits/<name>/kit.json`):** Draft-07 discriminated schema (`"type": "agent" | "cli" | "service"`). `agent` and `cli` Kits publish multi-arch (`linux/amd64`, `linux/arm64`), `cosign`-signed, `FROM scratch` OCI overlays strictly under `/usr/local/bin/`, `/opt/dev-setup/kits/<name>/`, and `/etc/dev-setup/kits/<name>/`. `service` Kits declare `sandbox-net`-only sidecars (with optional companion `overlay` and `params`).
- **Unified `secrets[]` + `egress-proxy` `/status`:** Kits declare external proxy-injected secrets once (`bearer` | `basic` | `header`, optional `baseUrlEnv`, optional `allowedPathRegex`). `egress-proxy` gains `header` auth and `GET :8080/status` (`{"missingSecrets": [...]}` — names only), queried by `base/mcp/check-secrets.sh` instead of checking `dev`'s `"proxy-managed"` placeholders. `injectRoutes` no longer auto-open `allowDomains`.
- **Pure toolchain Variants:** `variants/node/Dockerfile` removes `ARG AGENT_KITS` and ships zero Agents.
- **Clean authoring vs. boot seam:** Host `assemble` resolves all config and writes small declarative `.devcontainer/` files (`docker-compose.yml`, `Dockerfile`, `devcontainer.json`, `extensions.json`, `extensions.resolved.json`, `egress-proxy.json`, optional `mcp-gateway.json`) with zero host `git` execution. At `docker build` time, a throwaway `extension-builder` stage (thin wrapper around `skills/dev-container/scripts/extensions/`) copies Kit policy templates via `COPY --from=<agent-kit>`, fetches pinned skills/plugins/hooks by 40-char SHA (with BuildKit git cache + conditional `git_pat` secret), and copies `/out/` into `dev`.

## Existing shape

- `kits/kit.schema.json` has no `type` discriminator; `kits/{claude,codex}/install.sh` are executed inside `variants/node/Dockerfile` via `ARG AGENT_KITS="claude codex"`; `kits/cloudflare/feature/` is staged into `.devcontainer/features/cloudflare/` by `compose-render.mjs`; `kits/playwright/kit.json` defines a parameterized sidecar.
- `egress-proxy/` (`config.go`, `proxy.go`) supports `bearer` and `basic` auth on `:8080`, serves `/healthz`, and has no `/status` endpoint.
- `base/mcp/check-secrets.sh` reads `/etc/dev-setup/secrets` and inspects `dev`'s own environment (where proxy-managed secrets are always `"proxy-managed"`), printing outdated `remoteEnv` advice.
- `skills/dev-container/scripts/assembler.mjs` invokes `renderHostExtensions()` on the host (requiring Node 24 + `git`) to write `.devcontainer/generated/{claude,codex,marketplaces,hooks,egress-proxy.json,mcp-gateway.json,secrets}`.
- `scripts/ci-changes.sh` and `.github/workflows/ci.yml` discover Variants (`variants/*/Dockerfile`) and sidecars (`egress-proxy`, `mcp-gateway`), but have no Kit overlay or `extension-builder` publish matrix.

---

## 1. Kit Schema & `FROM scratch` OCI Overlay Contract

### 1.1 Discriminated Schema (`kits/kit.schema.json`)

Add required `"type": { "enum": ["agent", "cli", "service"] }` and Draft-07 `allOf` / `if` / `then` rules:

| Type | Required fields | Optional fields | Forbidden legacy fields |
|---|---|---|---|
| `"agent"` | `name`, `type`, `version`, `description`, `overlay`, `loginVolume`, `policyPath` | `devEnv`, `egress`, `secrets`, `extensions`, `notes` | `installScript`, `wrapper`, `policyTemplate`, `devFeature`, `sidecar` |
| `"cli"` | `name`, `type`, `version`, `description`, `overlay` | `requiresVariant`, `devEnv`, `egress`, `secrets`, `extensions`, `notes` | `installScript`, `loginVolume`, `policyPath`, `devFeature`, `sidecar` |
| `"service"` | `name`, `type`, `version`, `description`, `sidecar` | `overlay`, `requiresVariant`, `params`, `devEnv`, `egress`, `secrets`, `extensions`, `notes` | `installScript`, `loginVolume`, `policyPath`, `devFeature` |

Field contracts:
- `overlay`: digest-pinned OCI image reference (`^ghcr\.io/valerid/dev-setup/kits/[a-z0-9-]+:[^@\s]+@sha256:[0-9a-f]{64}$` in production; relaxed in `kits/_template/` or local test fixtures via a dedicated `allowLocalOverlay` option in `kit-loader.mjs`).
- `loginVolume`: `{ "name": "<vol-name>", "target": ".claude" }` — relative to the Variant user's home directory (`/home/<variantUser>/<target>`), avoiding `${user}` string interpolation.
- `policyPath`: absolute path strictly under `/etc/dev-setup/kits/<name>/` (e.g. `/etc/dev-setup/kits/claude/managed-settings.json`).
- `requiresVariant`: non-empty array of Variant names (e.g. `["node"]`). Assembler fails closed if the selected Variant is not in `requiresVariant`.
- `secrets`: array of unified external secret declarations:
  ```json
  {
    "name": "CLOUDFLARE_API_TOKEN",
    "routeId": "cloudflare",
    "upstream": "https://api.cloudflare.com",
    "auth": { "type": "bearer" },
    "baseUrlEnv": "CLOUDFLARE_API_BASE_URL",
    "allowedPathRegex": "^/client/v4/.*"
  }
  ```
  - `auth`: discriminated by `type`:
    - `{ "type": "bearer" }`
    - `{ "type": "basic", "username": "<string>" }`
    - `{ "type": "header", "header": "<HTTP-header-name>" }` (disallowing `Host`, `Content-Length`, `Transfer-Encoding`)
  - `baseUrlEnv`: optional `^[A-Z_][A-Z0-9_]*$`.
  - `routeId`: `^[a-z0-9][a-z0-9_-]*$`, rejecting reserved IDs `"healthz"` and `"status"`.

### 1.2 `FROM scratch` Overlay Dockerfiles & Hygiene

Every `agent` and `cli` Kit (and any `service` Kit with `overlay`) ships `kits/<name>/Dockerfile`:

```dockerfile
# Stage 1: build / stage files into /rootfs
FROM <pinned-builder-image>@sha256:... AS build
ARG VERSION=<exact-version>
# ... install into /rootfs/usr/local/bin, /rootfs/opt/dev-setup/kits/<name>, /rootfs/etc/dev-setup/kits/<name> ...
# Strip setuid/setgid and normalize permissions:
RUN chmod -R u=rwX,go=rX /rootfs \
 && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +

# Stage 2: additive-only scratch overlay
FROM scratch
COPY --from=build /rootfs/ /
```

Concrete Kit overlay implementations:
1. **`kits/claude/Dockerfile`** (`type: "agent"`):
   - Stages the pinned `@anthropic-ai/claude-code@${VERSION}` native binary (or platform-matched standalone binary for `TARGETARCH` `amd64`/`arm64`) into `/rootfs/opt/dev-setup/kits/claude/` + `/rootfs/usr/local/bin/claude`, `bin/claude-yolo` into `/rootfs/usr/local/bin/claude-yolo`, and `managed-settings.json` into `/rootfs/etc/dev-setup/kits/claude/managed-settings.json`.
   - ABI contract: glibc-compatible Debian Bookworm+ (verified in Tier 2 smoke test on a non-Node Debian-slim image so Claude works on `python`/`go`/`rust` Variants without Node).
2. **`kits/codex/Dockerfile`** (`type: "agent"`):
   - Stages the pinned `@openai/codex@${VERSION}` native Rust binary for `TARGETARCH` (`amd64`/`arm64`) into `/rootfs/usr/local/bin/codex`, `bin/codex-yolo` into `/rootfs/usr/local/bin/codex-yolo`, and `config.toml` into `/rootfs/etc/dev-setup/kits/codex/config.toml`.
   - Zero Node runtime requirement; verified on Debian-slim without Node.
3. **`kits/cloudflare/Dockerfile`** (`type: "cli"`, `requiresVariant: ["node"]`):
   - Installs `wrangler@${VERSION}` under `/rootfs/opt/dev-setup/kits/cloudflare/` using ADR-0001 `pnpm` policy with `--config.node-linker=hoisted` (ensuring a self-contained `node_modules/` with zero dangling store/absolute symlinks).
   - Writes a tiny POSIX wrapper `/rootfs/usr/local/bin/wrangler`:
     ```sh
     #!/bin/sh
     exec node /opt/dev-setup/kits/cloudflare/node_modules/.bin/wrangler "$@"
     ```
   - Removes `kits/cloudflare/feature/` entirely.
4. **`kits/playwright/kit.json`** (`type: "service"`):
   - No `Dockerfile` (no `overlay`); retains parameterized `sidecar` (`mcr.microsoft.com/playwright:v${param:version}-noble`), `devEnv`, and `@playwright/mcp` extension.

### 1.3 Overlay Contract Verification Script (`scripts/check-kit-overlay.sh`)

A small POSIX helper invoked by CI and Tier 2 tests against any built Kit overlay image (via `docker create` + `docker export | tar -tv`):
- Asserts every entry path starts with `usr/local/bin/`, `opt/dev-setup/kits/<name>/`, or `etc/dev-setup/kits/<name>/` (or their parent directories).
- Asserts zero setuid/setgid mode bits (`s`/`S`).
- Asserts zero absolute symlinks pointing outside the allowed prefixes.

### 1.4 Authoring Docs & Starter Templates

- `kits/README.md`: concise authoring guide covering the 3 Kit types, `secrets[]`, `FROM scratch` overlay rules (multi-arch, ABI, JS wrapper pattern), and CI publishing.
- `kits/_template/{agent,cli,service}/`: schema-valid starter manifests + Dockerfiles ignored by Kit discovery (leading `_`).

---

## 2. `egress-proxy` Extensions & Missing-Secret Reporting

### 2.1 `header` Auth Type (`egress-proxy/config.go`, `egress-proxy/proxy.go`)

Extend `AuthConfig`:
```go
type AuthConfig struct {
    Type        string `json:"type"`
    TokenEnv    string `json:"tokenEnv,omitempty"`
    Username    string `json:"username,omitempty"`
    PasswordEnv string `json:"passwordEnv,omitempty"`
    Header      string `json:"header,omitempty"`
}
```
- `Validate()`: when `Type == "header"`, require valid HTTP header token name (canonicalized, rejecting `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`) and valid `envNameRe` on `TokenEnv`.
- `BuildHeader(lookupEnv)` returns `(headerName, headerValue, ok)`:
  - `bearer` → `("Authorization", "Bearer " + tok, true)`
  - `basic` → `("Authorization", "Basic " + b64, true)`
  - `header` → `(a.Header, tok, true)`
- `InjectHandler()` `Rewrite`: always strips incoming `Authorization` **and** `headerName`, then sets `headerName: headerValue`.

### 2.2 `GET :8080/status` Endpoint (`egress-proxy/proxy.go`)

- Reserve `"status"` alongside `"healthz"` in `ParseConfig` (`r.ID == "healthz" || r.ID == "status"`).
- `GET /status` returns `200 OK` with `Content-Type: application/json`:
  ```json
  {"missingSecrets":["CLOUDFLARE_API_TOKEN","DEV_SETUP_GITHUB_PAT"]}
  ```
- Computed by checking `p.lookupEnv(envName)` for every route in `p.cfg.InjectRoutes`: if `!ok || val == ""`, include `envName` (sorted, deduplicated). Secret **values** are never read into the response or logged.

### 2.3 Updated `base/mcp/check-secrets.sh`

Replace the `/etc/dev-setup/secrets` + `printenv` check for proxy-managed secrets with a query to `egress-proxy`:
```sh
#!/bin/sh
set -eu
STATUS_URL=${DEV_SETUP_PROXY_STATUS_URL:-http://egress-proxy:8080/status}
body=$(curl -fsS --max-time 2 "$STATUS_URL" 2>/dev/null || true)
# Extract missing secret names (JSON array of [A-Z0-9_] strings) without requiring jq/node
```
- For each missing name, print a clear warning:
  `dev-setup: WARNING: secret <NAME> is not set in egress-proxy. Export <NAME> on the host and recreate the Compose stack; never pass real secrets into dev via remoteEnv.`
- Keep `check-secrets.sh` strictly POSIX sh + `curl` (already installed by `base/install.sh packages`) so it requires zero Node or `jq` on any Variant.

---

## 3. Pure Toolchain Variants

### 3.1 `variants/node/Dockerfile`

- Remove `ARG CLAUDE_CODE_VERSION`, `ARG CODEX_VERSION`, `ARG AGENT_KITS`, their `LABEL`s, and the `kits/{claude,codex}/install.sh` `RUN` step.
- Retain:
  - Digest-pinned `node:24-bookworm-slim`
  - `ARG PNPM_VERSION` + ADR-0001 `npm install -g --ignore-scripts pnpm@${PNPM_VERSION}`
  - `base/install.sh packages` and `base/install.sh setup` (copies `post-start.sh`, `check-secrets.sh`, `dev-setup-scrub.sh`, `gitconfig`, `/opt/dev-setup/manifests/{base,node}.json`, strips setuid/setgid)
  - `USER node`, `WORKDIR /workspace`, `ENV GIT_CONFIG_GLOBAL=/etc/dev-setup/gitconfig`
- Remove `kits/claude/install.sh` and `kits/codex/install.sh` once migrated.

---

## 4. `extension-builder` OCI Image & Build-Time Seam

### 4.1 Module Seam

`extension-builder` is a **thin adapter** over `skills/dev-container/scripts/extensions/` (zero duplicated validation or rendering logic). If Ticket 10 rewrites the host CLI into a static Go binary, that same binary drops straight into this seam as a `FROM scratch` `extension-builder` image without changing `.devcontainer/Dockerfile` or any project contract.

### 4.2 Image Layout (`extension-builder/`)

- `extension-builder/Dockerfile`:
  - Digest-pinned `node:24-bookworm-slim` + `git` + `ca-certificates` (no `pnpm` needed, no setuid bits).
  - Copies `skills/dev-container/scripts/extensions/` + `extension-builder/cli.mjs` + pinned `ajv` runtime dependency from `skills/dev-container/scripts/` lockfile.
  - `ENTRYPOINT ["node", "/opt/extension-builder/cli.mjs"]`.

### 4.3 CLI Interface (`extension-builder/cli.mjs`)

```
extension-builder \
  --input /in/extensions.resolved.json \
  --kits-etc /etc/dev-setup/kits \
  --out /out \
  [--git-cache /root/.cache/dev-setup-git] \
  [--git-pat-file /run/secrets/git_pat]
```

Input schema (`/in/extensions.resolved.json`, generated by host `assemble`):
```json
{
  "agents": ["claude", "codex"],
  "gatewayUrl": "http://mcp-gateway:8090/mcp",
  "extensions": [ /* merged Base + Variant + Kit + Project extension entries */ ]
}
```

Behavior:
1. Reads `/in/extensions.resolved.json` and validates all entries with `validateManifest()`.
2. Reads Agent policy templates from `--kits-etc/<agent>/` (`managed-settings.json` for `claude`, `config.toml` for `codex`) for each active Agent.
3. Fetches git-backed `skill`, `plugin`, and `hook` entries by exact 40-char SHA:
   - Uses `--git-cache` as a bare object mirror per repo URL (safe across builds because every checkout is pinned to an immutable 40-char SHA, so adding/bumping one skill never re-clones unchanged repos).
   - If `--git-pat-file` exists and is non-empty, passes the token to `git` via an in-memory `GIT_CONFIG_PARAMETERS` / ephemeral `http.extraHeader` env var for that single `git` invocation only (never written to `.git/config`, cache, or `/out`).
4. Renders `/out/` with normalized root-owned `0755`/`0644` permissions:
   - `/out/etc/claude-code/{managed-settings.json,managed-mcp.json,.claude/skills/...}` (when `claude` active)
   - `/out/etc/codex/{config.toml,skills/...}` (when `codex` active)
   - `/out/opt/dev-setup/marketplaces/...` and `/out/opt/dev-setup/hooks/...`
5. Never generates `egress-proxy.json` or `mcp-gateway.json` (those are owned by host `assemble` and mounted `:ro` into the sidecars).

---

## 5. Host Assembler & Renderers (`skills/dev-container/scripts/`)

### 5.1 `kit-loader.mjs` Changes

- Update `validateKit()` for the new `type`-discriminated schema, `overlay` digest ref check, `requiresVariant`, `loginVolume.target`, and `secrets[]`.
- Add `expandKitSecrets(kit)`:
  - For each entry in `kit.secrets`:
    1. Emit `injectRoute`: `{ id: s.routeId, upstream: s.upstream, ...(s.allowedPathRegex ? { allowedPathRegex: s.allowedPathRegex } : {}), auth: expandAuth(s) }` where `bearer` maps to `{ type: "bearer", tokenEnv: s.name }`, `basic` maps to `{ type: "basic", username: s.auth.username, passwordEnv: s.name }`, and `header` maps to `{ type: "header", header: s.auth.header, tokenEnv: s.name }`.
    2. Add `egressProxyEnv[s.name] = "\${" + s.name + ":-}"`.
    3. Add `kitDevEnv[s.name] = "proxy-managed"`.
    4. If `s.baseUrlEnv` is set, add `kitDevEnv[s.baseUrlEnv] = "http://egress-proxy:8080/" + s.routeId`.
    5. Do **not** add `s.upstream` host to `allowDomains`.
- Check `requiresVariant`: fail closed if `kit.requiresVariant` is set and does not include `variant`.
- Track `overlays` (ordered list of `{ name, type, image, policyPath }` for every selected Kit with `overlay`) and `hasPrivateExtensions` (`mergedExtensions.extensions.some(e => e.private === true)`).
- Remove `devFeature` handling completely.

### 5.2 New Module: `dockerfile-render.mjs`

Single-responsibility, pure deterministic renderer (`renderDevDockerfile(plan) -> string`):

```dockerfile
# Generated by dev-container assemble (ADR-0009). Do not edit by hand.
# syntax=docker/dockerfile:1.7

FROM ghcr.io/valerid/dev-setup/extension-builder@sha256:... AS ext-builder
COPY --from=ghcr.io/valerid/dev-setup/kits/claude:2.1.310@sha256:... /etc/dev-setup/kits/ /etc/dev-setup/kits/
COPY extensions.resolved.json /in/extensions.resolved.json
RUN --mount=type=cache,target=/root/.cache/dev-setup-git \
    --mount=type=secret,id=git_pat,required=false \
    node /opt/extension-builder/cli.mjs \
      --input /in/extensions.resolved.json \
      --kits-etc /etc/dev-setup/kits \
      --out /out \
      --git-cache /root/.cache/dev-setup-git \
      --git-pat-file /run/secrets/git_pat

FROM ghcr.io/valerid/dev-setup/node@sha256:...
USER root
COPY --from=ghcr.io/valerid/dev-setup/kits/claude:2.1.310@sha256:... / /
COPY --from=ghcr.io/valerid/dev-setup/kits/cloudflare:4.14.0@sha256:... / /
COPY --from=ext-builder /out/ /
RUN mkdir -p /home/node/.claude && chown node:node /home/node/.claude
USER node
```

Notes:
- `--mount=type=secret,id=git_pat,required=false` is only emitted in the `RUN` step when `plan.hasPrivateExtensions` is `true` (matching the conditional `build.secrets` stanza in `docker-compose.yml`).
- If `plan.loginVolumes` is empty, the `mkdir`/`chown` `RUN` line is omitted.
- Pure function with zero filesystem side effects — trivial to snapshot-test in Tier 1.

### 5.3 `compose-render.mjs` & `assembler.mjs` Changes

- **`compose-render.mjs`:**
  - `services.dev`: replace `image: plan.devImage` with:
    ```yaml
    build:
      context: .
      dockerfile: Dockerfile
      # Only emitted when plan.hasPrivateExtensions === true:
      secrets:
        - git_pat
    ```
  - Top-level `secrets:` block emitted **only** when `plan.hasPrivateExtensions === true`:
    ```yaml
    secrets:
      git_pat:
        environment: DEV_SETUP_GITHUB_PAT
    ```
  - Sidecar config mounts change from `./generated/egress-proxy.json` / `./generated/mcp-gateway.json` to `./egress-proxy.json` and `./mcp-gateway.json`.
  - Remove the 5 `./generated/{claude,codex,marketplaces,hooks,secrets}` volume mounts from `dev` (now baked read-only root-owned into the `dev` image via `COPY --from=ext-builder /out/ /`).
  - Remove `resolveLocalDevFeature()` and `syncLocalFeatures()`.
  - `renderDevcontainerJson()`: remove `features` emission (no local Dev Container Features).
- **`assembler.mjs`:**
  - Stop calling `renderHostExtensions()` (zero host `git` calls during `assemble`).
  - Atomically write:
    1. `.devcontainer/extensions.json` (if missing)
    2. `.devcontainer/extensions.resolved.json`
    3. `.devcontainer/egress-proxy.json`
    4. `.devcontainer/mcp-gateway.json` (only if `plan.hasGateway`; delete stale file if removed)
    5. `.devcontainer/Dockerfile`
    6. `.devcontainer/docker-compose.yml`
    7. `.devcontainer/devcontainer.json`
  - Clean up any legacy `.devcontainer/generated/` or `.devcontainer/features/` directories when migrating an existing project.
- **`templates/node/`:** Update starter template to the new minimal layout (`Dockerfile`, `docker-compose.yml`, `devcontainer.json`, `extensions.json`, `extensions.resolved.json`, `egress-proxy.json`) with zero `generated/` directory.

---

## 6. CI Publishing, `cosign` Signing, and Renovate

### 6.1 Change Discovery (`scripts/ci-changes.sh`)

Extend `scripts/ci-changes.sh` to discover:
- **Overlay Kits:** `kits/*/Dockerfile` (explicitly skipping `kits/_*`).
- **`extension-builder`:** `extension-builder/Dockerfile` (triggered when `extension-builder/*` or `skills/dev-container/scripts/extensions/*` changes).
- **Tighter blast radius:** changing `kits/<name>/*` only rebuilds/publishes that specific Kit (not every Variant image, since Variants no longer bake in Agents!). Changing `base/*` still triggers Variant rebuilds.

### 6.2 Workflow Jobs (`.github/workflows/ci.yml`)

- **`build-kits` / `publish-kits`** (matrix over changed overlay Kits):
  - Multi-arch build (`linux/amd64`, `linux/arm64`) using QEMU + `docker/build-push-action`.
  - Runs `scripts/check-kit-overlay.sh` before publishing.
  - On `main`: publishes `ghcr.io/valerid/dev-setup/kits/<name>:<version>` (and `:latest`), signs digest with keyless `cosign` (`--certificate-identity-regexp` pinned to `ci.yml@refs/heads/main`), and attaches SBOM + SLSA provenance attestations.
- **`publish-extension-builder`**:
  - Builds and publishes `ghcr.io/valerid/dev-setup/extension-builder` (multi-arch), signed with `cosign`.
- **`scripts/check-pins.sh` & `renovate.json`**:
  - Extend `check-pins.sh` to check base image digests in `kits/*/Dockerfile` and `extension-builder/Dockerfile`.
  - Add Renovate regex/Dockerfile managers for `kits/*/Dockerfile`, `extension-builder/Dockerfile`, and overlay digests in `kits/*/kit.json`.

---

## 7. Testing Strategy (4-Tier Pyramid)

Following [docs/agents/testing.md](../../docs/agents/testing.md):

| Tier | Scope & Concrete Tests |
|---|---|
| **Tier 1 (Zero Docker, every edit)** | - `go test ./...` in `egress-proxy/`: `header` auth injection + stripping, `GET /status` missing-secret names (zero values), reserved `"status"` routeId.<br>- `kits/kit.schema.json` + `kit-loader.mjs` unit tests: discriminated `agent`/`cli`/`service` validation, `requiresVariant` rejection, `secrets[]` expansion (and assertion that `upstream` is NOT added to `allowDomains`), `kits/_template/*` validation.<br>- `dockerfile-render.mjs` & `compose-render.mjs` snapshot tests: stage order, Kit policy template `COPY --from`, conditional `build.secrets` (omitted for public-only, emitted for `private: true`), zero `./generated/` or `./features/`.<br>- `extension-builder/cli.mjs` in-process unit test against local bare git fixtures.<br>- `tests/ci-changes.test.mjs`, `tests/pins.test.mjs`, `tests/renovate.test.mjs`, `sh -n` on `base/mcp/check-secrets.sh` and `scripts/check-kit-overlay.sh`. |
| **Tier 2 (Scoped component smoke, 1–2 containers)** | - Build `kits/claude`, `kits/codex`, `kits/cloudflare` overlays and run `scripts/check-kit-overlay.sh` (prefix + zero-setuid + symlink check).<br>- Run `claude --version` and `codex --version` layered onto a non-Node `debian:bookworm-slim` image (proving zero Node dependency).<br>- Run `wrangler --version` layered onto `variants/node`.<br>- `egress-proxy` + `curl` smoke verifying `header` auth injection and `GET /status` + `check-secrets.sh` warning output. |
| **Tier 3 (Shared-stack integration, 1 Compose stack)** | - Build and boot an assembled Compose stack (`node` + `claude` + `cloudflare` + `playwright` + pinned skill/plugin/hook) via Docker only (zero host Node/git), proving `INV-1`–`INV-9`, zero `codex`, `openai.com` blocked, Cloudflare Bearer injection, Playwright WS connectivity, and private-repo BuildKit secret fetch with zero `git_pat` in `docker history` or final `dev` image. |
| **Tier 4 (CI matrix)** | - Full multi-arch Kit + `extension-builder` + Variant + Template build/test/sign matrix on PR & `main`. |

---

## 8. Implementation Slices

1. **`egress-proxy` `header` auth + `GET /status` + `check-secrets.sh`** — standalone Go + POSIX sh slice; Tier 1 Go tests + Tier 2 curl smoke.
2. **Kit schema v2 (`type` discriminator + `secrets[]`) & `kit-loader.mjs`** — update `kits/kit.schema.json`, `kits/_template/`, `kits/README.md`, `kit-loader.mjs`, and Tier 1 unit tests.
3. **`FROM scratch` Kit overlays (`claude`, `codex`, `cloudflare`) + `check-kit-overlay.sh`** — add `kits/{claude,codex,cloudflare}/Dockerfile`, remove `kits/{claude,codex}/install.sh` and `kits/cloudflare/feature/`, and strip Agents from `variants/node/Dockerfile`.
4. **`extension-builder` image & CLI** — add `extension-builder/{Dockerfile,cli.mjs}` wrapping `skills/dev-container/scripts/extensions/` with git cache + BuildKit `git_pat` secret support.
5. **Host assembler & renderers (`dockerfile-render.mjs`, `compose-render.mjs`, `assembler.mjs`, `templates/node/`)** — emit minimal `.devcontainer/` layout, remove `./generated/` and `syncLocalFeatures`, update skill & Compose tests.
6. **CI multi-arch Kit & `extension-builder` pipeline + Renovate + Tier 3 smoke** — update `scripts/ci-changes.sh`, `.github/workflows/ci.yml`, `scripts/check-pins.sh`, `renovate.json`, and end-to-end Tier 3 smoke tests.
