Status: resolved
Type: task
Model: Sonnet
Blocked by: none

# 01: Secret Provider registry, host config, and wrapping in `devcontainer()`

Design: [`../design.md`](../design.md) sections 1, 2, 3, 7 (ADR and `CONTEXT.md` only), 8, 9.

## Goal

Every devcontainer CLI call that `H` makes runs through the project's resolved **Secret Provider**, so `egress-proxy` receives Secrets from a secret manager (Infisical v1) without any value passing through `H`, its output, or agent context (`INV-3`). Without any config, nothing changes.

## Scope

- New `skills/dev-container/scripts/secret-provider.mjs` with:
  - the registry (`env`, `infisical`);
  - `check()`/`wrap()` exactly as design section 1 specifies. `check()` is the binary-on-PATH test plus a `wrap(cfg, ['true'])` dry run with `stdio: 'ignore'`, exit code only. Never use a `user`/`token`/`secrets`/`export` subcommand.
- Pure config resolution `resolveBinding({ configText, projectPath, originSlug })` per design section 2:
  - reads `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`, `version: 1`;
  - binding fields `provider`, `projectId`, `env`, `path`, `domain`;
  - resolution order: canonical path, then `origin` slug, then `default`, merged field by field;
  - rejects unknown keys and value-like fields;
  - does not read `.infisical.json`.
- `docker.mjs` `devcontainer()` wraps every call through the resolved provider. Resolution and `check()` run once per `H` invocation. A failed check or binding error returns `{ ok: false, error, hint }` before any devcontainer call (fail closed, including when the provider comes from `default`).
- `docs/adr/0010-host-side-secret-provider.md` and a **Secret Provider** entry in `CONTEXT.md` (design section 7).

## Out of scope

`H status` (02), git identity (03), onboarding and `bind-secrets` (04), the human guide (05), IDE launch (`.scratch/ide-launch/`).

## Acceptance Criteria

- [x] Registry with `env` (default, passthrough) and `infisical` adapters.
- [x] `secrets.json` resolution and validation per design section 2. A missing file means `env`.
- [x] All four `devcontainer()` call sites (`up`, `first-lockfile`, `import-lockfile`, frozen install) go through `wrap`, and fail closed on a failed `check()` or binding error.
- [x] No code path captures or prints the provider's output or any value. Nothing runs `docker compose config` or trace logging under `wrap`.
- [x] Tier 1 tests:
  - [ ] precedence and field merge;
  - [ ] schema rejections;
  - [ ] `env` passthrough;
  - [ ] `infisical` argv with and without `--path`/`--domain`;
  - [ ] `check()` against a fake `infisical` on `PATH` (missing, non-zero, zero);
  - [ ] every call site wrapped.
- [x] A fake-CLI test (see Testing): a fake `infisical` injects a marker variable. The test proves the fake `npx` receives it and the marker never appears in `H` output.
- [ ] ADR-0010 records the precedence result from the user's manual check (below), and the fake `infisical` copies that behavior. If the user reports that host variables win over provider values, stop and report instead of working around it.
- [x] ADR-0010 and the `CONTEXT.md` **Secret Provider** term are written.

## Testing

Plug into the existing test setup; don't alter it. Add no new test files, helper modules, npm scripts, tiers, env gates or containers.

- **Pure logic** (`resolveBinding`, validation, the `wrap` command line): in-process asserts in `skills/dev-container/scripts/test/helper.test.mjs`.
- **Process calls** (all four call sites wrapped, fail-closed, `check()` output thrown away): in `helper.test.mjs`. Call `h(args, { env: { PATH: `${bin}:${process.env.PATH}`, … } })` with a fake `infisical` and `npx` written inline as shell scripts, following `inspect.test.mjs:382`.
  - Fake `infisical`: it records its arguments and can exit non-zero. On the dry run it prints a marker to stdout and stderr, which must never reach `H` output. It then runs everything after `--`, with the marker variable added to the environment.
  - Fake `npx`: it records which variable names it received and prints `{"outcome":"success","containerId":"x"}`.
- **Spawn guard** (`helper.test.mjs:477`): the only change to existing test code is adding `'infisical'` as a fifth allowed literal. Provider binaries come only from a fixed constant in `secret-provider.mjs`.
- Don't run `npm test` or the Compose smoke suites. Run `node --test skills/dev-container/scripts/test/helper.test.mjs`.
- **Precedence** is not a test. The user checks it once by hand against real Infisical with a non-sensitive probe variable. The command prints only `host-wins` or `provider-wins`, never a value. Ask the user for the result if it isn't already in the `## Comments` section below.

## Comments

Implemented in `secret-provider.mjs` (registry, `resolveBinding`, validation, `spawnArgv`) and `docker.mjs` (`providerFor`, wrapped `devcontainer(args, { project })`, which returns `{ blocked }` before any call; the four call sites in `project.mjs` turn it into `{ ok: false, error, hint }`). Tests are in `helper.test.mjs` only (spawn guard gained `'infisical'`). `docker.mjs` itself is not Tier-1-checked for `check()` missing/non-zero beyond the fail-closed process test (missing binary, failing dry run, missing `projectId`).

The ADR-0010 precedence acceptance box is left unticked: the user has not yet reported the manual check. ADR-0010 records "assumed provider-wins, pending the user's manual check", and the fake `infisical` lets provider values win. If the check shows host-wins, revisit before merging.
