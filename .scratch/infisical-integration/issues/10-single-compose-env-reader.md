Status: ready-for-agent
Type: task
Model: Sonnet
Blocked by: none

# 10: One compose environment reader, last file wins

Follow-up from the second branch code review (Standards: Duplicated Code; Spec: inverted merge order).

## Problem

`skills/dev-container/scripts/manifests.mjs` reads the compose environments twice, with opposite merge orders:
- `composeServiceEnv` merges `composeFiles(value).reverse()`, so the first file wins.
- `composeEnvExpressionsHash` reduces forward, so the last file wins.

Docker Compose itself lets later files override earlier ones. Today every generated project has one compose file, so nothing visibly breaks, but a `dockerComposeFile` array gives inconsistent results.

## Scope

- One private reader: it reads `devcontainer.json`, lists `composeFiles`, skips missing files, and merges `readComposeServiceEnv` with the **last file winning**. `composeServiceEnv`, `composeEnvName`, `composeEnvPassed` and `composeEnvExpressionsHash` all use it.
- No other behaviour change. Single-file projects give identical results, including the same `dev-setups.env-expressions` hash.

## Acceptance Criteria

- [ ] Exactly one place reads and merges compose service environments.
- [ ] A test with a two-file `dockerComposeFile` array, where both files set the same name, shows the later file winning for `composeEnvName`/`composeEnvPassed` and for the expressions hash.
- [ ] The single-file hash is unchanged: the existing assembler/status tests pass untouched.

## Testing

Plug into the existing test setup: add the two-file case to `skills/dev-container/scripts/test/status.test.mjs` or `assembler.test.mjs`, wherever compose fixtures already live. No new test files, helper modules, npm scripts or containers. Run only `node --test skills/dev-container/scripts/test/helper.test.mjs skills/dev-container/scripts/test/status.test.mjs skills/dev-container/scripts/test/assembler.test.mjs`.
