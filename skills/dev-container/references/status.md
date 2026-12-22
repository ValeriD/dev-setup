# Status and Preset resync

`H status <dir>` is read-only and returns one JSON document about what the Consuming Project runs and what is out of date. It checks the registry through `verify-image` (a minute or so). Pass `--skip-image-check` only when the user wants a quick view without the image check, and then say the image was not checked.

## Show the status

1. Run `H status <dir>`. On `ok: false`, show `error` and `problems` and stop: the Add-on Manifest has to be fixed first.
2. If `noLockfile` is there, show it first and offer the migration ([migrate.md](migrate.md)).
   Render the six parts in this order, in `CONTEXT.md` terms, then list `problems` if there are any (the same as `H validate`). A problem that names a generated file as stale or edited by hand means the container may not run what `addons.json` declares: offer `H assemble <dir>` for it ([Apply](../SKILL.md#apply)), saying that it overwrites hand edits.
   - **Image**: `image.toolchain` and `image.current`. Then say what `image.latest` found:
     - `newerVerified: true`: a newer verified image exists (`latest.image`, `latest.revision`, the `latest.versions` changes). Offer the update operation ([update.md](update.md)).
     - `upToDate: true`: the newest verified image is in use.
     - `latest.ok: false`: say the check failed and show `failed` and `error`. A failure means no newer image could be verified, not that none exists.
     - `latest.newer: false`: the published image is older than the one in use; say so.
     - `latest.ok: true` and `newerVerified: null`: a different verified image exists, but whether it is newer cannot be told; show `latest.note`.
   - **Presets**: each `presets[]` item with `name`, `entries` and `state`. `in-sync` needs no more. For `drifted`, show `diff`: `changed` (entry, `from` Pinned Ref → `to` Pinned Ref, or the fields that differ, such as its `egress`), `added` and `removed`; `diff.kits` names the Kits the Preset gained (`added`) or lost (`removed`). A Kit's `params` are the project's own and are not compared. For `missing` or `invalid`, show the `note` (and `problems`); there is nothing to resync from.
   - **Agent Add-ons**: one line per `addons[]` item: `entry`, its `preset` tag if any, the Pinned Ref (`pinnedRef.value`, a SHA shortened to 12 characters, or the exact version) and its age (`ageDays` days, from `date`). Show `error` when the age could not be read, and the `note` for an entry without a Pinned Ref.
   - **Egress domains**: first where the layers came from. `layers.known: true`: the Base and Toolchain layers were read from the pinned image (`layers.image`), without running it. `layers.known: false`: say the Base and Toolchain layers are unknown and show `layers.reason` (usually the image is not local yet; it is never pulled for this), so only the project's own domains are listed. Then each `egress.domains` item: the `domain`, every `declaredBy` (its `layer`: Base, Toolchain or Consuming Project, and `neededBy`: the entry that needs it, or `top-level egress`, what that layer itself needs), and, when `coveredBy` is not empty, that a parent domain already allows it (name that domain and its layer).
   - **Host environment**: `env.missing` as the variables to export on the host before the next container start, with what needs each (`env.secrets[].neededBy` and its `layer`, or `layer: "kit"` for a Kit Secret, a name only the `egress-proxy` service receives (read from its compose `environment`, `neededBy: "egress-proxy"`; the PAT is not one, it is `env.pat`), or git identity for `GIT_AUTHOR_NAME` and `GIT_AUTHOR_EMAIL`, read from the `dev` service's compose `environment`). Base and Toolchain secrets are listed only when `layers.known`; one with a `note` is not passed to the container: show the note. A `via` names the compose service that provides the Secret; with `egress-proxy`, the container holds only a placeholder. Only names: never ask for, read or print a value. `env.provider` is the Secret Provider that supplies variables (`name`, `ok`, `hint`): a name counts as set when the host or the provider has it. When `env.provider.ok` is `false` the provider could not be asked: every `set` is `null` (unknown, not missing), so show `hint` instead of a list of variables to export. With a provider, a missing name is added in the secret manager, not exported; [secret-providers.md](secret-providers.md) has the hints and what to tell the user. Show each `env.warnings` line (a name set on the host and overridden by the provider; names only, and the host value is ignored). When `missing` is empty, say every named variable is set. Then, if `env.pat.note` is present, add it as a note after the list, not as a variable to export: `git push` from the container needs it, nothing else does. Show the name only, as with the others. `env.addonsPat` is null without private add-ons; otherwise say by name (`hostEnv`) whether the add-ons PAT is set, and show its `note`. Unset, it is also in `env.missing`, and `H up` stops until it is set ([The two GitHub tokens](addons.md#the-two-github-tokens)).
   - **Container**: `container.found: false`: no container yet. Otherwise its `state` and `pendingRecreate`: `true` with every `reasons` line, `false` (it runs the current config), or `null` with the `unknown` lines (why it could not tell). A changed compose `environment` (git identity, the PAT) counts only when the container recorded the expressions it was created from; a container created before that reports `unknown` for it. Existing projects pick up git identity from compose after the next `assemble` and `H up <dir> --recreate`.
3. If a Preset is `drifted`, offer to resync it (below). If `pendingRecreate` is `true`, offer the recreate (step 4 of [update.md](update.md), the same question and warning).

**Done when the status is shown and each offer was answered.**

## Resync a Preset

One Preset in one project at a time: never touch other projects, even if the user names several.

1. From `H status <dir>`, take the Preset's `diff` and `resync`. Show the diff as in step 2 above and ask once: "Resync Preset `<name>` in this project?"
2. On no, nothing is written; stop.
3. On yes, edit `.devcontainer/addons.json`:
   - remove the entries at the Preset's `indexes`, and put `resync.entries` (exactly as returned, already tagged) where the first of them was (at the end when there was none). A Preset's domains are on its entries, so this adds and drops them too;
   - when `resync.kits` is there, replace the whole `kits` array with it (drop the array if it is empty). It keeps the user's own Kits, and any Kit something else still needs.

   Leave every other entry and the top-level `egress` as they are.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). If a new or changed entry names secrets (`env`, `bearerTokenEnv`), or a Kit came with `secrets` (`H kits`), tell the user what to export, as step 7 of **Add** in [addons.md](addons.md) says.
5. Run `H validate <dir>` and then `H status <dir> --skip-image-check`: the Preset must be `in-sync`.
6. Ask once whether to recreate the container (step 4 of [update.md](update.md)); on no, say the change applies at the next recreate and `status` shows it as pending.

**Done when `validate` returns `ok: true`, `status` shows the Preset `in-sync`, and only this project's `.devcontainer/` changed (or the user declined).**
