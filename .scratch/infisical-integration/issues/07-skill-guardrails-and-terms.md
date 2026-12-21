Status: resolved
Type: task
Model: Opus
Blocked by: none

# 07: Skill guardrails and glossary terms for the Secret Provider

Follow-up to 01/04 from the branch code review.

## Problem

- `skills/dev-container/SKILL.md:25` requires one explicit confirmation before anything outside the project folder. Onboard step 3b (`references/onboard.md`) runs `H bind-secrets`, which writes `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`, without asking.
- `SKILL.md` line 8 (the term list) lacks **Secret Provider**, and line 25 doesn't list the host-config write among the confirmations.
- `docs/adr/0010-host-side-secret-provider.md` uses "secret store" and "credential", both on the `CONTEXT.md` avoid lists.

## Scope

- `references/onboard.md` step 3b: one explicit question before `bind-secrets`, naming the file and the entry it writes. If the user declines, skip the step and list the provider as not set up in the summary. Apply the same question wherever else the skill references run `bind-secrets` (`references/secret-providers.md`, `egress-and-secrets.md`).
- `SKILL.md`: add Secret Provider to the term list. Add "writing the Secret Provider binding in the host's `secrets.json`" to the confirmation guardrail.
- ADR-0010: replace the avoided terms with glossary terms (secret manager, Secret, Secret Provider).
- Use the `writing-for-agents` skill for the skill text, and keep the existing voice.

## Acceptance Criteria

- [x] Every path that runs `bind-secrets` asks once first, and declining leaves `secrets.json` untouched.
- [x] `SKILL.md` term list and guardrail updated.
- [x] `rg -n -i "secret store|credential" docs/adr/0010-host-side-secret-provider.md skills/dev-container/references/secret-providers.md docs/secret-providers.md` finds nothing, except a match that quotes the avoid list.

## Testing

Documentation only; no tests to run.

## Comments

Resolved in the commit that closes this ticket (docs only).

- `references/secret-providers.md` "Bind a project" now holds the single binding question (names `secrets.json` and the project's entry; a decline skips `bind-secrets` and leaves the file untouched; a re-run with corrected fields for the same binding needs no second question). The fail-closed "fix secrets.json" row points back to it.
- `references/onboard.md` step 3b gained a sub-step that asks that question before `bind-secrets`; declining continues with step 4 and lists the provider as not set up. Sub-steps renumbered, and "step 4" now says "(Host VS Code settings)" to avoid confusing it with sub-step 4.
- `references/egress-and-secrets.md` never runs `bind-secrets` (it only points to secret-providers.md), so it needed no change.
- `SKILL.md`: Secret Provider added to the term list; the confirmation guardrail lists writing the Secret Provider binding in the host's `secrets.json`.
- ADR-0010: "secret store" -> "secret manager", "credential" -> "token".
- The `rg` check finds nothing. Code review skipped per the dispatching instructions.
