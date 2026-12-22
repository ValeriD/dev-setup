# Building a Service Kit

Follow the shared sidecar invariants (`INV-1` no network but `internal-net`, `cap_drop: [ALL]`, `no-new-privileges:true`, zero `docker.sock`, pinned image, no `${...}` host-env expansions in `devEnv`) in [catalog/kits/README.md](../../../catalog/kits/README.md) and [catalog/kits/kit.schema.json](../../../catalog/kits/kit.schema.json). Reference implementation: [catalog/kits/playwright/](../../../catalog/kits/playwright/).

## Service-specific requirements

1. **`kit.json`** (from `catalog/kits/_template/service/kit.json`):
   - `sidecar`:
     - `service`: lower-case Compose service name (never `dev`, `egress-proxy`, or `mcp-gateway`).
     - `image`, or `build` when packages must be baked onto a digest-pinned base. `network_mode: "service:dev"` only when clients must be on `dev`'s localhost. See the field highlights in the Kit README; `catalog/kits/playwright/` uses both.
     - Hardening: add `read_only`, `tmpfs`, `user`, `shm_size`, `mem_limit`, `pids_limit`, and `healthcheck` where the service supports them.
   - **Local dev-only credentials** (e.g., Postgres/MySQL/Redis password): declare them as non-secret literal strings in `sidecar.environment` and matching `devEnv` (never `${...}` host-env expansions, which `kit-loader.mjs` rejects under `INV-3`). Reserve `secrets[]` exclusively for external API tokens injected by **Egress Proxy**.
   - `params` (optional): use when the sidecar image version must track a project dependency (e.g., `detectFrom: "package.json:<pkg>"` + `pattern` regex + optional `default`).
   - `devEnv`: non-sensitive internal connection info for `dev` (e.g., `http://<service>:<port>` or `ws://<service>:<port>/`); `${param:<key>}` substitution is allowed.
   - `image` (optional): include a `FROM scratch` **Kit Image** + `Dockerfile` only when `dev` also needs a companion client binary (follow [cli.md](cli.md) and run `scripts/check-kit-image.sh`). Otherwise omit `image` and ship `kit.json` only.
   - `addons[]` (optional): companion MCP server(s) or skills with exact **Pinned Refs** (pass any `devEnv` keys the MCP needs in `env[]`).

2. **Verification**:
   - When shipping `kit.json` only (no `Dockerfile`), `scripts/check-kit-image.sh` does not apply; verify generated `docker-compose.yml` hardening, `devEnv`, `params` auto-detection, and `mcp-gateway.json` in Tier 1 `assembleProject()` tests.
   - **Optional Tier 2 sidecar boot check**: when adding hardening such as `read_only`, `user`, or `tmpfs`, create a temporary `--internal` Docker network, start the sidecar container alone with those exact flags, wait for its `healthcheck` (or ready log), and remove only the container and network afterward.
