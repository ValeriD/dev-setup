Status: resolved
Type: task
Blocked by: none

# 01: Re-assemble after every change to `addons.json` or the image

Found while migrating a Consuming Project with the `dev-container` skill (2026-12-22).

## Problem

The image build reads `addons.resolved.json` and the Egress Proxy reads `egress-proxy.json`. Only `H assemble` writes them, but the skill calls it only in onboard step 3 and migrate step 4. Later edits to `addons.json` never reach the container, even after `H up --recreate`:

- `onboard.md` step 3a and `presets.md` (Adopt): Presets are appended after `assemble`. Observed: `addons.json` had 19 entries, `addons.resolved.json` had 0.
- `addons.md`, `egress-and-secrets.md`, `presets.md` (Remove) and `status.md` (Resync) have the same gap, found by reading the references. A removed add-on or disallowed domain would therefore stay active.
- `update.md` step 4 replaces `"image"` in `devcontainer.json`, but generated projects have no such key: the image is in the `Dockerfile`.

`H validate` returned `ok: true` with the stale files, so nothing warns the user.

`migrate.md` also has no Adopt Presets step, so a migration following it literally drops the old Presets.

## Workaround

**Warning:** Do not use this workaround on a project with secrets in `devcontainer.json` `remoteEnv`. `assemble` currently writes `remoteEnv: {}` (`compose-render.mjs`, `renderDevcontainerJson`), which wipes hand-added secret lines.

For a project without `remoteEnv` secrets, running `H assemble <toolchain> <dir> --image <image>` without `--replace` keeps `addons.json` and regenerates the rest, provided all original `--kits`, `--param`, `--pat-env-var`, and `--github-repo` flags are passed.

## Decisions

- Persist the original assembly choices (Toolchain, image, Kits, params, PAT variable name, GitHub repo) in the project so `H assemble <dir>` can re-run without flags.
- Preserve or generate `devcontainer.json` `remoteEnv` entries on re-assembly so secret lines are never wiped.
- Every mutating skill reference runs `H assemble` after editing `addons.json` or the image.
- `H validate` and `H up` reject stale generated files rather than silently rewriting them, keeping diffs reviewable.

## Acceptance Criteria

- [ ] After adopting, removing or resyncing a Preset, adding or removing an add-on, or changing egress, the generated files match `addons.json` before the container starts.
- [ ] An image update changes the image the `Dockerfile` builds from.
- [ ] A re-run keeps the project's Kits, params, PAT variable and GitHub repository.
- [ ] Re-assembling preserves (or generates) `devcontainer.json` `remoteEnv` secret lines instead of wiping them to `{}`.
- [ ] `H validate` and `H up` reject generated files that are out of date with `addons.json`.
- [ ] Migrate offers Presets, including those the old dev container used.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the one-Preset, one-command work (A) will cover it.
