Status: needs-triage
Type: research
Blocked by: none

# 01: Proxy-isolated Agent OAuth and API credentials (zero extractable tokens in `dev`)

## Problem

Today, Agent Kits (`claude`, `codex`) mount persistent login volumes (`claude-login` at `~/.claude`, `codex-login` at `~/.codex`) directly inside `dev`. Even though `dev` is hardened and network-restricted, the real OAuth access/refresh tokens live on disk inside the container where an Agent (or prompt-injected command) can read them — unlike external API tokens (`CLOUDFLARE_API_TOKEN`, `DEV_SETUP_GITHUB_PAT`), which stay exclusively in `egress-proxy` (`INV-3`).

## Goal

Move Agent authentication (both API-key and OAuth subscription flows) across the `egress-proxy` boundary — matching our `secrets[]` model and Docker Sandboxes' credential proxy — so that even if `dev` is fully compromised, no real Agent OAuth token or API key can be extracted from the container.

## Research & Design Questions

1. **API-key mode (baseline):**
   - Verify whether `claude` (`ANTHROPIC_BASE_URL` + `ANTHROPIC_API_KEY=proxy-managed`, `x-api-key` header injection) and `codex` (`OPENAI_BASE_URL` + `OPENAI_API_KEY=proxy-managed`, `Authorization: Bearer` injection) already work cleanly through `egress-proxy:8080/<routeId>` using existing unified `secrets[]` support.
2. **OAuth subscription mode (Claude Pro/Max, ChatGPT Plus/Pro):**
   - Audit how `claude` and `codex` store, inspect, and refresh OAuth tokens, and whether they honor `ANTHROPIC_BASE_URL` / `OPENAI_BASE_URL` (or an HTTP proxy) when using OAuth mode with a dummy local credential.
   - Design where OAuth login + refresh-token rotation lives:
     - **Option A (Host-side OAuth + proxy injection):** Host owns login/refresh (or OS keyring) and feeds fresh short-lived access tokens to `egress-proxy` (never to `dev`).
     - **Option B (`egress-proxy` / auth sidecar owns the login volume):** Move `claude-login` / `codex-login` off `dev` onto `egress-proxy` (or a dedicated auth helper sidecar), refresh tokens on demand, and inject `Authorization: Bearer <access_token>` on `:8080/<agent>` routes while `dev` receives only placeholder credentials and `*_BASE_URL`.
3. **Tightening `egress[]` allowlists:**
   - Once all Agent API traffic flows through `:8080/<agent>` inject routes with `allowedPathRegex`, determine whether `anthropic.com`, `claude.ai`, `claude.com`, `openai.com`, and `chatgpt.com` can be removed from `:3128` `allowDomains` (closing direct HTTPS tunnels too).
4. **Compatibility with Agent state:**
   - Separate non-sensitive Agent runtime state (session history, local caches in `~/.claude` / `~/.codex`) from sensitive auth credential files so removing tokens from `dev` doesn't break session persistence or UI state.

## Acceptance Criteria (for the resulting design/ADR)

- [ ] Prototype/verify `claude` and `codex` behavior with proxy-injected credentials (both API key and OAuth).
- [ ] Zero real OAuth refresh tokens, access tokens, or API keys exist anywhere in `dev`'s filesystem, env, or mounted volumes (`INV-3`).
- [ ] Clear UX for initial OAuth login and transparent token refresh without manual restarts.
