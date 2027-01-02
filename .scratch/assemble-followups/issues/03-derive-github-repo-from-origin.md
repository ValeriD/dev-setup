Status: resolved
Type: task
Blocked by: none

# 03: Take `--github-repo` from the project's origin

Found while migrating a Consuming Project with the `dev-container` skill (2026-12-22).

## Problem

Without `--github-repo`, `assembleProject` (`skills/dev-container/scripts/assembler.mjs`) falls back to the literal `owner/repo`. The Egress Proxy's GitHub route then allows only `^/owner/repo(\.git)?/…`, so git cannot reach the project's own repository through it. `assemble` returns `ok: true` with no warning, and neither `onboard.md` nor `migrate.md` mentions the flag.

`assemble` never invokes `git` on the host by design, so the helper will read `.git/config` directly in Node (including worktree/submodule `.git` pointer files).

## Decisions

- Read `.git/config` directly in the helper (`assembler.mjs`), never invoking `git`.
- Explicit `--github-repo` overrides the derived origin; when no GitHub origin exists, omit the GitHub route and report that GitHub access is not configured and how to add it.

## Acceptance Criteria

- [ ] For a project with a GitHub `origin` (HTTPS or SSH), the route is scoped to that repository without the user passing a flag.
- [ ] An explicit `--github-repo` still wins.
- [ ] With no GitHub `origin`, no placeholder route is written, and the output says GitHub access is not configured and how to add it.
- [ ] Tier 1 tests cover the three cases.

## Comments

2026-12-22 Closed as superseded, not implemented. The problem and evidence still hold, but the Decisions above are replaced by a simpler design; new tickets for the one-Preset, one-command work (A) will cover it.
