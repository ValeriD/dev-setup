# 01: Template must pass the GitHub PAT as a containerEnv, not only remoteEnv

**Status:** needs-triage

**What to build:** Make the `node` Template (and any other Template that emits the PAT line) pass the PAT variable to the container so the entrypoint can fetch private extension sources at start-up.

## Problem

- `templates/node/.devcontainer/devcontainer.json` emits `DEV_SETUP_GITHUB_PAT` under `remoteEnv` only (line 11).
- The container entrypoint fetches private extension sources (the project layer) before `remoteEnv` applies, so git has no credentials there.
- Seen on the pomoplan migration: `H up . --recreate` started the container, then the project layer failed with `cannot fetch cff454e... from https://github.com/ValeriD/skills.git: fatal: could not read Username for 'https://github.com': terminal prompts disabled`. The token was valid and set on the host; other containers worked.
- `nk-group-trade` already carries the manual fix (a `containerEnv` entry with the comment "The entrypoint fetches private extension sources before any remoteEnv applies, so the PAT must also be a containerEnv"). Pomoplan needed the same hand edit. The `/dev-container` skill did not warn, and the failure was misdiagnosed as a token-scope problem.

## Fix direction

- Add a `containerEnv` block to the Template using the existing `${templateOption:patEnvVar}` option, keeping `remoteEnv` for later processes.
- Check the other Templates and `render-template` for the same gap.
- `validate`: when `extensions.json` has GitHub sources and the PAT is not in `containerEnv`, report a problem (or at least a warning) so a stale project is caught before start-up.
- Migrate/update references in the skill: tell existing projects to add the block (an Update operation should offer it).
- README line 52 says the token is "scoped to this repository only"; clarify that private extension repositories need read access too (one fine-grained token covering each private source), and that the PAT is read-only.

## Acceptance criteria

- [ ] A freshly rendered project containing a private extension source starts without manual edits.
- [ ] Rendered `devcontainer.json` has the PAT in both `containerEnv` and `remoteEnv`, with an explanatory comment.
- [ ] `H validate` flags a project whose manifest has GitHub sources but whose PAT is missing from `containerEnv`; Template test covers it.
- [ ] `H up` surfaces the "could not read Username" project-layer failure with a hint to check the PAT wiring and read access to the named repository, not just "start-up failed".
- [ ] Existing consumers (nk-group-trade, pomoplan) are noted in the ticket as already patched by hand.
