Status: resolved
Type: task
Model: Sonnet
Blocked by: 01

# 03: Git identity from the `dev` service's compose `environment`

Design: [`../design.md`](../design.md) section 5.

## Goal

Git identity comes from the Secret Provider along with everything else, and is fixed when the wrapped `H up` creates the container. Today `remoteEnv` `${localEnv:…}` is re-read from VS Code's own (unwrapped) environment on every attach, which would blank the identity.

## Scope

- `compose-render.mjs`:
  - `renderDevcontainerJson` drops the four `GIT_AUTHOR_*`/`GIT_COMMITTER_*` `remoteEnv` lines.
  - `renderComposeYaml` adds them to `services.dev.environment` as `${GIT_AUTHOR_NAME:-}` / `${GIT_AUTHOR_EMAIL:-}`. The committer variables map to the author ones.
- `status.mjs`:
  - git identity's host variable comes from the `dev` compose `environment` (as `composeEnvName` does for `egress-proxy`) instead of `remoteEnv`;
  - presence uses 02's helper once 02 has landed (otherwise `isSet()`).
- Pending recreate: detect a changed compose `environment` expression for `dev`/`egress-proxy` since creation (compose labels or a stored hash of the rendered files).
  - Never read the container's `Config.Env`.
  - With no comparable record, report `unknown`.
  - Drop the `remoteEnv` comparison for git identity only.
- Update the references that mention `remoteEnv` git identity (`references/status.md`, onboard/migrate where they apply).

## Acceptance Criteria

- [x] Tier 1 snapshots: `devcontainer.json` has no git `remoteEnv`, and compose `dev.environment` has the four lines.
- [x] `status` reports git identity from compose and flags a pending recreate when the expressions changed, or `unknown` when it can't tell.
- [x] No code reads container env values.
- [x] A test or check proves `dev` and `mcp-gateway` still see only `proxy-managed` for Secrets (INV-3 unchanged).
- [x] References updated. Migration note: existing projects need `assemble` and `H up --recreate`.

## Testing

Plug into the existing test setup; don't alter it. Add no new test files, helper modules, npm scripts, containers or `docker compose config` checks.

- **Rendering:** extend the compose/devcontainer snapshots in `skills/dev-container/scripts/test/assembler.test.mjs`, next to the INV-3 `remoteEnv` assertion (`:667`).
  - `devcontainer.json` has no git `remoteEnv`.
  - Compose `dev.environment` has the four `${…:-}` lines.
  - Secrets still appear only in `egress-proxy`, and as `proxy-managed` in `dev`.
- **Status and pending recreate:** in `status.test.mjs`, put a fake `docker` first on `PATH`, written inline as in `inspect.test.mjs:382`. It returns canned `inspect` labels for these cases:
  - unchanged → `false`;
  - expression changed → `true`;
  - no record → `unknown`;
  - the fake records that no command read `Config.Env`.
- Runtime INV-3 stays covered by the existing `tests/compose-smoke.test.mjs`. Don't run it for this ticket.
- Run only `node --test skills/dev-container/scripts/test/assembler.test.mjs skills/dev-container/scripts/test/status.test.mjs`.

## Comments

Built. `compose-render.mjs`: `renderDevcontainerJson` renders `remoteEnv: {}` (the four git lines are gone); the four `${…:-}` lines were already in the `dev` environment (kit-loader `devEnv`), now covered by a snapshot. The `dev` service gets a label `dev-setups.env-expressions` holding a sha256 of the `${…}` expressions (never values) of `dev` and `egress-proxy`, built by `envExpressionsHash` in `manifests.mjs`. `status.mjs`: git identity's host variable and presence come from the `dev` compose environment (`gitHostVar`); `shadowWarningsFor` includes git identity names; pending recreate compares the container's label (read from the existing `Config.Labels` inspect, never `Config.Env`) with the hash recomputed from the compose files, `unknown` when the container has no label. The `remoteEnv` comparison stays for Secrets. Tests: assembler snapshots next to INV-3; one `status.test.mjs` test with an inline fake `docker` (unchanged, no record, changed, and no call mentions `.Env`); `helper.test.mjs` `addRemoteEnv` fixture adapted to the empty `remoteEnv` (spawn guard untouched). References: `status.md`, README.

Not run: compose-smoke (runtime INV-3). Migration: existing projects need `assemble` and `H up --recreate`; until recreated they report `unknown` for the compose environment. Deviation: onboard/migrate references had no git-identity `remoteEnv` mention, so unchanged. The code-review step was skipped on instruction.
