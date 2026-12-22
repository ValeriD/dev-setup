# 07: One-command smoke test and architecture docs

**Status:** resolved
**Model:** Sonnet

## What to build

The goal of the whole design is proved by a test: in an empty project, adopt `frontend-development`, run one command, and a page served on `dev`'s localhost opens in the browser through `playwright-cli`.

The current-state docs and a new ADR describe the finished behaviour.

## Acceptance criteria

- [x] A smoke test starts from an empty directory, adopts the Preset through the same commands the skill uses, runs `H up`, and opens the page with `playwright-cli`.
- [x] The same test passes again after `H up --recreate`, with the browser sidecar healthy.
- [x] A second plain `H up` leaves `git status` in the project unchanged.
- [x] Adding a Kit on its own and running `H up --recreate` brings it into the running stack.
- [x] The test needs no real token: private or remote sources are replaced by local fixtures, and it says which ones.
- [x] It removes only the containers, volumes, networks and images it created.
- [x] A new ADR records the lockfile, generation on `H up`, and that generated files are not customised by hand. `ARCHITECTURE.md`, `README.md` and `CONTEXT.md` match the code, including that images are resolved only on first assemble, when adding a Kit, and on update.
- [x] `npm run test:unit` and `npm run test:skill` pass.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, capsule and sections 8 and 9.

- **Modules:** `tests/` (smoke), `.github/workflows` and `package.json` only where the test must be registered, `docs/adr/`, `ARCHITECTURE.md`.
- **Implementation anchors:** `tests/reference-kits-smoke.test.mjs`, `tests/addons-smoke.test.mjs`, `tests/kit-fixtures.mjs`; `docs/agents/testing.md`.
- **Reuse:** The existing smoke-test build, fixture and cleanup helpers.
- **Dependency direction:** Tests depend on everything; nothing depends on tests.
- **Must not introduce:** Production changes beyond fixes for faults this test finds, test-only flags in `H`, or `docker … prune`.
- **Validation seam:** `H up` and commands run inside `dev`.
- **Coverage:** Tier 3, one stack. Images are built locally, because new Kit Images are published only after a merge to `main`.

## Blocked by

- 05: Explicit updates and migration of existing projects
- 06: Working browser Kit

## Comments

Built in 0147a85, e59b5fa, b4ea9bb and 872b935. The smoke test was rerun in review: 7 pass, 1 `todo` (ticket 08), 187 s, host identical afterwards. It found and fixed three product faults: egress and gateway config changes did not apply on `up --recreate`; `status` could not tell a pending recreate; `H up` failed after `first-lockfile`. `H verify-image` is not part of the test, which uses locally built images.
