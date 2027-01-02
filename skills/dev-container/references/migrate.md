# Migrate an existing project

Run `H resolve-target <what the user gave you>`. A URL that is not cloned yet is cloned as in onboard step 1. Keep the JSON: later steps use `path` and `lockfiles`. Then branch on what `<path>/.devcontainer/` holds:

- `addons.lock.json`: nothing to migrate. Offer [update.md](update.md) for newer versions.
- `addons.resolved.json` without a lockfile: an earlier dev-setups generated it. Follow **Upgrade an older dev-setups project**.
- Anything else: the project has its own dev container, or none and an npm or yarn lockfile. Follow **Replace a foreign dev container**. If the folder is not a git repository, follow [onboard.md](onboard.md) instead.

Work through the section's steps in order; each ends on the condition in **bold**.

# Upgrade an older dev-setups project

`H migrate` reads the project's choices back from its generated files, records them in `addons.json`, and creates the lockfile. The images stay the ones the project runs, except the MCP Gateway, which is resolved again because an older one cannot read the dependency locks; the definitions come from the current checkout.

## 1. Check the way back

The migration overwrites the generated files. Run `git -C <path> status --porcelain --ignored -- .devcontainer`.

- No output: the old files are committed, and git is the way back.
- Any output, or no git repository: say that the files it names (all of them, without a repository) exist nowhere else, so the migration cannot be undone. Ask the user to commit them first, or to say that they accept this.

**Done when the old files are committed or the user accepted.**

## 2. Preview

Run `H migrate <path>`, with a command timeout of 10 minutes: images the old files did not pin are verified first. It writes nothing. On `ok: false`, show `problems` and stop.

Show, in this order:

- **What is not carried over**: every `notCarriedOver` item, by `file`, `at`, `name`, `line` and `why`. `added` and `changed` are edits that go. `removed` is something the old file lacks, taken out by hand or newer than the project, and it comes back. For what the user still needs, name the supported way: a domain or a Secret ([egress-and-secrets.md](egress-and-secrets.md)), a service or a CLI as a Kit ([kits.md](kits.md)), VS Code settings in the project's `.vscode/`. With no supported way, say that it is lost. Point to the file and line, and leave the values there unread.
- **What was read back**: `addonsJson` without its `addons`, which stay as they are, and `githubRepo`.
- **`undeclaredSecrets`**: variables the container received that nothing declared. They stay, as Secrets for the whole container, in the top-level `secrets`. Ask whether each is still needed; one that is not is removed after step 3 (**Remove a secret** in [egress-and-secrets.md](egress-and-secrets.md)).
- **`images`**: those with `kept: false` were resolved and verified now: the MCP Gateway, and any that had no usable digest.
- **`changes`**: what today's definitions change, as in step 2 of [update.md](update.md).
- Every `warnings` line, and `deletes`. `addonsPatEnvVar` names a new token the user has to create before the next start: the old files used one token for two purposes ([The two GitHub tokens](addons.md#the-two-github-tokens)).

Then ask once: "Migrate the project like this?"

**Done when the user has answered.** On no, nothing was written; say so and stop.

## 3. Apply

Run `H migrate <path> --apply <id>`. On `ok: false` with a new `id`, something moved in between and nothing was written: go back to step 2 with the new preview.

**Done when it returned `applied: true` and `H validate <path>` returns `ok: true`.**

## 4. Presets

Presets now bring their Kits. From the preview's `presets`:

- `adopted: true`: its entries are tagged already. Run `H status <path> --skip-image-check`; if the Preset is `drifted`, offer **Resync a Preset** in [status.md](status.md).
- `adopted: false`: the entries in `untagged` are copies of the Preset's. Offer to adopt it: on yes, delete exactly those entries from `addons.json`, then follow **Adopt** in [presets.md](presets.md).

Then offer the other Presets of `H presets` in one question, and adopt the chosen ones the same way.

**Done when each offer has an answer and `H validate <path>` returns `ok: true`.**

## 5. Start and summarise

Ask the start question from onboard step 5. On yes, run `H up <path> --recreate`: a plain `up` would reuse the old container. An `ok: false` with `missingHostEnv` is the add-ons PAT: show `error` and `hint`.

Print the changed files (uncommitted, for the user to review and commit), what was not carried over, the host variables still to set, the Presets adopted or resynced, and whether the container was recreated.

**Done when the summary is printed.**

# Replace a foreign dev container

Moves the project onto a Toolchain on a `chore/dev-container` branch, and converts an npm or yarn lockfile. Several steps reuse [onboard.md](onboard.md); follow the named step there. Keep a running list of what changed for the summary.

## 1. Check for uncommitted work

Run `git -C <path> status --porcelain --ignored -- .devcontainer`. Any output means files that exist only there, and step 5 deletes them: show it and ask once whether to go ahead. On no, stop.

**Done when the old `.devcontainer/` is clean or absent, or the user accepted losing those files.**

## 2. Create the branch

Run `git -C <path> switch -c chore/dev-container`. This branch is the one git write the skill makes. If the branch already exists, ask whether to continue on it (`git -C <path> switch chore/dev-container`); on no, stop.

**Done when `git -C <path> branch --show-current` prints `chore/dev-container`.**

## 3. Pick the Toolchain

Onboard step 2.

## 4. Choose Presets and Kits

Onboard step 2a. Read the old dev container for what it provided (tools, services, browsers) and point out the Kits and Presets that replace it. `addons.json` is written next to the old files, which stay until step 5.

## 5. Replace the dev container

1. Onboard step 3, with `--replace` added to its `assemble` command. That deletes everything else in the old `.devcontainer/`, keeps the `addons.json` from step 4, and writes the assembled files. `replaced` lists the deleted files; the committed ones stay in git history on the original branch.
2. If the project root also has a `.devcontainer.json`, tell the user it is now unused and ask before deleting it.

**Done when `H validate <path>` returns `ok: true`.** If it reports problems, show them and stop.

## 6. Host settings

Onboard steps 3a and 4.

## 7. Start the container

Ask the start question from onboard step 5. On yes, run `H up <path> --recreate`: a container built from the old configuration may still exist, and a plain `up` would reuse it. On no, skip to step 9 and say in the summary that the lockfile conversion and the frozen install wait for the container (continue from step 8 once it runs).

**Done when the container started or the user declined.**

## 8. Lockfile and frozen install

Follow onboard step 5's branches on `lockfiles`, with one change: for an npm or yarn lockfile, ask once: "Convert `<lockfile>` to `pnpm-lock.yaml` with `pnpm import` inside the container? It also sets `packageManager` in `package.json` and removes `<lockfile>`."

- On yes, run `H import-lockfile <path>`. Report `imported` and `packageManager`.
- On no, leave the lockfile as it is and tell the user that installs inside the container fail until the project is converted (this step can be run later). Skip the frozen install.

When `pnpm-lock.yaml` now exists, run `H frozen-install <path>`. List `blockedBuilds` by package and version, with the `note` on how to allow or skip each. The user decides; edit `pnpm-workspace.yaml` only for the packages they name.

**Done when the frozen install ran and its blocked builds are listed, or the user declined the conversion and heard why installs will fail.**

## 9. Summary

Onboard step 6, plus:

- the branch `chore/dev-container`, with every change uncommitted on it;
- the old dev container files from `replaced`;
- the lockfile conversion (or that it was declined), `packageManager`, and the blocked builds still to decide;
- `.pnpm-store/`, if it appeared in the project: pnpm's package cache from the container, to leave uncommitted or add to `.gitignore`.

**Done when the summary is printed.**
