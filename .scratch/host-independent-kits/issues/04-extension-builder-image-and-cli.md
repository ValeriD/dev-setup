Status: ready-for-agent
Blocked by: 02

# 04: Build `extension-builder` OCI image and build-time rendering CLI

**Spec:** [spec.md](../spec.md) (Section 4)
**Design:** [design.md](../design.md) (Section 4)

## Goal

Package the existing `skills/dev-container/scripts/extensions/` library into a thin, digest-pinned `extension-builder` OCI image that runs during `docker build` (requiring zero Node or `git` on the host), with BuildKit git caching and tmpfs-only BuildKit secret support for private GitHub extension repos.

## Requirements

1. **`extension-builder/cli.mjs`:**
   - Thin CLI adapter over `skills/dev-container/scripts/extensions/` (zero forked validation or rendering logic).
   - Flags: `--input <path>` (`/in/extensions.resolved.json`), `--kits-etc <dir>` (`/etc/dev-setup/kits`), `--out <dir>` (`/out`), optional `--git-cache <dir>`, optional `--git-pat-file <path>`.
   - Reads active `agents`, `gatewayUrl`, and merged `extensions` from `--input`, validates via `validateManifest()`, reads Agent policy templates from `--kits-etc/<agent>/`, fetches git-backed `skill`/`plugin`/`hook` entries by exact 40-char SHA, and renders `/out/` (`etc/claude-code/`, `etc/codex/`, `opt/dev-setup/marketplaces/`, `opt/dev-setup/hooks/`) with root-owned `0755`/`0644` permissions.
   - Never writes `egress-proxy.json`, `mcp-gateway.json`, or `/etc/dev-setup/secrets`.
2. **Git cache & private repo auth (`skills/dev-container/scripts/extensions/fetch.mjs`):**
   - Support an optional bare-mirror cache directory (`--git-cache`) so bumping one skill does not re-clone unchanged repos while still checking out exact 40-char SHAs.
   - Support an optional `--git-pat-file` (e.g. `/run/secrets/git_pat`): pass the token to `git` in-memory via ephemeral `GIT_CONFIG_PARAMETERS` / `http.extraHeader` for that invocation only, never persisting it to disk, git config, cache, or `/out`.
3. **`extension-builder/Dockerfile`:**
   - Digest-pinned `node:24-bookworm-slim` + `git` + `ca-certificates`, zero setuid bits, copies `skills/dev-container/scripts/extensions/`, `extension-builder/cli.mjs`, and pinned `ajv` dep, sets `ENTRYPOINT ["node", "/opt/extension-builder/cli.mjs"]`.

## Verification

- [ ] Tier 1: In-process unit tests for `extension-builder/cli.mjs` against local bare git fixtures verifying rendered `/out/` tree (skills, plugins, hooks, `managed-settings.json`, `managed-mcp.json`, `codex/config.toml`), git cache reuse, and token non-persistence when `--git-pat-file` is provided.
- [ ] Tier 2 (scoped Docker smoke): Build `extension-builder/Dockerfile` and run a minimal multi-stage `docker build` using `--secret id=git_pat` confirming `/out/` renders cleanly and zero token bytes appear in `docker history` or the resulting image filesystem.
