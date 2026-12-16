## Agent skills

### Issue tracker

Local markdown in `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default five roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Architecture docs

`ARCHITECTURE.md` is the current-state index, with details loaded by area. See `docs/agents/architecture.md`.

### Testing strategy

4-tier test pyramid; never run the full container suite for scoped work. See `docs/agents/testing.md`.
