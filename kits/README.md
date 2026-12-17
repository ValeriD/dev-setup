# Kits

A **Kit** is a self-contained, composable capability declared under `kits/<name>/kit.json` and validated against [`kits/kit.schema.json`](./kit.schema.json) (Draft-07 JSON Schema, ADR-0008, ADR-0009).

Directories prefixed with `_` (such as [`_template/`](./_template/)) are ignored by Kit discovery and CI publishing.

## Kit Types

Every `kit.json` requires `"name"`, `"type"`, `"version"` (exact semver), and `"description"`, plus type-specific fields enforced by `kits/kit.schema.json`:

| Type | Required fields | Optional fields | Purpose |
|---|---|---|---|
| `agent` | `overlay`, `loginVolume`, `policyPath` | `devEnv`, `egress`, `secrets`, `extensions`, `notes` | AI Agent CLI + wrapper + default policy + OAuth login volume (e.g. `claude`, `codex`) |
| `cli` | `overlay` | `requiresVariant`, `devEnv`, `egress`, `secrets`, `extensions`, `notes` | Standalone or Variant-scoped CLI tool overlay (e.g. `cloudflare`, `terraform`, `gh`) |
| `service` | `sidecar` | `overlay`, `requiresVariant`, `params`, `devEnv`, `egress`, `secrets`, `extensions`, `notes` | Isolated Compose sidecar on `sandbox-net` (e.g. `playwright`, `postgres`, `redis`) |

Field highlights:
- **`overlay`**: Digest-pinned OCI overlay ref `ghcr.io/valerid/dev-setup/kits/<name>:<version>@sha256:<64 hex>`.
- **`loginVolume`**: `{ "name": "<vol>", "target": ".<dir>" }` — mounted at `/home/<variantUser>/<target>`.
- **`policyPath`**: Absolute path strictly under `/etc/dev-setup/kits/<name>/`.
- **`requiresVariant`**: Non-empty array of compatible Variant names (e.g. `["node"]` for JS-only CLIs). Assembly fails closed on mismatch.
- **`sidecar`**: Must attach exclusively to `sandbox-net` (`INV-1`), drop `ALL` capabilities, set `no-new-privileges:true`, never mount `docker.sock` (`INV-6`), and pin its image by digest or concrete non-`:latest` tag.

## Unified Secret Wiring (`secrets[]`)

Declare external proxy-injected Named Secrets **once** in `secrets[]` (local dev-only sidecar credentials belong in `devEnv` + `sidecar.environment`):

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

Supported `auth` types:
- `{ "type": "bearer" }` — injects `Authorization: Bearer <secret>`
- `{ "type": "basic", "username": "<user>" }` — injects `Authorization: Basic <base64(user:secret)>`
- `{ "type": "header", "header": "<Header-Name>" }` — injects `<Header-Name>: <secret>` (forbids `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`)

Rules:
- `routeId` must not be `"healthz"` or `"status"`.
- `baseUrlEnv` is optional; when set, `dev` (and any stdio MCP declaring it in `env`) receives `<baseUrlEnv>=http://egress-proxy:8080/<routeId>`.
- `egress-proxy` alone receives `${<name>:-}` from the host environment; `dev` and `mcp-gateway` receive `<name>=proxy-managed` (`INV-3`).
- `upstream` is **not** auto-added to `allowDomains`: the `:8080` inject listener dials `upstream` directly without opening an unauthenticated `:3128` `CONNECT` tunnel that would bypass `allowedPathRegex`. Declare direct hosts explicitly in `egress[]` only if needed.
- Missing host secrets are reported by `egress-proxy` `GET :8080/status` (names only, zero values) and surfaced at container start by `base/mcp/check-secrets.sh`.

## `FROM scratch` OCI Overlay Contract

Every `agent` and `cli` Kit (and any `service` Kit with `overlay`) ships a multi-stage `Dockerfile` ending in `FROM scratch` with **additive-only** files strictly under three reserved prefixes:

- `/usr/local/bin/<tool>` — executable binary or POSIX wrapper (`0755`, root-owned)
- `/opt/dev-setup/kits/<name>/` — Kit-private libraries/bundles (`0755`/`0644`, root-owned)
- `/etc/dev-setup/kits/<name>/` — default policy/config templates (`0644`, root-owned)

Requirements:
- **Zero setuid/setgid bits:** normalize permissions and strip setuid/setgid (`chmod -R u=rwX,go=rX /rootfs && find /rootfs -type f \( -perm -4000 -o -perm -2000 \) -exec chmod a-s {} +`).
- **Never overwrite OS files** (`/etc/passwd`, `/etc/profile`, shared system libs) and never ship absolute symlinks pointing outside the three allowed prefixes.
- **Multi-arch & ABI:** publish multi-arch OCI manifests (`linux/amd64`, `linux/arm64`) with a glibc/Debian Bookworm+ (or static) ABI contract. `agent` Kits should prefer standalone native binaries so they run on non-Node Variants (`python`, `go`, `rust`).
- **Self-contained JS/pnpm overlays:** JS-only `cli` Kits (e.g. `wrangler`) declare `"requiresVariant": ["node"]`, install with ADR-0001 `pnpm` policy and `--config.node-linker=hoisted` under `/opt/dev-setup/kits/<name>/` (no dangling store/absolute symlinks), and expose a tiny POSIX wrapper at `/usr/local/bin/<tool>`:
  ```sh
  #!/bin/sh
  exec node /opt/dev-setup/kits/<name>/node_modules/.bin/<tool> "$@"
  ```

## Starter Templates & CI Publishing

Copy a starter from [`kits/_template/`](./_template/):
- [`kits/_template/agent/`](./_template/agent/) — `kit.json` + `Dockerfile`
- [`kits/_template/cli/`](./_template/cli/) — `kit.json` + `Dockerfile`
- [`kits/_template/service/`](./_template/service/) — `kit.json`

On `main`, CI builds changed `kits/*/Dockerfile` overlays for `linux/amd64` and `linux/arm64`, verifies the overlay prefix/setuid/symlink contract, publishes `ghcr.io/valerid/dev-setup/kits/<name>:<version>`, signs the digest with keyless `cosign`, and attaches SBOM + SLSA provenance attestations.
