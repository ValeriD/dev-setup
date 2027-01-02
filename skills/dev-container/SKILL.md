---
name: dev-container
description: Wire a project to a hardened dev-setups Dev Container from the host. Use when the user wants to onboard a project (a local folder, a GitHub URL, or a new repo) onto a Dev Container, migrate an existing project (its own dev container, an npm or yarn lockfile, or an older dev-setups one without a lockfile) onto one, update its images and Kit versions, allow or disallow an egress domain, add or remove a Secret (by host environment variable name) for an MCP server or the whole container, add or remove an Agent Add-on (skill, plugin, hook, MCP server) after reviewing it, list, add or remove a Kit (a browser, a CLI, a companion service), adopt, remove, save, edit or resync a Preset, or show a project's Dev Container status (image, Presets, Pinned Ref ages, egress, missing host variables, pending recreate).
---

# dev-container

You run on the host and change a **Consuming Project**'s `.devcontainer/` so it develops inside a published **Toolchain** with composable **Kits** and **Agent Add-ons**. Speak in the `CONTEXT.md` terms of the dev-setups repository: Dev Container, Toolchain, Kit, Kit Image, Agent Add-on, Add-on Manifest, Add-on Layer, Add-on Builder, Preset, Pinned Ref, Egress Allowlist, Egress Proxy, Secret, Secret Provider, Environment Variable, Protected Paths, Consuming Project.

## The helper

`H` means `node <this skill's base directory>/scripts/dev-container.mjs`. It prints one JSON document; a non-zero exit is a failure to report, never to work around. Every exact step goes through `H`: Toolchain detection, Kit assembly, validation, image verification, container start. `H --help` lists the subcommands.

Run `H check` first, every time:

- Exit 3 (`relink: true`): show its `message` and stop. The skill is not linked to a valid dev-setups checkout, so its Toolchains and schema would be stale.
- The file is missing (Node reports "Cannot find module"): the skill's symlink is broken. Tell the user to re-link it with `ln -sfn <path-to-dev-setups>/skills/dev-container ~/.claude/skills/dev-container`, then stop.
- `setup: true`: show the install commands from `message` and stop.

## Guardrails

These hold in every operation:

- **The user commits.** Leave every change uncommitted and end with a summary of the changed files. Never run `git commit`, `git push` or anything that creates commits.
- **Confirm before anything outside the project folder or hard to undo.** Each confirmation is one explicit question, asked once: creating a GitHub repository (always `--private`), writing the host VS Code settings, writing the Secret Provider binding in the host's `secrets.json`, starting or recreating the container (warn that sessions running in it will end).
- **The project's `docs/agents/` and `.scratch/` belong to `/setup-matt-pocock-skills`.** Leave them as they are. That skill is user-invoked; remind the user to run it, never run it yourself.
- **Secret values stay with the user.** Only names of host environment variables pass through you: never ask for, read or write a value.
- **Only `H` writes image digests, after verifying them.** The one you pass on, to a first `assemble`, comes from a `verify-image` result with `verified: true`. A failed verification is reported and ends the operation with nothing written.
- **You edit `.devcontainer/addons.json`; `H` generates every other file in `.devcontainer/` from it.** Follow each edit with [Apply](#apply).

## Apply

An edit to `addons.json` reaches the container only through the files generated from it. An operation that edits it first checks that `.devcontainer/addons.lock.json` exists: a project without one was set up before lockfiles and cannot be regenerated. Leave it unedited, say so, and offer the migration ([references/migrate.md](references/migrate.md)); its preview, `H migrate <dir>`, writes nothing.

1. Run `H assemble <dir>`. On `ok: false` no file was regenerated: show `problems`, then correct the edit or undo it, and run it again. A problem that names `update` means the lockfile predates today's rules: undo the edit and follow [references/update.md](references/update.md).
2. Show the user the resulting diff in plain words: what `git -C <dir> diff -- .devcontainer` shows for the files in `changed` (read the files themselves when they are untracked). Name the domains, Secrets, sidecars, images and Agent Add-ons that come or go, and every `warnings` line.
3. After all the user's changes, offer to start the container with them. The question and the command are in the operation's **Finish**.

`H up` regenerates by itself when the inputs changed since the last assemble, for example when the user edited `addons.json`. Read its result and pass on:

- `changed`: the files it regenerated before starting.
- `drifted`: generated files that are not what `addons.json` produces, usually edited by hand. The container started with them as they are, so its restrictions may be weaker than declared. Name each file and offer `H assemble <dir>`, which overwrites the edits, then a recreate.
- `needsRecreate: true`: an existing container still runs its old configuration. Offer `H up <dir> --recreate`.
- `removedServices`: containers of services the project no longer has, such as a removed Kit's sidecar, which `--recreate` removed. Name them.
- `problems`: regeneration failed and no container was started.
- A `warnings` line about a missing lockfile: the project started unchanged. Offer the migration it names ([references/migrate.md](references/migrate.md)).
- `missingHostEnv`: private add-ons need the add-ons PAT, so nothing was written or started. Show `error` and `hint`; the user sets that variable ([The two GitHub tokens](references/addons.md#the-two-github-tokens)).

## Operations

- **Onboard** a local folder, a GitHub URL or a new repo: read [references/onboard.md](references/onboard.md) and follow it.
- **Migrate** a project that has its own `.devcontainer/`, one from an older dev-setups without `addons.lock.json`, or an npm or yarn lockfile: read [references/migrate.md](references/migrate.md) and follow it.
- **Update** images and definitions ("update my dev container", a newer image, new Agent or Kit versions): read [references/update.md](references/update.md) and follow it.
- **Egress and secrets**: allow or disallow a domain, or add or remove a Secret by name (for an MCP server or container-wide): read [references/egress-and-secrets.md](references/egress-and-secrets.md) and follow the matching section.
- **Kits**: list them, or add or remove one in a project: read [references/kits.md](references/kits.md) and follow the matching section.
- **Presets**: adopt one in a project, remove one from a project, save a project's Kits and Agent Add-ons as a Preset, or edit a Preset: read [references/presets.md](references/presets.md) and follow the matching section.
- **Add or remove one Agent Add-on** (a skill, plugin, hook or MCP server, by name, repository, package or URL): read [references/addons.md](references/addons.md) and follow the matching section.
- **Status** ("what am I running", "is anything out of date") or **resync a Preset** in a project: read [references/status.md](references/status.md) and follow the matching section.

"Add this to my setup" changes the project. A Preset is the recipe for future projects, and changing it is a separate operation: do it when the user names the Preset. Ask which of the two they mean only when the request fits both.
