Status: resolved
Type: task
Model: Sonnet
Blocked by: 11

# 12: Secret Provider test fixes (fixture module, pending recreate through `H status`)

Follow-up from the second branch code review (Design: validation-plan gap; Standards: Divergent Change in `kit-fixtures.mjs`, Test Value ×2).

## Scope

- **Fixture module:** move `fakeInfisicalRig` out of `tests/kit-fixtures.mjs` into a new `tests/provider-fixtures.mjs`, and import it from `helper.test.mjs` and `status.test.mjs`. The user approved this as a deliberate exception to "no new helper modules"; it is the only new module.
- **Pending recreate through `H status`** (design section 9): in `status.test.mjs`, drive the env-expression cases through the existing fake `docker` (canned `inspect` labels) and `h(['status', …])`:
  - the label matches `composeEnvExpressionsHash(p)` → no env-expression entry in `container.reasons`;
  - a `${VAR:-}` expression edited in compose → the env-expression reason is present;
  - no label → the env-expression entry is in `container.unknown` and is not in `reasons`.

  Assert on those specific entries, not on `pendingRecreate` as a whole, so the unrelated image/metadata/applied-hash checks don't couple in. Keep the assertion that the assembled label equals `composeEnvExpressionsHash(p)`, and the assertion that no `docker` call reads `Config.Env`/`.Env`. Remove the direct `envExpressionsChanged` unit assertions. Keep the pure function in `status.mjs` only if `containerStatus` still benefits; otherwise inline it, with no output change.
- **Duplicate subprocess** in `helper.test.mjs` ("a failed check or a bad binding fails closed…"): assert the `/install the Infisical CLI/` hint inside the loop and drop the second `providerRig({ noInfisical: true }).run('up', …)`.

## Acceptance Criteria

- [x] `fakeInfisicalRig` lives in `tests/provider-fixtures.mjs`, and `kit-fixtures.mjs` holds only Kit fixtures again.
- [x] Pending-recreate env-expression outcomes (match, changed, missing label) are asserted through `H status` with the fake `docker`.
- [x] The duplicate `noInfisical` run is gone, and the install-hint assertion is kept.
- [x] `Config.Env` is never read, and `SECRET_VALUE` never printed.

## Testing

Run only `node --test skills/dev-container/scripts/test/helper.test.mjs skills/dev-container/scripts/test/status.test.mjs skills/dev-container/scripts/test/assembler.test.mjs tests/kits-contract.test.mjs tests/agent-kits.test.mjs tests/reference-kits.test.mjs`. No containers, smoke suites or `npm test`. The spawn guard stays unchanged.

## Comments

Resolved. fakeInfisicalRig moved to tests/provider-fixtures.mjs (kit-fixtures.mjs is Kit-only again). Pending-recreate env-expression outcomes (match, edited, no label) are asserted on their specific reasons/unknown entries through H status with a label-serving fake docker; envExpressionsChanged was inlined into containerStatus with no output change. The duplicate noInfisical run is gone and the install hint is asserted in the loop. Tests: the six-file node --test set, 75 pass. Code review skipped by instruction.
