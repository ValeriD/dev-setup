Status: resolved
Type: task
Model: Opus
Blocked by: 01, 02

# 04: `bind-secrets` and the `/dev-container` onboard flow

Design: [`../design.md`](../design.md) sections 6, 7 (skill reference), 8.

## Goal

Onboarding a project on a host with a Secret Provider binds it in one step, verifies access, and lists the missing names, without the agent ever hand-editing `secrets.json` or seeing a value.

## Scope

- `H bind-secrets DIR --provider P [--project-id ID] [--env E] [--path P] [--domain URL]`:
  - writes the binding into `secrets.json` under the `origin` slug, or under the canonical path when there is no remote;
  - validates with 01's rules and preserves other entries;
  - runs `check()` and returns its result.
- `skills/dev-container/references/onboard.md`: when the host has a non-`env` `default` provider (or the user names one), follow these steps:
  1. Ask for the project ID (non-secret).
  2. Run `bind-secrets`. A failed `check()` shows the hint and stops the binding step.
  3. Run the name-presence check for the Kit Secrets plus `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`, and report missing **names** as a warning without blocking.
- New `skills/dev-container/references/secret-providers.md`: names only, `bind-secrets`, fail-closed errors and their hints, `--recreate` after rotation, and that VS Code attaches to a container `H up` created. Link it from `onboard.md`, `status.md` and `egress-and-secrets.md`.
- Follow `/writing-for-agents` for the skill text.

## Acceptance Criteria

- [x] `bind-secrets` covered by Tier 1 tests:
  - [x] slug key;
  - [x] path key;
  - [x] preserves other entries;
  - [x] rejects invalid fields;
  - [x] returns the `check()` result.
- [x] The onboard reference covers the three steps above. Missing names warn; only a failed `check()` blocks.
- [x] `references/secret-providers.md` exists and is linked from the three references.
- [x] No skill text asks for, reads, or prints a secret value.

## Testing

Plug into the existing test setup; don't alter it. Add no new test files, helper modules, npm scripts or containers.

- Test `bind-secrets` in `skills/dev-container/scripts/test/helper.test.mjs` with its temp `HOME`, plus `XDG_CONFIG_HOME` passed through `h(args, { env })`.
- For the slug key, use a git fixture repo with an `origin` remote. For the `check()` result, use the fake `infisical` pattern from ticket 01.
- Skill text has no automated test. Check it against `/writing-for-agents`.
- Run only `node --test skills/dev-container/scripts/test/helper.test.mjs`.

## Comments

Built. `withBinding` in `secret-provider.mjs` (pure: validates with 01's `validateConfig`/`resolveBinding`, rejects fields the provider does not take, keeps other entries) and `bindSecrets` in `docker.mjs` (reads/writes `secrets.json` atomically via temp file + rename, creates the directory, then re-runs `providerFor`, i.e. `check()`). `H bind-secrets` in `commands.mjs` returns `{ ok, written, key, config, binding, provider: { name, ok, hint? } }`; `ok: false, written: true` means the binding was written but `check()` failed (the binding stays so `H up` fails closed until the user fixes login, and a rerun replaces it). Key choice: the project's existing entry (path, then slug, case-insensitive), else the `origin` slug, else the canonical path, so a rebind never leaves a stale entry that wins resolution.

Skill text: new `references/secret-providers.md`; `onboard.md` step 3b (after Presets, so the Kit Secrets are known; detects a non-`env` `default.provider` by reading `secrets.json`, which holds no values) and fail-closed notes in steps 5 and 6; links from `status.md` and `egress-and-secrets.md`. `ARCHITECTURE.md` notes `bind-secrets` as the only subcommand writing outside the project.

Tests: four in `helper.test.mjs` (slug key with a git `origin` fixture, path key + preserved entries + rebind, invalid fields leave the file untouched, failed `check()` with hint); `providerRig` now also returns its `xdg`. Spawn guard unchanged. Not run: real Infisical, container suites. Code review skipped on instruction.
