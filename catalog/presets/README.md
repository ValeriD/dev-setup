# Presets

A **Preset** is a named, reusable top-level recipe combining an optional `toolchain`, optional `kits`, and a set of **Agent Add-ons**. Each `<name>.json` here is one Preset: an Add-on Manifest (`skills/dev-container/scripts/addons/addons.schema.json`) with a required one-line `description`. The file name is the Preset's name (lower case, digits, `.`, `_`, `-`).

```json
{
  "$schema": "https://raw.githubusercontent.com/ValeriD/dev-setup/main/skills/dev-container/scripts/addons/addons.schema.json",
  "description": "What this recipe is for, in one line.",
  "toolchain": "node",
  "kits": ["playwright"],
  "addons": [
    { "kind": "skill", "agents": ["claude", "codex"], "source": { "github": "owner/repo", "path": "skills/x", "sha": "<40-char commit SHA>" }, "egress": ["example.com"], "requiresKit": "playwright" }
  ]
}
```

- **`toolchain`**: set it only when the recipe works with no other. Presets that name different Toolchains cannot be adopted together.
- **`kits`**: names from [`catalog/kits/`](../kits/), or `{ "name": …, "params": { … } }` to fix a Kit's param. Leave the Agent Kits out to keep both default ones (`claude` and `codex`); naming one drops the other.
- **`requiresKit`** on a skill, plugin or hook: the Kit whose executable it runs. Assembling stops while the project lacks that Kit, so list it in `kits` too.

Projects copy a Preset's Kits and entries into their own `.devcontainer/addons.json`, each tagged `"preset": "<name>"` (ADR 0005); nothing reads this directory at container start. Editing a Preset changes no project until that project is resynced. Kits and entries in a Preset file carry no `preset` tag. A Preset has no top-level `egress`: each domain goes on the entry that needs it, so a resync or removal carries every egress change. Mark a git-backed entry from a private repository `"private": true`: the image build then fetches it with the add-ons token (`DEV_SETUP_ADDONS_GITHUB_PAT`). Nor does a Preset have a top-level `secrets`: a Secret an MCP server needs goes on that entry, and Secrets for the whole container are each project's own. Create and edit Presets through the `dev-container` skill; `node skills/dev-container/scripts/dev-container.mjs presets` checks them, including that every Kit and Toolchain they name exists.
