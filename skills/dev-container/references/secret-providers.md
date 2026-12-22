# Secret Providers

A **Secret Provider** is a secret manager on the host (`infisical`; `env`, the default, means plain host variables) that supplies Secret values and git identity when `H` starts the container. `H` runs every devcontainer CLI call inside the provider (`infisical run … -- <cmd>`), so values go from the secret manager straight to the container and never through `H`, its JSON, or you.

Bindings live on the host in `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`, never in the Consuming Project. The file holds only non-secret fields: `provider`, `projectId`, `env` (default `dev`), `path` (default `/`), `domain` (self-hosted `https://` URL). A `default` binding applies to every project; a project's own entry, keyed by its `origin` `<owner>/<repo>` slug or by its canonical path, wins field by field.

## Names only

The same rule as for host variables: only **names** pass through you. Never ask for, read or write a value. With a provider that also means:

- Run the provider's CLI only through `H`. `infisical login` is the user's to run in their own terminal.
- Reading `secrets.json` is fine (it holds no values). Writing it goes through `H bind-secrets`.
- A missing name is fixed by the user in the secret manager, not by an `export` on the host.

## Bind a project

Writing the binding is a host change outside the project, so ask once first, naming the file and the entry: "Write this project's Secret Provider binding (`<provider>`, project `<id>`) to `<path to secrets.json>`? It replaces this project's entry and keeps every other one." On no, skip `bind-secrets`: `secrets.json` stays as it is, and the provider is not set up for this project. A re-run with corrected fields for the same binding needs no second question.

`H bind-secrets <dir> --provider <name> [--project-id <id>] [--env <env>] [--path <path>] [--domain <url>]` writes the project's entry (replacing its old one, keeping every other entry), then runs the provider's check: a dry run that reads only the exit code. Pass only what the user gave; `env` and `path` fall back to the `default` binding, then to `dev` and `/`. Read the result:

- `ok: true`: bound under `key`, and the provider is usable.
- `ok: false`, `written: false`: nothing was written. Show `error` (an unknown provider, a field the provider does not take, a value that looks like a secret, a missing `projectId`, or an invalid `secrets.json`) and ask the user for the corrected field.
- `ok: false`, `written: true`: the binding is written but the provider is not usable. Show `provider.hint` and stop the binding step; once the user has fixed it, run the same `bind-secrets` again.

## Fail closed

Once a project resolves to a provider other than `env`, every `H` command that runs the devcontainer CLI (`up`, `first-lockfile`, `import-lockfile`, `frozen-install`) returns `ok: false` with `error` and `hint` before starting anything when the provider is not usable. It never falls back to host variables. Show the `hint` and stop:

| `hint` | Meaning |
|---|---|
| install the Infisical CLI | `infisical` is not on the host `PATH`. |
| run `infisical login` and check projectId/env/path/domain | The session expired, or the binding points at the wrong project, environment, path or domain. |
| fix `<path to secrets.json>` | The config is invalid or the binding lacks a required field (`error` names it). Re-run `H bind-secrets` with the field ([Bind a project](#bind-a-project), asking first). |

`H status` keeps working: `env.provider.ok` is `false`, every `set` is `null` (unknown), and the `hint` is what to show ([status.md](status.md)).

## GitHub tokens

A provider holds both under their host variable names, in the bound project and environment: the repository PAT (`DEV_SETUP_GITHUB_PAT`; only this repository) and, for private add-ons, the add-ons PAT (`DEV_SETUP_ADDONS_GITHUB_PAT`; read-only Contents on the add-on repositories only). `H up` asks the provider for the add-ons PAT and stops without it. Scopes and renaming: [The two GitHub tokens](addons.md#the-two-github-tokens).

## Missing names

`H status <dir> --skip-image-check` lists `env.missing`: the Secrets and git identity names (`GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`) that neither the host nor the provider sets. With a provider, tell the user to add each **name** in the secret manager (the project and environment bound) and then run `H up <dir>`. A missing name is a warning (the container starts, and that variable is empty inside it), except the add-ons PAT, which stops `H up`. Each `env.warnings` line names a variable set on the host and overridden by the provider; pass it on as it is.

## Recreate and VS Code

- **Rotation or a changed identity**: values reach the container only when it is created. After the user rotates a Secret or changes git identity in the secret manager, the change applies with `H up <dir> --recreate` (ask once, as for any recreate). `H status` does not detect it.
- **VS Code attaches to the container `H up` created.** VS Code runs the devcontainer CLI without the provider, so a container VS Code creates or rebuilds ("Rebuild Container") gets empty Secrets and git identity. Tell the user to start and recreate with `H up` and then attach VS Code to the running container.
