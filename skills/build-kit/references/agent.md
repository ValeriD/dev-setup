# Building an Agent Kit

Follow the shared `FROM scratch` Kit Image contract, staging prefixes, and setuid-stripping rules in [catalog/kits/README.md](../../../catalog/kits/README.md) and [catalog/kits/kit.schema.json](../../../catalog/kits/kit.schema.json). Reference implementations: [catalog/kits/claude/](../../../catalog/kits/claude/) and [catalog/kits/codex/](../../../catalog/kits/codex/).

## Agent-specific requirements

1. **`kit.json`** (from `catalog/kits/_template/agent/kit.json`):
   - `loginVolume`: `{ "name": "<name>-login", "target": ".<dir>" }` for OAuth persistence across recreates.
   - `policyPath`: absolute path strictly under `/etc/dev-setup/kits/<name>/` pointing to the default managed policy file shipped in the Kit Image.
   - `egress[]`: minimal lower-case hostnames required for API + OAuth login. Verify embedded/documented URLs from the pinned binary or official docs and record the verification date and evidence in `notes[]`.

2. **`Dockerfile`**:
   - Digest-pin the builder `FROM` stage (`scripts/check-pins.sh`) and declare `ARG VERSION=<exact-semver>` matching `kit.json` `version` (plus `ARG TARGETARCH` for arch-specific extraction).
   - Prefer a **standalone native binary** (glibc Debian Bookworm+ or static musl) so the Agent runs on every **Toolchain** with zero Node.js requirement.
   - If installing via npm to extract a native binary, pass `--ignore-scripts` and extract/verify the binary explicitly (see `catalog/kits/codex/Dockerfile` and `catalog/kits/claude/Dockerfile`).
   - Ship a POSIX `#!/bin/sh` full-autonomy wrapper at `/usr/local/bin/<name>-yolo` (`0755`) alongside `/usr/local/bin/<name>` (`0755`) and the default policy at `/etc/dev-setup/kits/<name>/<policy-file>` (`0644`).

3. **Renovate**:
   - Add a `customManagers` entry in [renovate.json](../../../renovate.json) tracking `ARG VERSION` in `Dockerfile`, `"version"` in `kit.json`, and the `"image"` tag in `kit.json`, and add the upstream package to the `automerge: false` Agent CLI `packageRules` if applicable.

4. **Required Tier 2 non-Node smoke check**:
   - After `scripts/check-kit-image.sh` passes, verify the standalone binary runs with zero Node.js installed by layering the temporary Kit Image onto `debian:bookworm-slim` (matching [tests/agent-kits-smoke.test.mjs](../../../tests/agent-kits-smoke.test.mjs)) and executing `<name> --version` plus checking `/usr/local/bin/<name>-yolo` and `policyPath`. Clean up only the temporary image(s).

5. **Add-on renderer wiring (go/no-go from Step 3)**:
   - Because Add-on rendering currently hardcodes supported Agents in `catalog/kits/kit.schema.json` (`addonEntry.properties.agents`), `skills/dev-container/scripts/addons/{addons.schema.json,validate.mjs,install.mjs,mcp.mjs}`, and `DEFAULT_AGENT_KITS` in `skills/dev-container/scripts/kit-loader.mjs`, only apply those edits if explicitly approved in Step 3; otherwise note the follow-up ticket in the final summary.
