Status: resolved
Type: task
Model: Sonnet
Blocked by: 08

# 09: Secret Provider test cleanup

Follow-up from the branch code review (Standards: Duplicated Code in tests, Test Value).

## Scope

- **Duplicated fake `infisical` rig** (`helper.test.mjs` and `status.test.mjs` ~288–303): move it into the existing shared fixture module `tests/kit-fixtures.mjs`, which `status.test.mjs` already imports, and import it from both files. Don't create a new helper module.
- **`wrap` argv test** in `helper.test.mjs` ("provider wrapping: …"): drop the assertions that restate the `wrap()` array literal and duplicate the end-to-end test that follows. Keep only the unique protections: `--domain` is forwarded, and `--path` is omitted when unset.
- **Fake `docker` coupling** in `status.test.mjs` (the "git identity comes from the dev service compose environment" test): stop coupling the env-expression check to unrelated `containerStatus` internals (`devcontainer.metadata`, image layers, `addons.json` hash). Prefer extracting the expression-hash comparison into a pure exported function in `status.mjs` and testing it in-process. Keep only a thin fake-`docker` assertion for what needs a process: no `docker` call inspects `Config.Env`/`.Env`. Preserve the null/false/true cases for missing/matching/changed labels.

## Constraints

- No production behaviour change. The extracted pure function is the only production edit allowed.
- No new test files, helper modules, npm scripts or containers. The spawn guard stays unchanged.

## Acceptance Criteria

- [x] The fake `infisical` rig is defined once, in `tests/kit-fixtures.mjs`.
- [x] The argv test keeps only the `--domain`/no-`--path` checks.
- [x] The expression check is tested in-process, and the fake `docker` test only asserts that `Config.Env` is never read.
- [x] `node --test skills/dev-container/scripts/test/helper.test.mjs skills/dev-container/scripts/test/status.test.mjs skills/dev-container/scripts/test/assembler.test.mjs` passes.

## Testing

Run the three files above only.

## Comments

Resolved. The fake `infisical` rig now lives once as `fakeInfisicalRig` in `tests/kit-fixtures.mjs`, and `helper.test.mjs` and `status.test.mjs` both use it. The `wrap` argv test keeps only the `--domain` forwarded and `--path` omitted checks. `status.mjs` exports the pure `envExpressionsChanged(was, now)` (null, false or true), which `containerStatus` now calls with the same messages. The pending-recreate test checks the null/false/true cases in-process. Its fake `docker` only answers `ps` and `inspect`, and the test asserts that no call reads `Config.Env` or `.Env`. The three-file run passes 63 of 63, the same count as before. `kits-contract`, `agent-kits` and `reference-kits` pass 10 of 10. The code-review step was skipped on the caller's instruction.
