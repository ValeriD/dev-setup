# Secret Providers: set up Infisical once, onboard any project

A **Secret Provider** is a secret manager on your host that supplies the values of your Secrets, and your git identity, when the Dev Container starts. You set it up once. After that you do not export Environment Variables by hand for each project.

Two providers exist:

- `env` (the default): plain Environment Variables on the host. Without a config file nothing changes: you export the variables yourself, as before.
- `infisical`: values come from [Infisical](https://infisical.com).

This guide covers Infisical. Why it works this way is in [ADR-0010](adr/0010-host-side-secret-provider.md).

## How it works

`H` is the helper, `node /path/to/dev-setups/skills/dev-container/scripts/dev-container.mjs`. Normally the `/dev-container` skill runs it for you.

When a project is bound to Infisical, `H` runs every devcontainer CLI call inside `infisical run ... -- <command>`. The values go from Infisical to the container start, and they never pass through `H`, its output or the agent. The Secrets reach only the Egress Proxy, which injects them at the network boundary. The Dev Container sees `proxy-managed` placeholders, as before. Git identity is the one exception: `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` reach the `dev` service itself, so commits carry your name.

No Infisical CLI, token or session file is mounted into any container. Everything stays on the host.

## 1. Install the CLI and log in

Install the Infisical CLI on the host ([install instructions](https://infisical.com/docs/cli/overview)), then log in in your own terminal:

```sh
infisical login
```

Log in yourself. The agent never runs `infisical login`.

### Cloud or self-hosted

Infisical Cloud needs nothing more. For a self-hosted instance, give its `https://` URL as `domain` when you bind a project (below), and log in against it. Any other `domain` value is rejected.

## 2. Create the Infisical projects

Create two kinds of project in Infisical. Use an environment named `dev` in each (the default; any other name works if you bind it).

- **`dev-shared`**: holds what every project needs, such as `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`, and any future shared Secret. Import it into each project's `dev` environment through Infisical's Secret Imports, so you set a shared value once.
- **One project per Consuming Project**: holds that project's own Secrets. Their names come from its Kits (for example `CLOUDFLARE_API_TOKEN`, or a token for an MCP server). The [GitHub tokens](#github-tokens) go here too, or the add-ons one in `dev-shared`.

Add the **names** and values in Infisical's own interface. Names only ever pass through `H` and the agent.

To see which names a project needs and which are missing, run `/dev-container` status, or:

```sh
H status <dir> --skip-image-check
```

Read `env.missing`: the Secret (including Kit Secrets, the names only `egress-proxy` receives) and git identity names that neither the host nor Infisical sets. A missing name is a warning: the container still starts, and the variable is empty inside it. The exception is the add-ons token, without which `H up` stops.

### GitHub tokens

| Name | For | Minimum scope | Reaches |
|---|---|---|---|
| `DEV_SETUP_GITHUB_PAT` (or `patEnvVar`) | `git pull` and `git push` in the container | a fine-grained token for that one repository: Contents read and write, or read-only without pushing | the Egress Proxy only |
| `DEV_SETUP_ADDONS_GITHUB_PAT` (or `addonsPatEnvVar`) | fetching private skills, plugins and hooks | a fine-grained token for the private add-on repositories only: Contents read-only | the image build only |

Neither stands in for the other. `status` reports the first under `env.pat`; unset, only `git push` fails. It reports the second under `env.addonsPat` when the project has private add-ons, and `H up` stops until it is set.

## 3. Bind a project

Ask `/dev-container` to onboard the project. When your host has a non-`env` provider, it asks for the Infisical project ID (not a secret), binds the project, and lists the missing names.

The binding is written by `H bind-secrets`, not by hand:

```sh
H bind-secrets <dir> --provider infisical --project-id <project-id> [--env <env>] [--path <path>] [--domain <https-url>]
```

It writes the entry, keeps every other entry, then runs a dry check of the login. Read the result:

- `ok: true`: bound, and the provider works.
- `ok: false`, `written: false`: nothing was written. `error` says why (an unknown provider, a field the provider does not take, a value that looks like a secret, a missing `projectId`, or an invalid `secrets.json`).
- `ok: false`, `written: true`: the binding is written but Infisical is not usable. Fix the login, then run the same command again.

### The `secrets.json` format

The file is `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`, on the host only. It never lives in the Consuming Project. It holds non-secret fields only:

```json
{
  "version": 1,
  "default": { "provider": "infisical", "projectId": "<dev-shared-project-id>" },
  "projects": {
    "<owner>/<repo>": { "provider": "infisical", "projectId": "<project-id>", "env": "dev", "path": "/" }
  }
}
```

| Key | Meaning |
|---|---|
| `version` | Always `1`. |
| `default` | A binding applied to every project. |
| `projects` | Per-project bindings, keyed by the canonical path or by the project's git `origin` as `<owner>/<repo>`. |
| `provider` | `env` or `infisical`. |
| `projectId` | The Infisical project ID. Required for `infisical`. |
| `env` | The Infisical environment. Default `dev`. |
| `path` | The folder inside the environment. Default `/`. |
| `domain` | A self-hosted `https://` URL. Omit it for Infisical Cloud. |

A project's own entry wins over `default`, field by field. An unknown key, or a value that looks like a secret, makes the whole file invalid. Prefer `H bind-secrets` over editing it.

## 4. Start the container with `H up`

```sh
H up <dir>
```

Let `H up` create the container, then attach VS Code to it. Do not use "Reopen in Container" or "Rebuild Container" to create it. VS Code runs the devcontainer CLI without Infisical, so a container it creates gets empty Secrets and an empty git identity. If that happens, the Egress Proxy lists the empty names in its status:

```sh
curl -s http://egress-proxy:8080/status
```

Run that inside the Dev Container. It prints `{"missingSecrets":[...]}`, names only. Fix it with `H up <dir> --recreate`.

## 5. Rotate a Secret or change identity

Values reach the container only when it is created. After you change a Secret or your git identity in Infisical, run:

```sh
H up <dir> --recreate
```

`H status` does not detect a changed value. It can detect a changed compose expression, as `pendingRecreate`.

If a project was onboarded before git identity moved into the compose `environment`, run `assemble` again and then `H up --recreate`. Until then `H status` reports `unknown` for the pending recreate.

## When something fails

Once a project is bound to Infisical, `H up` and the other commands that run the devcontainer CLI fail closed. They stop before starting anything and never fall back to host variables. The `hint` says what to do:

| Hint | Meaning |
|---|---|
| install the Infisical CLI | `infisical` is not on the host `PATH`. |
| run `infisical login` and check projectId/env/path/domain | The session expired, or the binding points at the wrong project, environment, path or domain. |
| fix `<path to secrets.json>` | The config is invalid or lacks a required field. Run `H bind-secrets` again. |

`H status` still works in that state: `env.provider.ok` is `false` and each name is `set: null` (unknown). If a name is set on the host and Infisical overrides it, `warnings` says so (names only).

## Which value wins: not checked yet

If a name exists both as a host variable and in Infisical, which value reaches the container is not yet confirmed against real Infisical. The tests assume Infisical wins, and the check is pending ([ADR-0010](adr/0010-host-side-secret-provider.md)). Until then, do not rely on either: keep a given name in one place only.
