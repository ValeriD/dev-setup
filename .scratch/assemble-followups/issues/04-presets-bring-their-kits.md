Status: resolved
Type: task
Blocked by: 01

# 04: Selecting a Preset brings in the Kits it needs

Found while migrating a Consuming Project with the `dev-container` skill (2026-12-22).

## Problem

The owner expects that selecting a Preset puts everything it needs into the compose stack. Today a Preset only carries Agent Add-ons, and Kits are a separate `--kits` flag that `onboard.md` and `migrate.md` use only "if they pick specific Kits". Nothing lists the available Kits to the user.

Result: a project with the `frontend-development` Preset got the `playwright-cli` skill, but no `playwright-cli` executable, no browser and no `playwright` sidecar. `assemble` and `validate` both returned `ok: true`.

Also, the `playwright` Kit detects its version from the root `package.json` only. In a pnpm workspace `@playwright/test` can be in a package such as `apps/store/package.json`, so `--param version=` has to be passed by hand.

## Decisions

- Use the Preset schema's existing `kits` field (already allowed by the manifest schema, though currently unread and unset in Presets) and copy its Kits into the project on adoption, consistent with ADR 0005.
- Track which Kits came from which Preset in the project's saved assembly state (from `01`) so removing a Preset removes only the Kits exclusive to it.
- `playwright-cli` is shipped as a `cli` Kit (handled in `06`).

## Acceptance Criteria

- [ ] Adopting `frontend-development` assembles a stack where an Agent can open a page in a browser without further installs.
- [ ] Onboard and migrate show the Kits a Preset brings, and offer the remaining ones.
- [ ] A skill that needs an executable the stack lacks is reported before the container starts.
- [ ] Removing a Preset removes the Kits only it needed.
- [ ] Kit version detection works in a pnpm workspace.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the one-Preset, one-command work (A) will cover it.
