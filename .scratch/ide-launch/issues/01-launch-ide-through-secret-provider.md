Status: needs-triage
Type: task
Blocked by: none

# 01: Launch a chosen IDE for a project through the Secret Provider

## Problem

VS Code's "Reopen in Container" creates or attaches using VS Code's own environment. A container it creates, rather than `H up`, gets empty Secrets and git identity (`${NAME:-}`). Users also want to choose which IDE opens the project (VS Code, Cursor, …). Split out of `.scratch/infisical-integration/` (see its `design.md`), which ships only `H up`-created containers.

## Findings carried over (from the infisical-integration grilling, 2026-12-21)

- **No arbitrary command passthrough.** The agent drives `H` and reads its output, so `H launch DIR -- <cmd>` would let `-- env` print every secret into agent context (INV-3). Launch only binaries from a fixed list of editors.
- **Throw output away.** Spawn the editor detached with stdio ignored, and return only `{ ok, pid }`.
- **The editor gets only non-Secret variables.** Under the provider, the host editor process (local extensions, host terminals) would inherit every project Secret. Wrap launch with a narrower binding, such as a separate Infisical folder (`--path /editor`) holding only Environment Variables like `GIT_AUTHOR_*`.
- It reuses the infisical-integration `wrap` seam and `secrets.json` binding; an `editorPath` field was deferred to this feature.

## Questions to resolve

- Which IDEs go on the list, and how the choice is made (a flag, a per-project or host default in config).
- Whether launch also ensures the container exists via `H up` first.
- Whether the skill offers launch after onboarding.
