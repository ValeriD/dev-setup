Status: resolved
Type: task
Blocked by: none

# 02: Mark the `ValeriD/skills` Preset entries as private

Found while migrating a Consuming Project with the `dev-container` skill (2026-12-22).

## Problem

All 14 entries in `catalog/presets/engineering-workflow.json` come from `ValeriD/skills`, a private repository, but none has `"private": true`. `assemble` then reports `hasPrivateAddons: false` and leaves out the `git_pat` build secret, so the Add-on Builder has no credentials to fetch them. `H status` already fails to read these refs without credentials.

With `"private": true` on the 14 project entries, the image built and the skills were installed.

## Acceptance Criteria

- [ ] All 14 entries have `"private": true`, and `H presets --name engineering-workflow` returns `ok: true`.
- [ ] A project that adopts the Preset gets the `git_pat` build secret without hand edits.
- [ ] The add flow (`H inspect`, `addons.md`) sets `private` for a source that needs authentication, or tells the user to.

## Related

- `.scratch/modular-sandbox/issues/12-separate-readonly-pat-for-private-addons.md` decides which PAT these fetches use.
- Partially blocked on `01`: the catalog fix and `H inspect`/`addons.md` handling can land now, while the end-to-end `git_pat` build secret for adopted Presets completes once `01` re-assembles after Preset adoption.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the one-Preset, one-command work (A) will cover it.
