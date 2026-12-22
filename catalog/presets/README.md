# Presets

A **Preset** is a named, reusable top-level recipe combining an optional `toolchain`, optional `kits`, and a set of **Agent Add-ons**. Each `<name>.json` here is one Preset: an Add-on Manifest (`skills/dev-container/scripts/addons/addons.schema.json`) with a required one-line `description`. The file name is the Preset's name (lower case, digits, `.`, `_`, `-`).

```json
{
  "$schema": "https://raw.githubusercontent.com/ValeriD/dev-setup/main/skills/dev-container/scripts/addons/addons.schema.json",
  "description": "What this recipe is for, in one line.",
  "toolchain": "node",
  "kits": ["claude", "codex"],
  "addons": [
    { "kind": "skill", "agents": ["claude", "codex"], "source": { "github": "owner/repo", "path": "skills/x", "sha": "<40-char commit SHA>" }, "egress": ["example.com"] }
  ]
}
```

Projects copy a Preset's entries into their own `.devcontainer/addons.json`, each tagged `"preset": "<name>"` (ADR 0005); nothing reads this directory at container start. Editing a Preset changes no project until that project is resynced. Entries in a Preset file carry no `preset` tag. A Preset has no top-level `egress`: each domain goes on the entry that needs it, so a resync or removal carries every egress change. Mark a git-backed entry from a private repository `"private": true`: the image build then fetches it with the add-ons token (`DEV_SETUP_ADDONS_GITHUB_PAT`). Nor does a Preset have a top-level `secrets`: a Secret an MCP server needs goes on that entry, and container-wide secrets are each project's own. Create and edit Presets through the `dev-container` skill; `node skills/dev-container/scripts/dev-container.mjs presets` checks them.
