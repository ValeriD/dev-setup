# Onboard a project

Wire one project to a Toolchain. Work through the steps in order; each ends on the condition in **bold**. Keep a running list of what changed for the summary.

## 1. Resolve the target

Run `H resolve-target <what the user gave you>`. Add `--projects-root <dir>` only when the user names a different projects root (default `$DEV_SETUP_PROJECTS_ROOT` or current working directory). Branch on `kind`:

- `url`: if `exists` is false, run `git clone <url> <path>`. If the folder already exists, ask whether to use it as it is.
- `local`: use `path` as it is. If `isGitRepo` is false, run `git init` there.
- `new`: create `path`, run `git init` in it. Then ask once: "Create a private GitHub repository `<name>` for it?" Only on yes, run `gh repo create <name> --private --source <path> --remote origin`. On no, it stays local.

If `hasDevcontainer` is true, switch to [migrate.md](migrate.md): it handles a project's own dev container and one from an older dev-setups.

After a clone or `git init`, run `H resolve-target <path>` again: the facts from the first run describe a folder that did not exist yet.

**Done when the project folder exists, is a git repository, and the repository question (new repos only) has an answer.** Keep the latest `resolve-target` JSON: later steps use `hasDocsAgents`, `hasPackageJson` and `lockfiles`.

## 2. Pick the Toolchain

Run `H toolchains --dir <path>`.

- `ambiguous` false: propose `proposal`, naming the files in `matches[].signals` that point to it. Continue unless the user picks another.
- `ambiguous` true: no or several Toolchains match. When Presets are still to be chosen (onboarding, or replacing a foreign dev container), leave it open: a Preset chosen in step 2a may name it. Otherwise, or when it is still open after that choice, show every Toolchain with its `description` and ask which one.

**Done when one Toolchain name is chosen, or left open for step 2a.**

## 2a. Choose Presets and Kits

1. Run `H presets` and `H kits`, and ask one question: which Presets, and which Kits besides (any number, or none). Show each Preset without `problems` with its `description` and the `kits` it brings, and each Kit that is not `default` with its `description`, `secrets` and `requiredParams`. Leave out what does not support the Toolchain from step 2. If the user needs something no Kit provides, **Add** in [kits.md](kits.md) says what to do.
2. If they chose Presets, follow **Adopt** in [presets.md](presets.md), passing the Toolchain from step 2. It writes `.devcontainer/addons.json` before anything is assembled. The `toolchain` it returns is the one to use from here on.
3. Kits chosen on their own: after adopting a Preset, append `{ "name": "<kit>" }` for each to `kits` in `addons.json` ([kits.md](kits.md) says what listing an Agent Kit does). Without a Preset that file does not exist yet, so pass them to step 3 as `--kits <kit>,<kit>`.

**Done when the Toolchain is known and every chosen Preset and Kit is in `addons.json` or noted for `--kits`.**

## 3. Assemble `.devcontainer/`

1. `H verify-image <toolchain>` resolves the Toolchain's published image to a digest and verifies its signature and provenance. On `ok: false`, report `failed`, `error` and `detail`, and stop: nothing is assembled without a verified image. On success, `image` is the reference to use.
2. `H assemble <toolchain> <path> --image <image>`, with a command timeout of 10 minutes: it verifies every other image, about 20 seconds each. It keeps the Kits and Agent Add-ons already in `addons.json`. Add only what applies:
   - `--kits <list>`: Kits chosen without any Preset. It names the project's whole set, so leave it out once a Preset was adopted.
   - `--param <kit>.<param>=<value>`: a param `assemble` reports as missing or conflicting; ask the user for the value.
   - `--pat-env-var <NAME>` / `--addons-pat-env-var <NAME>`: the user names a different host variable for that token.
3. On `ok: false` nothing was generated: show `problems`, settle them with the user, and run it again.
4. Show the user what was set up, as step 2 of [Apply](../SKILL.md#apply) says: Agents, Kits, `sidecars`, `egress`, `secrets`, and every `warnings` line.

This records the choices in `.devcontainer/addons.json`, pins what they resolve to in `addons.lock.json`, and generates the other files in `.devcontainer/` from the two.

**Done when `H validate <path>` returns `ok: true`.** If it reports problems, show them and stop.

## 3a. Bind the Secret Provider

Read `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json` if it exists. Take this step when its `default.provider` is set and is not `env`, or when the user names a Secret Provider; otherwise skip to step 4. [secret-providers.md](secret-providers.md) has the rules and every result this step reads.

1. Ask for the provider's project ID (it is not a secret), and the environment, path or self-hosted domain only if the user wants other than the defaults.
2. Ask the one binding question from [secret-providers.md](secret-providers.md#bind-a-project), naming `secrets.json` and this project's entry. On no, leave `secrets.json` untouched, continue with step 4 (Host VS Code settings), and list the provider as not set up in the summary.
3. Run `H bind-secrets <path> --provider <provider> --project-id <id>` plus those options. On `ok: false`, show `error`, or `provider.hint` when `written` is true, and stop this step: continue with step 4 (Host VS Code settings), and list the provider as not set up in the summary (the container cannot start until it is).
4. Run `H status <path> --skip-image-check` and read `env.missing`: the Kit Secrets plus `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL` that neither the host nor the provider sets. Report each missing **name** as a warning: add it in the secret manager, then start the container. Missing names never block onboarding.

**Done when the binding is written and the provider is usable (with any missing names reported), the provider check failed and its hint was shown, the user declined the binding, or no provider applies.**

## 4. Host VS Code settings

Run `H vscode-settings`. If `satisfied` is false, show the `missing` keys and ask once: "Set these in your VS Code user settings (`<path>`)?" ADR 0003 relies on them: VS Code must not copy the host git config or forward the host Docker credential helper into the container.

On yes, edit the file at `path` yourself: add or change only the keys in `missing`, keep every other line and comment as it is, and create the file with just those keys if `exists` is false. Re-run `H vscode-settings`. On no, note in the summary that the settings are still missing.

**Done when `satisfied` is true or the user declined.**

## 5. Start the container and the first lockfile

Ask once: "Start the dev container now? Starting (or later recreating) it ends any agent sessions running inside." On no, skip to step 6 and say in the summary how to start it later (VS Code "Reopen in Container", or `H up <path>` with a Secret Provider bound in step 3a); the first lockfile then still needs creating, so mention that too.

On yes, run `H up <path>`. With a Secret Provider, an `ok: false` with a `hint` is the provider failing closed: show the hint and stop this step ([secret-providers.md](secret-providers.md)). An `ok: false` with `missingHostEnv` is the add-ons PAT: show `error` and `hint`, and start again once the user has set it. Then branch on the `lockfiles` from step 1:

- None: run `H first-lockfile <path>`. The image enforces frozen installs, so this one install runs with `--no-frozen-lockfile` inside the container; it also creates `package.json` when there was none. Tell the user it created `pnpm-lock.yaml` and why.
- Only `pnpm-lock.yaml`: nothing to do.
- `package-lock.json`, `npm-shrinkwrap.json` or `yarn.lock`: tell the user installs will fail inside the container until the project is converted to pnpm (the migrate operation). Leave the lockfile alone.

**Done when the container started (and the lockfile step ran), or the user declined.**

## 6. Summary

Print:

- the project path, the Toolchain, and the verified image digest with its `revision`;
- every file created or changed (including `package.json` and `pnpm-lock.yaml` from step 5), all uncommitted, for the user to review and commit;
- the Presets adopted, and the Kits;
- the GitHub repository created, if any;
- the Secret Provider binding (`key` and the provider), with the names still to add in the secret manager; the binding is in the host's `secrets.json`, outside the project;
- anything declined or still missing (VS Code settings, provider check, container not started, lockfile conversion).

If `hasDocsAgents` from step 1 is false, end with: "Next, run `/setup-matt-pocock-skills` in this project to set up its issue tracker and agent docs."

**Done when the summary is printed.**
