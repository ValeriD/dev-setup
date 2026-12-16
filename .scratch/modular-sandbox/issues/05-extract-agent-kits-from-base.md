Status: ready-for-agent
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

- Build & container test with Claude-only project proves `claude` works, `codex` is absent, and `openai.com` is blocked by `egress-proxy`.
