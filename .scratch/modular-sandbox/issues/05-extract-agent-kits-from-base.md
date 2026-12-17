Status: closed
Blocked by: 02, 04

# 05: Extract Claude Code and Codex out of `base/` into selectable Agent Kits

## Goal

Refactor `base/` so it contains only universal OS hardening, credential scrubbing, and git proxy configuration, moving Claude Code and Codex (binaries, yolo wrappers, policies, login volumes, and LLM egress domains) into selectable Kits (`kits/claude` and `kits/codex`).

## Requirements

1. **Slim `base/`:**
   - Owns only: `git`, `ca-certificates`, `curl`, non-root user + setuid stripping, `dev-setup-scrub.sh`, and `gitconfig` pointing at `egress-proxy`.
   - Remove `base/claude/`, `base/codex/`, `base/bin/claude-yolo`, `base/bin/codex-yolo` from `base/` and remove `anthropic.com`/`claude.*`/`openai.com`/`chatgpt.com` from `extensions/base.json`.
2. **Agent Kits (`kits/claude/`, `kits/codex/`):**
   - Each Kit declares its pinned Agent binary install, yolo wrapper, managed policy template, login volume mount, and LLM egress domains.
   - A project selecting only `kits/claude` does not install Codex and does not allowlist `openai.com`/`chatgpt.com`.

## Verification

- [x] Build & container test with Claude-only project proves `claude` works, `codex` is absent, and `openai.com` is blocked by `egress-proxy` (`tests/agent-kits-smoke.test.mjs`, plus Tier 1 `tests/agent-kits.test.mjs`).

## Comments

### Resolution (2026-12-16)

- **Built & committed:**
  - Slimmed `base/`: removed `base/claude/`, `base/codex/`, `base/bin/claude-yolo`, and `base/bin/codex-yolo`; updated `base/install.sh` to own only universal OS packages, `check-secrets.sh`, `post-start.sh`, `dev-setup-scrub.sh`, `gitconfig`, Base+Variant manifests, and setuid/setgid stripping.
  - Removed `anthropic.com`, `claude.ai`, `claude.com`, `openai.com`, and `chatgpt.com` from `extensions/base.json`.
  - Created `kits/claude/` (`kit.json`, `install.sh`, `bin/claude-yolo`, `managed-settings.json`) and `kits/codex/` (`kit.json`, `install.sh`, `bin/codex-yolo`, `config.toml`), added `!kits/` to `.dockerignore`, and extended `renovate.json` to keep `kits/{claude,codex}/kit.json` versions synced with `variants/node/Dockerfile`.
  - Updated `variants/node/Dockerfile` to compose selected Agent Kits via `ARG AGENT_KITS="claude codex"` (overridable via `--build-arg AGENT_KITS=claude`), running `base/install.sh setup` after Agent Kits so setuid/setgid stripping covers everything.
  - Updated `installer/src/install.mjs` (`renderHostExtensions` `agents` and `extraEgress` options) and `skills/dev-container/scripts/commands.mjs` (`render-extensions --agent-kits <list>`, reading policy templates from `kits/claude/managed-settings.json` and `kits/codex/config.toml` and omitting unselected Agent directories).
  - Reconciled `ARCHITECTURE.md` and added Tier 1 (`tests/agent-kits.test.mjs`) and Tier 2 (`tests/agent-kits-smoke.test.mjs`) tests.
  - Commits on `arch/modular-sandbox`: `d6256fd` (implementation + architecture reconciliation) and `512f118` (code-review fixes).
- **Verification results:**
  - Tier 1: `node --test tests/agent-kits.test.mjs tests/compose-template.test.mjs tests/pins.test.mjs tests/renovate.test.mjs` (16/16 pass), `npm run test:installer` (57/57 pass), `skills/dev-container/scripts/test/helper.test.mjs` (28/28 pass).
  - Tier 2: `node --test tests/agent-kits-smoke.test.mjs` (4/4 pass — Claude-only image has working `claude` + `claude-yolo` + managed policy + login volume, zero `codex`/`codex-yolo`/`/etc/codex`/`/home/node/.codex`, `egress-proxy` rejects `api.openai.com` and `chatgpt.com` with 403 while allowing `api.anthropic.com`, and slim base hardening holds).
  - Default Node Variant build check (`AGENT_KITS="claude codex"`): builds cleanly with both `claude` (`2.1.310`) and `codex` (`0.164.0`) + yolo wrappers working.
- **Not checked here / deferred:**
  - Full `npm test` acceptance suite was intentionally skipped per `docs/agents/testing.md`.
  - Full Kit-driven Compose assembly (omitting unselected Agent volume/config mounts directly in `.devcontainer/docker-compose.yml`) is owned by Ticket 06 (`06-kit-schema-and-host-assembler.md`).
- **Review findings disposition (3-axis review against `a919f33`):**
  - *Design axis:* 0 material findings; scoped note on `render-extensions --agent-kits claude` still emitting `generated/codex/` was **Fixed** (`512f118`).
  - *Spec — `render-extensions --agent-kits claude` emitted `generated/codex/` artifacts:* **Fixed** (`512f118`).
  - *Spec — static Codex OCI label on Claude-only images:* **Declined** — Dockerfile `LABEL` expands static `ARG`s used by `verify-image` on the default published Node Variant; custom single-agent builds can pass `--build-arg CODEX_VERSION=""`, and multi-variant/Kit image release is tracked in Ticket 08.
  - *Spec — smoke test strips Codex lines from rendered Compose file:* **Declined** — Compose generation from selected Kits is scoped to Ticket 06 (`dev-container assemble`).
  - *Standards — no hard violations.*
  - *Standards — redundant `egress-proxy.json` `allowDomains` check in `tests/agent-kits-smoke.test.mjs`:* **Fixed** (`512f118`, removed duplicate JSON check while keeping live `curl` 403/200 probes).
  - *Standards — broad `!line.includes('codex')` filter in `tests/agent-kits-smoke.test.mjs`:* **Fixed** (`512f118`, tightened to exact regex for the 3 Codex Compose lines).
  - *Standards — duplicated arg parsing in `kits/{claude,codex}/install.sh`, duplicated smoke-test helpers, declarative fields in `kit.json`, Dockerfile `case` switch, static `kit.json` assertions, and slim-base check in smoke test:* **Declined** — each Kit is intentionally self-contained (ADR-0008), `kit.json` fields are required by Ticket 05 Req 2 and Ticket 06, Dockerfile `ARG`s preserve Renovate pin tracking, and the smoke-test base check guards build-order setuid stripping.
