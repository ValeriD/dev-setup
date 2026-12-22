---
type: technical-design
status: proposed
touches:
  - skills/dev-container
  - docs
adrs:
  - ADR-0010
---

# Technical Design: Host-side Secret Provider (`env` + `infisical`)

## Design capsule

Secrets and git identity for a Consuming Project come from a host-side **Secret Provider** (a secret manager such as Infisical) instead of hand-exported shell variables, with zero values ever passing through `H`, its JSON output, logs, or agent context (`INV-3`).

- **Narrow adapter:** each provider is `{ name, check(cfg), wrap(cfg, cmdArgs) }`. `wrap` returns the command line that runs `cmdArgs` with the provider's values injected into the child's environment (`infisical run … -- <cmd>`). `env` (default) passes `cmdArgs` through unchanged. Future providers (`bws`, `op`, `sops`) are new adapters only.
- **One wrapping seam:** `devcontainer()` in `skills/dev-container/scripts/docker.mjs` wraps every devcontainer CLI call through the resolved provider. Compose interpolates `${NAME:-}` for `egress-proxy` (Secrets) and `dev` (git identity) when the wrapped `H up` creates the container.
- **Host-only config:** non-secret bindings live in `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`, never in the Consuming Project.
- **Fail closed:** once a provider is configured (per project or via `default`), a failed `check()` or a missing binding field stops `H` with a hint. It never falls back to `env`.
- **Git identity moves to compose:** `GIT_AUTHOR_*`/`GIT_COMMITTER_*` move from `devcontainer.json` `remoteEnv` to the `dev` service's compose `environment`, so a VS Code attach (unwrapped) cannot blank them.
- **Status by name only:** `H status` learns which names are set by re-running a small helper under `wrap` that prints `{name: boolean}`.
- **Out of scope:** launching an IDE through the provider (`.scratch/ide-launch/`), and any change for Docker Sandboxes (sbx).

## Existing shape

- `docker.mjs` `devcontainer(args)` runs `npx -y @devcontainers/cli@… <args>` with the helper's own environment. Callers: `up` (`project.mjs:206`), `first-lockfile` (`:225`), `import-lockfile` (`:243`), and the frozen install (`:264`).
- `kit-loader.mjs` renders each Secret into `egress-proxy`'s compose `environment` as `NAME: ${NAME:-}` (`:473`, PAT at `:549`). An unset host variable silently becomes an empty string; `egress-proxy` `GET :8080/status` reports it in `missingSecrets`.
- `compose-render.mjs` `renderDevcontainerJson` writes `remoteEnv` `GIT_AUTHOR_*`/`GIT_COMMITTER_*` = `${localEnv:GIT_AUTHOR_*}`. The devcontainer CLI and VS Code evaluate `remoteEnv` on every attach/exec from their own environment.
- `status.mjs` `hostEnv()` (`:225`) checks `isSet()` against the helper's `process.env`, and its pending-recreate check (`:297–304`) compares `remoteEnv` with the container's `devcontainer.metadata` label.
- No host config directory exists yet; `.infisical.json` is not read anywhere.

---

## 1. Provider module (`skills/dev-container/scripts/secret-provider.mjs`)

```js
// registry
export const PROVIDERS = { env, infisical };

// adapter shape
{ name, fields, check(cfg) -> { ok, hint? }, wrap(cfg, cmdArgs) -> [bin, ...args] }
```

### `env`
- `check` → `{ ok: true }`. `wrap(cfg, cmd)` → `cmd`.

### `infisical`
- `wrap(cfg, cmd)` →
  `['infisical', 'run', '--projectId', cfg.projectId, '--env', cfg.env, '--path', cfg.path, ...(cfg.domain ? ['--domain', cfg.domain] : []), '--', ...cmd]`
- `check(cfg)`:
  1. The `infisical` binary is on `PATH`; otherwise `{ ok: false, hint: <install link> }`.
  2. Dry run: spawn `wrap(cfg, ['true'])` with `stdio: 'ignore'` and read only the exit code. Non-zero → `{ ok: false, hint: 'run `infisical login` and check projectId/env/path/domain' }`.
  - Never call `infisical user …`, `infisical secrets …`, `infisical export`, or any subcommand that prints a token or value. Never capture the dry run's stdout/stderr.

### Precedence
The provider's values win over identically named host variables. Names the provider lacks are inherited from the host environment (the gap-filling behavior of `infisical run`). The implementing ticket pins the real CLI behavior in a test. When a host variable is shadowed, `H status` and `H up` add a name-only warning (`warnings: ["CLOUDFLARE_API_TOKEN is set on the host and overridden by infisical"]`) to their JSON output (ticket 02). The warning is computed by the Section 4 name-presence helper (`setByProvider && setOnHost`), never by comparing values.

## 2. Config (`${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`)

```json
{
  "version": 1,
  "default": { "provider": "infisical", "env": "dev" },
  "projects": {
    "ValeriD/my-frontend": { "provider": "infisical", "projectId": "4f1c…", "env": "dev" },
    "/home/valeri/src/scratch-app": { "provider": "env" }
  }
}
```

- **Binding fields:** `provider` (required, a registry key), `projectId` (required for `infisical`), `env` (default `dev`), `path` (default `/`), `domain` (optional, `https://` URL for self-hosted).
- **Validation (fail closed):** unknown top-level or binding keys are rejected. So is a value that looks like a secret: a field named like `token`/`secret`/`key`/`password`, or a string longer than 128 characters outside `domain`. `version` must be `1`. A missing file means `{ default: { provider: "env" } }`.
- **Resolution:** the canonical absolute project path first, then the `origin` remote's `<owner>/<repo>` slug, then `default`. A `default` binding is merged under the project binding, which wins field by field. After the merge, a required field that is still missing is an error naming the field and the config path.
- `.infisical.json` in the project is **not** read.
- The module is pure: `resolveBinding({ configText, projectPath, originSlug })` → `{ binding } | { error }`. File and git I/O stay in thin callers so Tier 1 tests need no filesystem.

## 3. Wrapping seam (`docker.mjs`)

- `devcontainer(args, opts)` takes the resolved provider and binding (or resolves them from `opts.project`) and spawns `provider.wrap(binding, ['npx', '-y', DEVCONTAINER_CLI, ...args])`.
- Per `H` invocation, resolution and `check()` run once (memoized). A failed check returns `{ ok: false, error, hint }` from the subcommand before any devcontainer call.
- `up`'s failure `log` stays a tail of devcontainer CLI output. Never run `docker compose config`, `--log-level trace`, or any command that prints interpolated compose under `wrap`.
- Direct `docker` calls (`docker()`, `imagetools`, cosign) are **not** wrapped: they never need Secrets.

## 4. `H status` name presence

- New internal subcommand `H env-presence --names A,B,C`. It prints `{ "A": true, "B": false }` from its own `process.env` and nothing else. It refuses any argument other than `--names`.
- `status` spawns itself as `provider.wrap(binding, [process.execPath, <helper path>, 'env-presence', '--names', …])`, parses the JSON, and replaces `isSet()` with the result. For the shadow warning it also notes which names were set in its own (unwrapped) `process.env`.
- When `check()` fails, `status` still runs. It reports `env.provider: { name, ok: false, hint }` and marks every name `set: null` (unknown) instead of `false`.

## 5. Git identity from compose (`compose-render.mjs`, `status.mjs`)

- `renderDevcontainerJson` drops the four `remoteEnv` git lines. `remoteEnv` stays for anything else that legitimately needs it.
- `renderComposeYaml` adds them to `services.dev.environment`: `GIT_AUTHOR_NAME: ${GIT_AUTHOR_NAME:-}`, `GIT_AUTHOR_EMAIL: ${GIT_AUTHOR_EMAIL:-}`, `GIT_COMMITTER_NAME: ${GIT_AUTHOR_NAME:-}`, `GIT_COMMITTER_EMAIL: ${GIT_AUTHOR_EMAIL:-}`. They are Environment Variables, not Secrets, so `dev` may hold them.
- `status` `hostEnv()` reads git identity's host variable from the `dev` service's compose `environment` (as `composeEnvName` already does for `egress-proxy`) instead of `remoteEnv`.
- Pending recreate: compare the compose `dev`/`egress-proxy` `environment` **expressions** (the `${NAME:-}` text) against what the container was created from, using compose labels or a stored hash of the rendered files. Never read the container's `Config.Env`, because it holds values. If no comparable record exists, report `unknown` instead of guessing.
- Existing projects pick up the change on their next `assemble` and `H up --recreate`. Changing identity or rotating a Secret needs `--recreate`, which is documented but not detected.

## 6. Onboard flow (skill)

When the host config has a non-`env` `default` provider (or the user names one):
1. Ask for the provider project ID (non-secret). Write the binding under the `origin` slug, or under the canonical path when there is no remote.
2. Run `check()` through `H`. On failure, show the hint and stop the binding step. Nothing else is written.
3. Run the Section 4 name-presence check for the Kit Secrets plus `GIT_AUTHOR_NAME`/`GIT_AUTHOR_EMAIL`. Report missing **names** as a warning (add them in Infisical, then `H up`). Missing names do not block onboarding.

A new `H` subcommand writes the binding (`bind-secrets DIR --provider … --project-id … [--env …] [--path …] [--domain …]`), so the agent never hand-edits `secrets.json`. It validates through the same Section 2 rules and preserves other entries.

## 7. Documentation

- `docs/secret-providers.md` (human setup guide):
  - Infisical Cloud vs self-hosted (`domain`).
  - A `dev-shared` project holding `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, and future shared Secrets, imported through Secret Imports into each project's `dev` environment.
  - Per-project Secrets.
  - `infisical login`.
  - `H up --recreate` after rotation.
  - Let `H up` create the container and attach VS Code afterwards; a container VS Code creates gets empty values (check `egress-proxy` `/status`).
- `skills/dev-container/references/secret-providers.md`: the agent-facing rules (names only, `bind-secrets`, fail-closed errors). `onboard.md`, `status.md` and `egress-and-secrets.md` link to it.
- `CONTEXT.md`: add **Secret Provider**.
- `docs/adr/0010-host-side-secret-provider.md`: records the host-only wrapping decision, fail-closed semantics, git identity via compose, and the rejected options (`.infisical.json` auto-detect, an Infisical token in containers, the `remoteEnv` git identity).

## 8. Security invariants

- **INV-3 holds:** values flow secret manager → wrapped devcontainer CLI → Compose → `egress-proxy` (Secrets) / `dev` (git identity only). `dev` and `mcp-gateway` still see `proxy-managed` for Secrets.
- **Strictly host-side:** no provider CLI, token, machine identity or session file is mounted into `dev`, `egress-proxy` or `mcp-gateway`.
- **No value reaches `H` output:** `check()` discards output, `env-presence` emits booleans only, and the shadow warning compares presence, not values.
- **Fail closed** as in Section 2/3.

## 9. Testing

Plug into the existing test setup; don't alter it. The feature adds no new test files, npm scripts, tiers, env gates or containers (one shared test fixture module, `tests/provider-fixtures.mjs`, was added as an approved exception in ticket 12). Every test is Tier 1 and already runs in `test:unit` or `test:skill`.

| Seam | File | Pattern |
|---|---|---|
| `resolveBinding`, validation, `wrap` argv, `bind-secrets` | `test/helper.test.mjs` | in-process asserts; `h()` with temp `HOME`/`XDG_CONFIG_HOME` |
| Every `devcontainer()` call wrapped, fail-closed, `check()` output thrown away | `test/helper.test.mjs` | fake `infisical`/`npx` first on `PATH`, written inline (as in `inspect.test.mjs:382`) |
| `env-presence`, provider presence, shadow warning | `test/status.test.mjs` | `h()`, `SECRET_VALUE` never-printed assertions, fake `infisical` on `PATH` |
| Git identity rendering, INV-3 placement | `test/assembler.test.mjs` | compose/devcontainer snapshots next to the `:667` INV-3 assertion |
| Pending recreate | `test/status.test.mjs` | fake `docker` on `PATH` with canned `inspect` labels; never reads `Config.Env` |
| Runtime INV-3 | `tests/compose-smoke.test.mjs` | unchanged; not rerun for this feature |

- **The only change to existing test code:** the spawn guard (`helper.test.mjs:477`) allows `'infisical'` as a fifth literal. Provider binaries come only from a fixed constant.
- **Infisical precedence** (design section 1) is not tested. The user checks it once by hand against real Infisical, with a probe that prints `host-wins`/`provider-wins` and never a value. ADR-0010 records the result, and the fake `infisical` copies it.

## 10. Implementation slices

| # | Ticket | Model | Blocked by |
|---|---|---|---|
| 01 | Provider registry, config, wrapping in `devcontainer()`, fail-closed, ADR-0010, `CONTEXT.md` | Sonnet | — |
| 02 | `H status` name presence via `env-presence` + shadow warning | Sonnet | 01 |
| 03 | Git identity from compose `environment` + status/pending-recreate | Sonnet | 01 |
| 04 | `bind-secrets` + `/dev-container` onboard flow + skill references | Opus | 01, 02 |
| 05 | `docs/secret-providers.md` | Sonnet | 01, 03 |
