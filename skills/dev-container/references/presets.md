# Presets

A Preset is `catalog/presets/<name>.json` in the dev-setups checkout (`repo` from `H check`): a recipe with a one-line `description`, its `addons`, the `kits` it brings, and a `toolchain` when it only works with that one. An entry whose skill runs a Kit's executable names it in `requiresKit`; `H` then refuses to assemble a project without that Kit. A Preset carries egress only on its entries (each entry's own `egress`), never a top-level `egress`, and secrets only on its MCP entries, never a top-level `secrets`, so its entries carry everything it brings in. A project adopts a Preset by **copying** its Kits and entries into its own `.devcontainer/addons.json`, each tagged `"preset": "<name>"`. The tag is the only link back: nothing resolves Presets at container start, and editing a Preset changes no project (ADR 0005).

`H presets` lists every Preset with `description`, `toolchain`, `kits`, `addons` and `problems`. Offer only Presets whose `problems` is empty; name the others with their problems so the user can fix them. `H presets --name <name>` checks one.

Branch on what the user asked for, then follow that section. Each ends on the condition in **bold**.

## Adopt (during onboarding, or later in a project)

1. If the user has not chosen yet, run `H presets`, show each valid Preset with its `description` and `kits`, and ask which to adopt.
2. Run `H adopt-presets <dir> <name>,<name>` with all of them in one call, so that they are checked together. Add `--toolchain <name>` when the project has no `addons.json` yet and its Toolchain is known. It copies the Presets into `addons.json`, all or none.
   - `ok: false`: nothing was written. Show `problems`: Presets that need different Toolchains or ship the same skill do not combine, so ask which to leave out. If it asks for a Toolchain, ask the user which one.
   - `ok: true`: show every `warnings` line. `addonsPatEnvVar` names the host variable for the add-ons PAT: say now that the user has to create that token before the first start ([The two GitHub tokens](addons.md#the-two-github-tokens)).
3. During onboarding or while replacing a foreign dev container, go back to onboard step 2a: it assembles once, after all choices. In an existing project, run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)).

**Done when `addons.json` holds the Presets and, in an existing project, `H validate <dir>` returns `ok: true` with each of them in `presets`.** Outside onboarding, go on with **Finish** of [addons.md](addons.md).

## Remove a Preset from a project

1. Run `H plan-remove-preset <dir> <name>`. It is read-only and says:
   - `remove`: every entry tagged with the Preset (by index in `addons`);
   - `kits`: each Kit the Preset brought. `goes: true`: nothing else needs it, so its `sidecars` and `addons` go too. `goes: false`: it stays, because of what `keptBy` names (another Preset, the project's own `kits` entry, or an add-on that runs its executable);
   - `kitsAfter`: the exact `kits` array to write, present when the Preset brought Kits. `kitsNote`: an Agent Kit that comes in;
   - `dropsWithEntries`: the domains of those entries and Kits, which go with them, each with `stillAllowedBy` (a staying entry's egress, the top-level `egress`, or `Base: …` / `Toolchain: …` / `Kit <name>: …`); empty means the domain stops being reachable;
   - `secretsWithEntries`: the Secrets those entries and Kits declare, each with `stillDeclaredBy`, `removeHostEnv` and `unsetOnHost`, as in **Remove** of [addons.md](addons.md);
   - `note`, when `layers.known` is false: the Base and Toolchain layers couldn't be checked; say so, as in **Remove** of [addons.md](addons.md).
2. Show that plan in words, naming the Kits that go and those that stay with the reason, the domains that stop being allowed and the Secrets the container stops receiving, and ask once to apply it.
3. On yes, delete the `remove` entries from `.devcontainer/addons.json`, replace `kits` with `kitsAfter` exactly as returned (drop the array if it is empty), and delete the `hostEnv` name of each secret with `removeHostEnv: true`. Everything else stays untouched, the top-level `egress` and `secrets` included: they are what the project itself needs. The `toolchain` stays too.
4. Run `H assemble <dir>` and show the diff ([Apply](../SKILL.md#apply)). Then tell the user they can unset each `unsetOnHost` on the host if nothing else of theirs uses it.

**Done when `H validate <dir>` returns `ok: true` and `presets` no longer lists `<name>`, or the user declined.** Then go on with **Finish** of [addons.md](addons.md).

## Save a project's setup as a Preset

1. Ask for the Preset name (lower case, digits, `.`, `_`, `-`) and a one-line description. If `catalog/presets/<name>.json` exists, this is an edit: ask whether to replace it.
2. Write `catalog/presets/<name>.json` in the checkout: `$schema` copied from the project manifest, the `description`, the project's `kits` as plain names (each once), and its `addons` with every `preset` field removed. Add `toolchain` when one of those Kits has it in `requiresToolchain` (`H kits`), or the user says the recipe needs it. Leave out the project's top-level `egress`: a Preset has none. If the project has some, name those domains and ask, for each, which entry needs it; add it to that entry's `egress` in the Preset file, or leave it out. Leave out the top-level `secrets` too: Secrets for the whole container are the project's own. Name them, and say a secret an MCP server needs belongs on that entry (`env` or `bearerTokenEnv`).
3. The project stays as it is: its entries keep their current tags (or none).

**Done when `H presets --name <name>` returns `ok: true`.**

## Edit a Preset

Change only `catalog/presets/<name>.json`: its description, an entry's `egress` domains, its `toolchain` or `kits` (names from `H kits`), removing entries, or adding an entry. Adding an entry goes through the review in [addons.md](addons.md) (Add, steps 1 to 5, run without `--project`), then appends the entry, untagged and with the agreed domains on its own `egress`, to the Preset file instead of a project. Never add a top-level `egress`. When a skill calls an executable that a Kit provides, set `"requiresKit": "<kit>"` on its entry and list that Kit in `kits`. Projects that adopted the Preset keep their copies until they are resynced one at a time ([status.md](status.md), **Resync a Preset**); say so.

**Done when `H presets --name <name>` returns `ok: true` and that file is the only one you changed.**

Saving and editing leave `catalog/presets/<name>.json` uncommitted in the dev-setups checkout; name it in the summary for the user to commit.
