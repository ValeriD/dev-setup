# Building a CLI Kit

Follow the shared `FROM scratch` Kit Image contract, staging prefixes, setuid-stripping rules, and unified `secrets[]` wiring in [catalog/kits/README.md](../../../catalog/kits/README.md) and [catalog/kits/kit.schema.json](../../../catalog/kits/kit.schema.json). Reference implementation: [catalog/kits/cloudflare/](../../../catalog/kits/cloudflare/).

## CLI-specific requirements

1. **`kit.json`** (from `catalog/kits/_template/cli/kit.json`):
   - `requiresToolchain`: set (e.g. `["node"]`) whenever the CLI depends on a **Toolchain** runtime; omit for standalone native binaries.
   - `secrets[]`: declare external API tokens once with a bare `https://host` `upstream`, `auth`, optional `baseUrlEnv`, and tightest `allowedPathRegex`. If the CLI lacks a `baseUrlEnv` override, ensure that trade-off was explicitly approved in Step 3.
   - `egress[]`: only non-secret direct hosts required over `:3128` `CONNECT`.
   - `addons[]`: optional companion MCP server(s) or skills with exact **Pinned Refs** (for stdio MCPs using a Kit Secret, list both the Secret `name` and `baseUrlEnv` in `env[]`).

2. **`Dockerfile`**:
   - Digest-pin the builder `FROM` stage (`scripts/check-pins.sh`) and declare `ARG VERSION=<exact-semver>` matching `kit.json` `version`.
   - **Native binary CLIs**: download and verify the pinned release archive (verify SHA-256 checksum when upstream publishes one) for `TARGETARCH`, install to `/rootfs/usr/local/bin/<tool>` (`0755`), and run `<tool> --version` during build.
   - **JS/Node CLIs** (`requiresToolchain: ["node"]`):
     - Install pinned `ARG PNPM_VERSION` via `npm install -g --ignore-scripts "pnpm@${PNPM_VERSION}"`.
     - Commit `package.json` (the exact version) and its `pnpm-lock.yaml`, and install them into `/rootfs/opt/dev-setup/kits/<name>/` with `pnpm install --frozen-lockfile --prod --config.node-linker=hoisted`, so that indirect dependencies are locked too, under the ADR-0001 supply-chain env vars (`pnpm_config_minimum_release_age=10080`, `pnpm_config_minimum_release_age_strict=true`, `pnpm_config_trust_policy=no-downgrade`, `pnpm_config_strict_dep_builds=true`, `pnpm_config_block_exotic_subdeps=true`).
     - Expose the minimal POSIX wrapper at `/rootfs/usr/local/bin/<tool>` as shown in [catalog/kits/README.md](../../../catalog/kits/README.md).

3. **Renovate**:
   - Add a `customManagers` entry in [renovate.json](../../../renovate.json) tracking `ARG VERSION` in `Dockerfile`, `"version"` in `kit.json`, and the `"image"` tag in `kit.json`.
   - For a JS/Node CLI, add a `packageRules` group like `cloudflare kit`, so that those pins and `package.json` with its lockfile are proposed together.
   - If the `Dockerfile` declares `ARG PNPM_VERSION`, add `/^catalog/kits/<name>/Dockerfile$/` to the existing `pnpm version pinned as a Dockerfile ARG` manager in [renovate.json](../../../renovate.json).
