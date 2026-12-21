Status: resolved
Type: task
Model: Sonnet
Blocked by: 10

# 11: Secret Provider binding fields and one host-name collector in status

Follow-up from the second branch code review (Standards: Duplicated Code ×2; Spec: stale fields leak).

## Scope

- **Stale fields leak** (`secret-provider.mjs` `resolveBinding`, and through it `withBinding`/`H bind-secrets` output): when the merged binding names a provider, keep only the fields that provider declares in `fields`. For example, a project `{ provider: "env" }` under an `infisical` default must resolve to `{ provider: "env" }` with no `projectId`/`domain`.
- **`BINDING_FIELDS`**: derive it from the union of `PROVIDERS.*.fields`, so adding a provider is a change to one adapter only.
- **One host-name collector** (`status.mjs`): `hostEnv()` and `shadowWarningsFor()` each gather host variable names from git identity, layer/remoteEnv secrets, project secrets, Kit Secrets and the PAT. Extract one function that returns that name list (with the per-source detail `hostEnv` needs), and use it in both places. Adding a source should then touch one place. Output must be unchanged.

## Acceptance Criteria

- [x] An `env` project under an `infisical` default resolves to `{ provider: "env" }` only, and `bind-secrets` output carries no foreign fields.
- [x] `BINDING_FIELDS` is derived from `PROVIDERS`.
- [x] One collector feeds both `hostEnv()` and `shadowWarningsFor()`.
- [x] The existing status/helper tests pass with no expectation changes, beyond the new leak test.

## Testing

Plug into the existing test setup: put the leak test in `skills/dev-container/scripts/test/helper.test.mjs` (in-process `resolveBinding`, plus `bind-secrets` output). No new test files, helper modules, npm scripts or containers. The spawn guard stays unchanged. Run only `node --test skills/dev-container/scripts/test/helper.test.mjs skills/dev-container/scripts/test/status.test.mjs`.

## Comments

Resolved. resolveBinding keeps only the chosen provider's declared fields (after defaults); BINDING_FIELDS derives from PROVIDERS; status.mjs has one hostNames() collector used by hostEnv() and shadowWarningsFor(). Leak test added to helper.test.mjs (in-process and bind-secrets). helper and status tests: 56 pass. Code review skipped as instructed.
