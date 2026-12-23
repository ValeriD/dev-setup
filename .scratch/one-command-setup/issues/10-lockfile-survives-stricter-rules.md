# 10: The lockfile survives stricter rules

**Status:** resolved
**Model:** Opus

## What to build

The lockfile holds copies of definitions, and every command checked them against today's schema, `update` included. A stricter rule would have locked a project out of the command that replaces them.

## Acceptance criteria

- [x] `up`, `assemble` and `validate` refuse a lockfile that today's rules refuse, and name `H update`.
- [x] `H update` checks only the lockfile's version, structure and digest pins; what it writes passes the full check.
- [x] When the project cannot be rendered from the old definitions, `update` still previews images and definitions and says what it could not compare.

## Technical context

- **Modules:** `skills/dev-container/scripts/lockfile.mjs`, `update.mjs`; ADR 0011.

## Comments

Left open: a Kit the catalog dropped whose locked definition also breaks today's rules cannot be kept by `update`, and removing it from `addons.json` is stopped by the inputs check. The way out is to delete `addons.lock.json` and run the first `assemble` again with `--replace`.
