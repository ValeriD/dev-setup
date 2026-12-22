Status: resolved
Type: task
Model: Sonnet
Blocked by: 01

# 02: `H status` reports names set by the Secret Provider

Design: [`../design.md`](../design.md) sections 1 (precedence warning), 4, 8.

## Goal

With a provider configured, `H status` checks `env.missing` against what the provider actually supplies, not against the unwrapped helper's `process.env`. Today it checks `process.env`, which would report every provider-held name as missing. Values are never read into output.

## Scope

- Internal subcommand `H env-presence --names A,B,C`. It prints only `{ "A": true, … }` from its own `process.env` and refuses any other argument.
- `status.mjs` `hostEnv()` and `patStatus()` get presence by spawning `env-presence` under `provider.wrap(binding, …)`. Under `env`, that is a direct `isSet()`, unchanged.
- `env.provider: { name, ok, hint? }` in the status output. When `check()` fails, `status` still runs and marks each name `set: null` (unknown).
- Shadow warning: a name that is set both in the unwrapped `process.env` and by the provider adds `warnings: ["<NAME> is set on the host and overridden by <provider>"]` to `H status` and `H up` output. Names only.
- Update `skills/dev-container/references/status.md` for `env.provider`, `set: null` and `warnings`.

## Acceptance Criteria

- [x] `env-presence` emits booleans only. A Tier 1 test asserts that a value set in its env never appears in its stdout.
- [x] `status` with a fake provider reports provider-held names as set; with `env` its behavior is unchanged.
- [x] `check()` failure gives `env.provider.ok: false`, a hint, and `set: null`, not `false`.
- [x] The shadow warning appears for a name set in both places, and in no other case.
- [x] `references/status.md` updated.

## Testing

Plug into the existing test setup; don't alter it. Add no new test files, helper modules, npm scripts or containers.

- Add the tests to `skills/dev-container/scripts/test/status.test.mjs`, using its `h(args, env)` and the existing `SECRET_VALUE` never-printed assertions.
- Use a fake `infisical` first on `PATH`, written inline as in `inspect.test.mjs:382`. It sets or doesn't set chosen names, then runs everything after `--`.
- Cover:
  - names counted as set through the provider;
  - `check()` failure giving `set: null`;
  - the shadow warning, including a name set on both sides, where `SECRET_VALUE` must not appear in the output;
  - `env-presence` refusing other arguments.
- Run only `node --test skills/dev-container/scripts/test/status.test.mjs`.

## Comments

Resolved. `env-presence` (commands.mjs) prints booleans only. `envPresence()` and `shadowWarnings()` live in `docker.mjs` beside `providerFor`; `status.mjs` `hostEnv()` and `patStatus()` use them. The wrapped re-run removes the host's own values of the asked names from its environment, so a `true` there means the provider supplies it (otherwise `infisical run` inheriting the host value could not be told from a provider value); the shadow warning is host-set AND provider-set. The program spawned is `infisical` (the node helper is an argument after `--`), so `spawnArgv` and the spawn guard are unchanged. `H up` adds `warnings` through a wrapper in `commands.mjs` that checks the names behind the project's `remoteEnv` `${localEnv:...}` lines and the PAT. `providerFor` errors now carry the provider `name`. Tests are in `status.test.mjs` (fake infisical inline). Skipped: no real Infisical run; `up` warning covers only names reachable from `remoteEnv`.
