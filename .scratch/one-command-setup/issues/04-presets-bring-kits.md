# 04: Presets bring their Kits, and Kits can be added alone

**Status:** resolved
**Model:** Opus

## What to build

Choosing a Preset gives a project everything it needs, and any Kit can be added or removed by itself at any time.

- Adopting a Preset copies its Toolchain, Kits and add-ons into `addons.json`, with Kits and add-ons tagged by Preset name.
- The skill lists available Kits and can add or remove one, during onboarding or later. Kits the user added carry no tag.
- "Add this to my setup" changes the project. Changing a Preset for future projects is a separate choice; the skill asks when it is unclear.
- A Kit the catalog lacks is first authored with `/build-kit`, which only the user can start.

## Acceptance criteria

- [x] `frontend-development` declares the `playwright` Kit, and adopting it then assembling produces a stack with that Kit without any flag.
- [x] Two Presets that bring the same Kit produce one Kit; removing one Preset keeps it.
- [x] Removing a Preset removes a Kit only when no other Preset and no untagged entry needs it. `H plan-remove-preset` shows which Kits go and which stay, and why.
- [x] Two Presets needing different Toolchains, or a Preset that conflicts with the project's Toolchain, stop with a clear message and change nothing.
- [x] `H` can list Kits with their descriptions, types and required params, and has a read-only plan for removing a Kit that names the sidecar, egress and Secrets that go with it.
- [x] Onboarding shows the Kits each chosen Preset brings and offers the others. Presets are chosen before the first `assemble`.
- [x] Status and Resync cover Kits as well as add-ons, so a Kit added to a Preset is offered to projects that use it.
- [x] `H presets` reports an unknown Kit or Toolchain name in a Preset file.
- [x] A Preset skill that needs an executable no selected Kit provides is reported before the container starts, using a declared requirement rather than guessing from the skill's text.

## Technical context

**Design:** `.scratch/one-command-setup/design.md`, section 4.

- **Modules:** `manifests.mjs` (`listPresets`), `plans.mjs`, `status.mjs` (drift and resync), `commands.mjs`, `catalog/presets/`, `SKILL.md`, `references/{onboard,presets,status}.md`.
- **Implementation anchors:** `listKits` in `kit-loader.mjs`; `planRemovePreset`; `extensionIdentity` and the resync logic in `status.mjs`; `catalog/presets/README.md`.
- **Reuse:** Kit discovery, the existing plan pattern, and the `preset` tag convention for add-ons.
- **Dependency direction:** Presets name Kits; Kits never name Presets. ADR-0005: Presets are copied, never resolved at assemble time.
- **Must not introduce:** Preset inheritance, Kit dependencies between Kits, or changes to the Playwright Kit itself (06).
- **Validation seam:** `H presets`, the plan commands, `H status` and the assembled files.
- **Coverage:** Tier 1: `helper.test.mjs`, `status.test.mjs`, `kits-contract.test.mjs`. Replaces assemble-followups 04. Add the ADR-0008 note that Presets carry Kits. Read the `writing-for-agents` skill before editing references.

## Blocked by

- 02: `H up` regenerates, `H validate` detects drift

## Comments

Built in 50faefd, 9cd531e and e08bdcf, plus a review follow-up: `status` counts Kit domains, and the playwright-cli entry no longer opens browser-download domains. The questions the skill asks during onboarding are text only and have not been tried in a live session. `assemble --replace` deletes `addons.json`, so a migration adopts Presets after it (for 05).
