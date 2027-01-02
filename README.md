# dev-setup

Hardened dev containers with Claude Code and Codex layered in via composable Kits. Each project gets its own Toolchain, Kits, and Agent Add-ons (skills, plugins, hooks, and MCP servers) inside its Dev Container, so your host setup stays clean.

Pick a Preset, run one command, and the whole stack starts: Dev Container, Egress Proxy, sidecars, skills and MCP servers. With `frontend-development`, an Agent opens a page served on the container's `localhost` in a browser (`playwright-cli`).

Only the Node Toolchain exists so far.

## What you get

Inside the Dev Container:

- **Agents:** Claude Code and Codex layered via digest-pinned Kit Images at exact versions, with auto-update off. `claude-yolo` and `codex-yolo` skip the permission prompts.
- **No root:** you work as `node`. There is no sudo, every capability is dropped, and `no-new-privileges` is on.
- **Limited network:** outbound traffic runs on an `--internal` Internal Network through the Egress Proxy allowlist. If the proxy is unreachable or a domain isn't allowed, traffic fails closed.
- **No host credentials:** the container sees no host SSH agent and no host git credentials. GitHub access is opt-in, through a fine-grained token injected only by the Egress Proxy for that one repository.
- **Protected Paths:** the project's `.git/hooks`, `.git/config`, `.devcontainer` and `.vscode` are read-only, so an agent can't change its own Dev Container configuration.
- **Safer installs:** pnpm is enforced, and new package versions are held back for 7 days.
- **A browser, when you want one:** the Playwright Kit runs it in a sidecar with no internet route ([README](catalog/kits/playwright/README.md)).
- **Nothing changes unasked:** images and definitions are held in `.devcontainer/addons.lock.json` until you update them.
- **Agent Add-ons:** skills, plugins, hooks, and MCP servers declared in `.devcontainer/addons.json` and pinned to exact commits or versions. They are assembled during `docker build` by the Add-on Builder.
- **Secrets:** only their names are written down. You set the values on your host, or let a Secret Provider such as Infisical supply them ([setup guide](docs/secret-providers.md)); the Egress Proxy injects them at the network boundary.
- **Logins:** your Claude and Codex logins survive a rebuild, and each project has its own.

Terms such as Toolchain, Kit, Kit Image, Agent Add-on, and Preset are defined in [`CONTEXT.md`](CONTEXT.md). Why things work the way they do is recorded in [`docs/adr/`](docs/adr/).

## Use it in a project

### With the `/dev-container` skill (recommended)

Install the skill once from this checkout:

```sh
(cd skills/dev-container/scripts && npx -y pnpm@11.0.0 install --frozen-lockfile)
ln -s "$PWD/skills/dev-container" ~/.claude/skills/dev-container
```

Then, in Claude Code on your host, run `/dev-container`. It can:
- set up a local folder, a GitHub URL or a new repository;
- migrate a project that has its own dev container, one from an older dev-setups, or an npm or yarn lockfile;
- update the images and Kit versions, after showing what changes;
- add or remove Presets, Kits, Agent Add-ons, egress domains, and Secret names;
- show the project's status.

It never commits. To start or restart the container yourself:

```sh
H="node /path/to/dev-setups/skills/dev-container/scripts/dev-container.mjs"
$H up /path/to/project              # regenerates first only if addons.json changed
$H up /path/to/project --recreate   # applies changes to an existing container
```

### What is in `.devcontainer/`

`addons.json` holds every choice for the project. `H` generates every other file there from it and `addons.lock.json`; commit them all. Images are resolved and verified only on the first assemble, when something is added that the lockfile lacks (such as a Kit), on `H update`, and on `H migrate` for the MCP Gateway and any image an older project never pinned. Hand edits of generated files are unsupported: `H validate` reports them and the next regeneration overwrites them. There is no override file; something a project needs is added as a Kit ([ADR 0011](docs/adr/0011-generated-dev-container-from-manifest-and-lockfile.md)).

The skill finds this repository through the symlink, so if you move the checkout, run `ln -sfn` again.

### By hand

```sh
H="node /path/to/dev-setups/skills/dev-container/scripts/dev-container.mjs"
$H assemble node . --image ghcr.io/valerid/dev-setup/node@sha256:<digest>   # first time only
$H up .
```

`H up` runs `@devcontainers/cli@0.89.0` through `npx`. To run it yourself, do it from outside the project folder: in a project whose `package.json` names pnpm as its package manager, `npx` refuses to start.

On your host, before you start the container:
- `DEV_SETUP_GITHUB_PAT` (optional): a fine-grained GitHub token scoped to this repository only (Contents read and write, or read-only if the container never pushes). Only the Egress Proxy receives it.
- `DEV_SETUP_ADDONS_GITHUB_PAT` (needed only with private Agent Add-ons): a second fine-grained token with Contents **read-only** on the private add-on repositories, and nothing else. Only the image build receives it; `H up` stops if it is missing. One can serve all your projects. Rename either variable with `patEnvVar` or `addonsPatEnvVar` in `.devcontainer/addons.json`.
- `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`: your git identity, so commits made in the container carry your name. They are passed through the `dev` service's compose environment when the container is created, so changing them needs `H up --recreate`.

VS Code's "Reopen in Container" works too, but VS Code passes more of the host into the container than the CLI does ([checklist](docs/manual/vscode-reopen-in-container.md)).

## Work on this repository

| Command | What it tests | Needs |
|---|---|---|
| `npm run test:unit` | Tier 1 unit & contract tests (pins, Renovate, CI changes, Kits, assembler, Add-on library, `egress-proxy`, `mcp-gateway`) | Node 24, Go |
| `npm run test:skill` | the skill's helper scripts and Agent Add-on library | Node 24 |
| `npm run test:mcp-gateway` | the isolated MCP Gateway sidecar | Node 24 |
| `npm test` | full acceptance & smoke suites: build, hardening, Kits, Agent Add-ons, and one Preset from an empty folder (`tests/one-command-smoke.test.mjs`) | Docker; the first run pulls the ~2.5 GB Playwright image |

`npm test` deletes only the Docker containers, images and volumes it created. `DEV_SETUP_TEST_KEEP=1` keeps them so you can debug. Logins, VS Code and the skill's conversations are checked by hand: [`docs/manual/`](docs/manual/).

Work is tracked as tickets in `.scratch/<feature>/issues/`. The code layout is in [`ARCHITECTURE.md`](ARCHITECTURE.md).

### Authoring a new Kit (`/build-kit`)

Install the Kit authoring skill from this checkout (zero extra dependencies):

```sh
ln -s "$PWD/skills/build-kit" ~/.claude/skills/build-kit
```

Run `/build-kit` inside this repository to research a target tool/service, review the proposed Kit manifest and `INV-1`–`INV-9` check, scaffold `catalog/kits/<name>/`, wire Renovate and tests, and verify with `scripts/check-pins.sh` and `scripts/check-kit-image.sh`.

## How releases work

GitHub Actions splits PR verification (`.github/workflows/ci.yml`, read-only) from `main` publishing (`.github/workflows/release.yml`), running only the jobs a change needs:

| Change | What runs |
|---|---|
| Docs, `catalog/presets/*` but `frontend-development`, `renovate.json`, or Tier-1 unit tests | `unit` only (~30s, zero Docker) |
| Single `catalog/kits/<name>/*` | builds and checks only that Kit Image on PR, and runs `smoke` unless only Markdown changed; publishes + signs on `main` |
| `catalog/presets/frontend-development.json` | `unit` + `smoke` |
| Smoke tests or runtime skill scripts | `unit` + Docker `smoke` suites (nothing published) |
| Toolchain / `core/*` inputs, or manual `workflow_dispatch` | PRs run `unit` + `build-images` + `smoke`; merges to `main` go straight to `publish` (build from cache, push, cosign sign, SBOM + SLSA attest); `workflow_dispatch` runs everything |

A publish produces signed `linux/amd64` images on GHCR (`ghcr.io/valerid/dev-setup/node`, `kits/<name>`, `egress-proxy`, `mcp-gateway`, `addon-builder`) with keyless cosign signatures and SBOM + SLSA provenance attestations.

Renovate opens PRs for every pinned base image, tool version, and Pinned Ref (`automerge: false`). Nothing is merged automatically.

### Check an image yourself

```sh
IMG=ghcr.io/valerid/dev-setup/node@sha256:<digest>
cosign verify $IMG \
  --certificate-identity-regexp '^https://github.com/ValeriD/dev-setup/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify oci://$IMG --repo ValeriD/dev-setup
```

The skill runs a stricter version of this check before it writes any digest to a project.

### One-time setup still open

1. Make the GHCR packages `dev-setup/node`, `dev-setup/egress-proxy`, `dev-setup/mcp-gateway`, `dev-setup/addon-builder`, and `dev-setup/kits/*` public. Until then, nobody can pull them without logging in.
2. Install the [Renovate app](https://github.com/apps/renovate) on this repository only.
