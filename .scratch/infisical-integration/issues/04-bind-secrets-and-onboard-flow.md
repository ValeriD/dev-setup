Status: ready-for-agent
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

- [ ] `bind-secrets` covered by Tier 1 tests:
  - [ ] slug key;
  - [ ] path key;
  - [ ] preserves other entries;
  - [ ] rejects invalid fields;
  - [ ] returns the `check()` result.
- [ ] The onboard reference covers the three steps above. Missing names warn; only a failed `check()` blocks.
- [ ] `references/secret-providers.md` exists and is linked from the three references.
- [ ] No skill text asks for, reads, or prints a secret value.

## Testing

Plug into the existing test setup; don't alter it. Add no new test files, helper modules, npm scripts or containers.

- Test `bind-secrets` in `skills/dev-container/scripts/test/helper.test.mjs` with its temp `HOME`, plus `XDG_CONFIG_HOME` passed through `h(args, { env })`.
- For the slug key, use a git fixture repo with an `origin` remote. For the `check()` result, use the fake `infisical` pattern from ticket 01.
- Skill text has no automated test. Check it against `/writing-for-agents`.
- Run only `node --test skills/dev-container/scripts/test/helper.test.mjs`.
