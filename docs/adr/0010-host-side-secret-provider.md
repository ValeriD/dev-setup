---
status: accepted
extends: ADR-0006
---

# Host-side Secret Provider wraps every devcontainer CLI call

ADR-0006 and ADR-0009 deliver Secrets to `egress-proxy` from host environment variables, which users had to export by hand. We let a **Secret Provider** (a secret manager such as Infisical) supply them instead, without any value passing through the helper, its JSON output, logs or agent context (`INV-3`).

- **One wrapping seam.** `devcontainer()` in `skills/dev-container/scripts/docker.mjs` runs every devcontainer CLI call (`up`, `first-lockfile`, `import-lockfile`, the frozen install) as `provider.wrap(binding, ['npx', '-y', <cli>, ...args])`. For `infisical` that is `infisical run --projectId … --env … [--path …] [--domain …] -- npx …`. Compose then interpolates `${NAME:-}` for `egress-proxy` when the wrapped `up` creates the container. Direct `docker` and cosign calls are not wrapped.
- **Narrow adapters.** `secret-provider.mjs` holds the registry (`env`, `infisical`); each adapter is `{ name, check, wrap }`. `env` is the default and passes the command through unchanged. A new provider is a new adapter only.
- **Host-only config.** Non-secret bindings live in `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json` (`version: 1`, `default`, `projects` keyed by canonical path or `origin` slug; the path wins, then the slug, then `default`, merged field by field). Unknown keys and value-like fields are rejected. Nothing is stored in the Consuming Project.
- **Fail closed.** Once a provider is configured (per project or via `default`), a failed `check()` or a missing binding field makes `H` return `{ ok: false, error, hint }` before any devcontainer call. It never falls back to `env`. Resolution and `check()` run once per `H` invocation.
- **No value reaches `H`.** `check()` tests the binary on `PATH`, then runs `wrap(cfg, ['true'])` with `stdio: 'ignore'` and reads only the exit code. No `user`, `token`, `secrets` or `export` subcommand is used, and nothing runs `docker compose config` or trace logging under `wrap`.
- **Strictly host-side.** No provider CLI, token, machine identity or session file is mounted into `dev`, `egress-proxy` or `mcp-gateway`.
- **Precedence: assumed provider-wins, pending the user's manual check (ticket 01 Comments).** The provider's values are assumed to override identically named host variables; names the provider lacks are inherited from the host. The fake `infisical` in the tests behaves this way. This section is updated with the result once the user reports it.

## Considered Options

- **Auto-detect `.infisical.json`:** rejected. A project file would let a Consuming Project choose which secret manager, project and environment the host reads.
- **An Infisical token or machine identity in the containers:** rejected. It puts a token that can read every Secret next to the code ADR-0006 isolates.
- **Git identity through `remoteEnv`:** rejected. A VS Code attach is unwrapped and would blank it; it lives in the `dev` service's compose `environment`.

## Consequences

- Without any config nothing changes.
- The human setup guide is [`docs/secret-providers.md`](../secret-providers.md).
- Rotating a Secret or changing identity needs `H up --recreate`.
- Launching an IDE through the provider is a separate feature (`.scratch/ide-launch/`).
