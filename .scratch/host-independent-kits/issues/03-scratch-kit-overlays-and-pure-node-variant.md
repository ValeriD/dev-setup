Status: ready-for-agent
Blocked by: 02

# 03: Build `FROM scratch` Kit overlays (`claude`, `codex`, `cloudflare`) and pure `variants/node`

**Spec:** [spec.md](../spec.md) (Sections 1, 2, 4)
**Design:** [design.md](../design.md) (Sections 1.2, 1.3, 3)

## Goal

Convert `kits/claude`, `kits/codex`, and `kits/cloudflare` into `FROM scratch` OCI overlay Kits, add `scripts/check-kit-overlay.sh` to enforce the overlay contract, migrate `kits/playwright/kit.json` to `type: "service"`, and remove all Agent installation from `variants/node/Dockerfile`.

## Requirements

1. **`scripts/check-kit-overlay.sh`:**
   - POSIX sh verifier taking `<image>` and `<kit-name>`.
   - Inspects the image filesystem (`docker create` + `docker export | tar -tv`) and fails if any file sits outside `/usr/local/bin/`, `/opt/dev-setup/kits/<name>/`, or `/etc/dev-setup/kits/<name>/`, if any setuid/setgid bit is present, or if any absolute symlink points outside the allowed prefixes.
2. **Kit overlays & manifests:**
   - `kits/claude/{Dockerfile,kit.json}` (`type: "agent"`): stages pinned `@anthropic-ai/claude-code` binary, `claude-yolo`, and `/etc/dev-setup/kits/claude/managed-settings.json` into `FROM scratch`. Delete `kits/claude/install.sh`.
   - `kits/codex/{Dockerfile,kit.json}` (`type: "agent"`): stages pinned `@openai/codex` binary, `codex-yolo`, and `/etc/dev-setup/kits/codex/config.toml` into `FROM scratch`. Delete `kits/codex/install.sh`.
   - `kits/cloudflare/{Dockerfile,kit.json}` (`type: "cli"`, `requiresVariant: ["node"]`): installs pinned `wrangler` under `/opt/dev-setup/kits/cloudflare/` using ADR-0001 `pnpm` policy with `--config.node-linker=hoisted`, adds POSIX wrapper `/usr/local/bin/wrangler`, and uses unified `secrets[]` for `CLOUDFLARE_API_TOKEN`. Delete `kits/cloudflare/feature/`.
   - `kits/playwright/kit.json`: update to `type: "service"` with exact `version`.
3. **Pure `variants/node/Dockerfile`:**
   - Remove `ARG CLAUDE_CODE_VERSION`, `ARG CODEX_VERSION`, `ARG AGENT_KITS`, their `LABEL`s, and the Agent Kit `RUN` loop.
   - Retain Node 24, ADR-0001 `pnpm`, `base/install.sh`, and `/opt/dev-setup/manifests/{base,node}.json`.

## Verification

- [ ] Tier 1: `npm run test:unit` and `sh -n scripts/check-kit-overlay.sh` pass.
- [ ] Tier 2 (scoped Docker smoke): Build `kits/claude`, `kits/codex`, and `kits/cloudflare` overlays locally and pass `scripts/check-kit-overlay.sh` on each.
- [ ] Tier 2 (scoped Docker smoke): Layer `kits/claude` and `kits/codex` onto a non-Node `debian:bookworm-slim` image and verify `claude --version` and `codex --version` succeed without Node; layer `kits/cloudflare` onto pure `variants/node` and verify `wrangler --version` succeeds and `claude`/`codex` are absent from bare `variants/node`.
