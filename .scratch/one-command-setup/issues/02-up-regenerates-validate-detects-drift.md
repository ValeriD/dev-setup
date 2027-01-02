# 02: `H up` regenerates, `H validate` detects drift

**Status:** resolved
**Model:** Opus

## What to build

The user changes something through the skill and starts the container, and what starts always matches `addons.json`.

- `H up <dir>`: when the input hash differs from the lockfile, regenerate first and list the changed files. Otherwise start the existing files untouched.
- `H validate <dir>`: report each generated file that differs from what the manifest and lockfile produce, whether stale or hand-edited.
- The skill runs `H assemble <dir>` after every edit to `addons.json`, so the diff can be reviewed before starting. It never edits a generated file.

## Acceptance criteria

- [x] After editing `addons.json`, `H up` starts a container from regenerated files, and its result lists the changed files.
- [x] `H up` with unchanged inputs writes nothing and makes no registry or cosign call.
- [x] If regeneration fails, `H up` returns the problems and does not start a container.
- [x] A project without a lockfile starts exactly as before.
- [x] `H validate` returns `ok: false` naming the file when a generated file is stale or edited by hand, and `ok: true` right after `H assemble`. Projects without a lockfile validate as before. It writes nothing.
- [x] Disallowing a domain through the documented flow removes it from `egress-proxy.json`; removing an add-on removes it from `addons.resolved.json`.
- [x] Every reference that edits `addons.json` runs `H assemble <dir>` afterwards. No reference tells the Agent to edit `devcontainer.json` `remoteEnv` or any other generated file; secret mappings use `hostEnv`.
- [x] Removal plans describe manifest changes, not hand edits to `remoteEnv` lines.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, sections 2 and 3.

- **Modules:** `project.mjs` (`up`, `validate`), `plans.mjs` (removal plans), `status.mjs` where it advises on `remoteEnv`, `SKILL.md` and `references/`.
- **Implementation anchors:** `up` and `devcontainer()`; `validate`; the `remoteEnv` field of the `plan-*` results; `references/{addons,egress-and-secrets,presets,status,onboard}.md`; the `SKILL.md` guardrail about hand edits.
- **Reuse:** The pure rendering path from 01, called without writing for `validate`. Do not duplicate rendering or hashing.
- **Dependency direction:** `commands.mjs` → `project.mjs` → assembler. The assembler never calls the devcontainer CLI.
- **Must not introduce:** Blocking of hand edits, file watchers, or automatic migration of old projects (05). Leave `update.md` and `migrate.md` to 05.
- **Validation seam:** JSON results of `H up` and `H validate`, with the devcontainer call faked as the existing tests do.
- **Coverage:** Tier 1: `helper.test.mjs`, `status.test.mjs`. Replaces the rest of assemble-followups 01. Read the `writing-for-agents` skill before editing references.

## Blocked by

- 01: Project manifest, lockfile and flagless `H assemble`

## Comments

Built in 4c18b89 and 511834d. Reviewed. `up` also returns `needsRecreate` when an existing container still runs its old configuration.
