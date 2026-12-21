Status: resolved
Type: task
Model: Sonnet
Blocked by: none

# 06: Kit Secrets in `H status` presence, `env.missing` and shadow warnings

Design: [`../design.md`](../design.md) sections 1, 4, 6. Follow-up to 02/04/05 from the branch code review.

## Problem

Kit Secrets (e.g. `CLOUDFLARE_API_TOKEN`) are rendered only into `egress-proxy`'s compose `environment` as `NAME: ${NAME:-}` (`kit-loader.mjs:473`, INV-3). `status.mjs` `hostEnv()` and `shadowWarningsFor()` collect names only from `remoteEnv`, git identity (the `dev` compose environment) and the PAT. The result:
- Kit Secrets are missing from `env.missing`, which onboarding step 3b depends on.
- They are missing from the `H status`/`H up` shadow warnings.
- `docs/secret-providers.md` section 2 claims `env.missing` covers Kit Secrets, and gives `DEV_SETUP_GITHUB_PAT` as an example even though that name is reported under `env.pat`.

## Scope

- `status.mjs`: collect every `${NAME:-}` host variable in `egress-proxy`'s compose `environment`, except the PAT, which stays under `env.pat`. Add them to the one `envPresence` call, to `env.secrets` (a `layer` value of your choice, documented, e.g. `kit`, with `neededBy` naming the egress route if it is cheaply available), to `env.missing` and to the shadow warnings. Use the same collection in `shadowWarningsFor()` so `H up` warns too. Reuse the existing compose readers in `manifests.mjs`; don't duplicate parsing.
- `docs/secret-providers.md`: correct section 2 (Kit Secrets now in `env.missing`; the PAT under `env.pat`, with a non-PAT example).
- `skills/dev-container/references/status.md`: mention the Kit Secret entries.

## Acceptance Criteria

- [x] A Kit Secret that only `egress-proxy` receives appears in `env.secrets` and in `env.missing` when unset, and is set when the fake provider supplies it.
- [x] A Kit Secret set on the host and by the provider produces the shadow warning in both `H status` and `H up`.
- [x] The PAT is still reported only under `env.pat`.
- [x] `SECRET_VALUE` never appears in any output.
- [x] Guide and status reference corrected.

## Testing

Plug into the existing test setup; don't alter it. Add tests to `skills/dev-container/scripts/test/status.test.mjs`, using a fixture project whose compose `egress-proxy` environment has a Kit Secret, its `h()` helper and its existing fake `infisical`. Run only `node --test skills/dev-container/scripts/test/status.test.mjs skills/dev-container/scripts/test/helper.test.mjs`.

## Comments

Resolved. `manifests.mjs` gains `composeEnvPassed` (shares one compose reader with `composeEnvName`); `status.mjs` collects egress-proxy `${NAME:-}` host variables except the PAT into the single `envPresence` call, `env.secrets` (`layer: kit`, `neededBy: egress-proxy`), `env.missing` and the shadow warnings of both `H status` and `H up`. One test added to `status.test.mjs`. Guide section 2 and `references/status.md` corrected. Code review skipped by instruction. Ran only status.test.mjs and helper.test.mjs (54 pass).
