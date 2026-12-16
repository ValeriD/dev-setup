---
type: technical-design
status: proposed
touches:
  - base
  - egress-proxy
  - mcp-gateway
  - kits
  - installer
  - templates
  - variants
  - skills/dev-container
adrs:
  - ADR-0006
  - ADR-0007
  - ADR-0008
---

# Technical Design: Modular Multi-Container Sandbox

## Design capsule

Move from a single-container devcontainer with root `dnsmasq`/`nftables` to a Docker Compose sandbox assembled on the host from a slim **Variant** and user-selected **Kits**:
- **`egress-proxy`** (small Go binary in a distroless/scratch image): the sole container bridging `sandbox-net` (`internal: true`) to `egress-net`. Enforces L7 TLS SNI `CONNECT` allowlisting (443 only) and reverse-proxy secret injection (`http://egress-proxy:8080/<route>/...`) so real Named Secrets never enter `dev` or `mcp-gateway`.
- **`mcp-gateway`** (optional sidecar, included only when stdio MCPs exist): runs pinned npm/uvx stdio MCP servers isolated from `~/.claude`, `~/.codex`, and `/workspace`, exposing them over internal HTTP/SSE (`mcp-remote`) and routing outbound calls through `egress-proxy`.
- **`kits/<name>/kit.json`**: declarative capability bundles (optional CLI feature/layer, optional sidecar fragment, egress domains, secret-injection routes, and Agent Extensions) assembled by the host `/dev-container` CLI into `.devcontainer/docker-compose.yml`, `devcontainer.json`, `egress-proxy.json`, and `extensions.json`.
- **`dev`**: runs with `--cap-drop=ALL`, `no-new-privileges`, zero root startup, zero `dnsmasq`/`nftables`, and zero real secrets.

## Existing shape

- `base/egress/` runs `start.sh` as root (`NET_ADMIN`, `NET_RAW`, `DAC_READ_SEARCH`) to manage `dnsmasq` + `nftables` inside the single dev container.
- `installer/` runs inside the dev container at build time (`--mode build`) and boot time (`--mode start`), requiring Node + `pnpm` in every Variant image.
- `templates/node/.devcontainer/devcontainer.json` is single-image, passes `${localEnv:*}` real secrets directly into `remoteEnv` of `dev`, and mounts 4 read-only overlays.
- `skills/dev-container/scripts/` renders the Template, verifies images with `cosign`, inspects extensions, and reports live status.

---

## 1. Container & Network Topology

Every Consuming Project gets a generated `.devcontainer/docker-compose.yml`:

```yaml
networks:
  sandbox-net:
    internal: true          # Kernel-enforced: NO default gateway to internet
  egress-net:
    internal: false         # Attached ONLY to egress-proxy

services:
  egress-proxy:
    image: ghcr.io/valerid/dev-setup/egress-proxy@sha256:...
    read_only: true
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    networks: [sandbox-net, egress-net]
    volumes:
      - ./generated/egress-proxy.json:/etc/egress-proxy/config.json:ro
    environment:
      # Real secret values live ONLY here (expanded from host env at compose up)
      DEV_SETUP_GITHUB_PAT: ${DEV_SETUP_GITHUB_PAT:-}
      CLOUDFLARE_API_TOKEN: ${CLOUDFLARE_API_TOKEN:-}

  mcp-gateway:              # Included only when stdio MCPs are declared
    image: ghcr.io/valerid/dev-setup/mcp-gateway@sha256:...
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    networks: [sandbox-net]
    depends_on:
      egress-proxy: { condition: service_healthy }
    volumes:
      - ./generated/mcp-gateway.json:/etc/mcp-gateway/config.json:ro
    environment:
      HTTPS_PROXY: http://egress-proxy:3128
      NO_PROXY: localhost,127.0.0.1,egress-proxy,playwright

  dev:
    image: ghcr.io/valerid/dev-setup/node@sha256:...
    user: node
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    mem_limit: 8g
    pids_limit: 2048
    networks: [sandbox-net]
    depends_on:
      egress-proxy: { condition: service_healthy }
    environment:
      HTTPS_PROXY: http://egress-proxy:3128
      HTTP_PROXY: http://egress-proxy:3128
      NO_PROXY: localhost,127.0.0.1,egress-proxy,mcp-gateway,playwright
      DEV_SETUP_GITHUB_PAT: proxy-managed
      CLOUDFLARE_API_TOKEN: proxy-managed
      CLOUDFLARE_API_BASE_URL: http://egress-proxy:8080/cloudflare
    volumes:
      - ..:/workspace
      - ../.git/hooks:/workspace/.git/hooks:ro
      - ../.git/config:/workspace/.git/config:ro
      - ../.devcontainer:/workspace/.devcontainer:ro
      - ../.vscode:/workspace/.vscode:ro
      - claude-login:/home/node/.claude
      - codex-login:/home/node/.codex
```

## 2. `egress-proxy` Contract (Single Tiny Go Binary)

Why Go: compiles to a ~6 MB static binary in a `scratch`/`distroless` image, zero runtime dependencies, stdlib `net/http` + TLS SNI inspection, fast startup, easy unit tests.

### Two Listeners
1. **`:3128` — L7 HTTPS `CONNECT` Allowlist Proxy:**
   - Accepts `CONNECT <host>:443` only (rejects port 80 and all non-443 ports).
   - Rejects raw IP literals (IPv4 and IPv6).
   - Verifies `<host>` matches the configured `allowDomains` list (exact or subdomain).
   - Peeks the TLS `ClientHello` SNI extension on the tunnelled stream and **asserts `SNI == CONNECT host`** (closes the shared CDN IP / SNI mismatch bypass completely).
   - Rejects plain HTTP proxy requests (no plaintext egress).
2. **`:8080` — Secret-Injecting Reverse Proxy:**
   - Routes `/<route-id>/*` to an exact upstream HTTPS origin (`https://api.cloudflare.com`, `https://github.com`, etc.) with verified upstream TLS.
   - Enforces optional `allowedPathRegex` (for GitHub: `^/<owner>/<repo>(\.git)?/(info/refs|git-upload-pack|git-receive-pack)$` — blocks Gists, API token abuse, and foreign repos!).
   - Strips any incoming dummy auth header from `dev`/`mcp-gateway` and injects the real header from `egress-proxy`'s own environment (`Authorization: Bearer $ENV` or HTTP Basic `x-access-token:$PAT` for git).
   - Exposes `/healthz` for Compose `service_healthy` gating (fail closed: `dev` never starts if `egress-proxy` fails config validation).

### Config Schema (`egress-proxy.json`)
```json
{
  "allowDomains": [
    "registry.npmjs.org",
    "github.com",
    "anthropic.com",
    "claude.ai",
    "claude.com",
    "openai.com",
    "chatgpt.com",
    "api.cloudflare.com"
  ],
  "injectRoutes": [
    {
      "id": "github",
      "upstream": "https://github.com",
      "allowedPathRegex": "^/ValeriD/my-repo(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$",
      "auth": { "type": "basic", "username": "x-access-token", "passwordEnv": "DEV_SETUP_GITHUB_PAT" }
    },
    {
      "id": "cloudflare",
      "upstream": "https://api.cloudflare.com",
      "auth": { "type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN" }
    }
  ]
}
```

## 3. `mcp-gateway` Contract

- Image ships Node 24 + `pnpm` (and optionally `uv` for Python MCPs) under the ADR-0001 supply-chain policy.
- Reads `/etc/mcp-gateway/config.json` listing pinned stdio MCP servers (`npm@exact`).
- Installs them at startup (or cached volume) via `pnpm` through `HTTPS_PROXY=http://egress-proxy:3128`.
- Bridges each stdio MCP server onto an HTTP/SSE endpoint (`http://mcp-gateway:8090/mcp/<name>`).
- `dev`'s Claude (`managed-mcp.json`) and Codex (`config.toml`) point every stdio MCP at `http://mcp-gateway:8090/mcp/<name>` as an HTTP MCP server — so Agents inside `dev` never spawn npm MCP processes directly!
- Any API calls made by MCP servers use `egress-proxy` reverse-proxy URLs (`http://egress-proxy:8080/<route>`) so `mcp-gateway` also holds zero real secrets.

## 4. Composable Kit Format (`kits/<name>/kit.json`)

```json
{
  "name": "playwright",
  "description": "Isolated Playwright browser sidecar + MCP server (no Chromium in dev container)",
  "params": {
    "version": { "type": "string", "detectFrom": "package.json:@playwright/test" }
  },
  "sidecar": {
    "service": "playwright",
    "image": "mcr.microsoft.com/playwright:v${param:version}-noble",
    "command": ["npx", "-y", "playwright@${param:version}", "run-server", "--port", "3000", "--host", "0.0.0.0"],
    "networks": ["sandbox-net"],
    "cap_drop": ["ALL"],
    "init": true
  },
  "devEnv": {
    "PW_TEST_CONNECT_WS_ENDPOINT": "ws://playwright:3000/"
  },
  "egress": [],
  "injectRoutes": [],
  "extensions": [
    {
      "kind": "mcp",
      "name": "playwright",
      "agents": ["claude", "codex"],
      "source": { "npm": "@playwright/mcp", "version": "..." }
    }
  ]
}
```

And a CLI + secret-injection Kit (`kits/cloudflare/kit.json`):

```json
{
  "name": "cloudflare",
  "description": "Cloudflare wrangler CLI + proxy-injected API token + Cloudflare MCP",
  "devFeature": "./kits/cloudflare/feature",
  "devEnv": {
    "CLOUDFLARE_API_TOKEN": "proxy-managed",
    "CLOUDFLARE_API_BASE_URL": "http://egress-proxy:8080/cloudflare"
  },
  "egress": ["api.cloudflare.com"],
  "injectRoutes": [
    {
      "id": "cloudflare",
      "upstream": "https://api.cloudflare.com",
      "auth": { "type": "bearer", "tokenEnv": "CLOUDFLARE_API_TOKEN" }
    }
  ],
  "extensions": []
}
```

## 5. Host Assembler & Migration Path

1. **Host CLI (`/dev-container`)** gains `assemble` (or extends `render-template`): reads Variant + selected Kits + `.devcontainer/extensions.json`, validates all schemas and Pinned Refs, and writes:
   - `.devcontainer/docker-compose.yml`
   - `.devcontainer/devcontainer.json` (pointing at `dockerComposeFile` + `service: dev`)
   - `.devcontainer/generated/egress-proxy.json`
   - `.devcontainer/generated/mcp-gateway.json` (when stdio MCPs exist)
2. **Migration phases (incremental, low risk):**
   - **Phase 1:** Build & test `egress-proxy` (Go binary + unit tests + container tests for SNI check, port-80 block, GitHub repo-scoped PAT injection).
   - **Phase 2:** Switch `templates/node/` to Compose (`dev` + `egress-proxy`), strip root/`dnsmasq`/`nftables`/`NET_ADMIN` from `base/` and `variants/node/`, verify all existing acceptance tests pass.
   - **Phase 3:** Build `mcp-gateway` sidecar and migrate `kind: "mcp"` delivery to HTTP/SSE over `sandbox-net`.
   - **Phase 4:** Implement Kit schema + Host Assembler + first two reference Kits (`kits/playwright`, `kits/cloudflare`), then add first non-Node Variant (`variants/python`).
