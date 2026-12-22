# Add or remove a Kit

A project's Kits are the `kits` array of `.devcontainer/addons.json`: `{ "name": "<kit>" }`, with `preset` when a Preset brought it and `params` when a value was chosen. A Kit the user asked for has no `preset`, so it stays when a Preset goes. A Kit may be listed once per Preset and once untagged; it is assembled once.

With no Agent Kit in `kits`, both default ones (`claude` and `codex`) are assembled. Listing one Agent Kit means only the listed ones: to add an Agent Kit and keep the defaults, list all of them.

## Add

1. Run `H kits`. It lists every Kit with its `type`, `description`, `requiresToolchain`, `requiredParams` and `secrets`. If the user did not name one, show those that are not `default`, support the project's Toolchain and have no `problems`, and ask which.
2. If no Kit does what the user wants, it has to be authored first: tell the user to run `/build-kit`, which only they can start, and stop. The published Kit Image has to exist before a project can use it.
3. Append `{ "name": "<kit>" }` to `kits` (create the array if needed). For a `requiredParams` item without `detectFrom`, ask for the value and set it in the entry's `params`; one with `detectFrom` is read from the project, and `assemble` says so if it cannot be.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). Tell the user which host variable each of the Kit's `secrets` needs, as **Add a secret** in [egress-and-secrets.md](egress-and-secrets.md) says; the Egress Proxy receives the value, the Dev Container only a placeholder.

**Done when `H validate <dir>` returns `ok: true` and `assemble` listed the Kit in `kits`.** Outside onboarding, go on with **Finish** of [addons.md](addons.md).

## Remove

1. Run `H plan-remove-kit <dir> <kit>`. It is read-only.
   - `ok: false` with `neededBy`: an Agent Add-on runs this Kit's executable. Name it, and offer to remove it first ([addons.md](addons.md)), or the whole Preset ([presets.md](presets.md)).
   - `ok: false` for a default Agent Kit: show `error`, which says which Agent Kit to list instead. If the user agrees, make that edit and go to step 4.
   - `ok: true`: `sidecars` and `addons` go with the Kit; `dropsWithKit` and `secretsWithKit` read like `dropsWithEntry` and `secretsWithEntry` in **Remove** of [addons.md](addons.md), and so does `note`. `kitsNote`: an Agent Kit that comes in. `presetNote`: a Preset brought it, so `H status` will report that Preset as drifted.
2. Show the plan in words and ask once to apply it.
3. On yes, replace `kits` with `kitsAfter` exactly as returned (drop the array if it is empty), and delete the `hostEnv` name of each secret with `removeHostEnv: true`.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). Then tell the user they can unset each `unsetOnHost` on the host if nothing else of theirs uses it.

**Done when `H validate <dir>` returns `ok: true` and `assemble` no longer listed the Kit, or the user declined.** Then go on with **Finish** of [addons.md](addons.md).
