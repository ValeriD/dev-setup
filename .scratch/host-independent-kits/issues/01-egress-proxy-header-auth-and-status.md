Status: closed
Blocked by: none

# 01: Add `header` auth, `GET /status` missing-secret reporting, and proxy-backed `check-secrets.sh`

**Spec:** [spec.md](../spec.md) (Section 3)
**Design:** [design.md](../design.md) (Section 2)

## Goal

Extend `egress-proxy` with custom HTTP header secret injection (`header` auth type) and an unauthenticated `GET :8080/status` endpoint reporting missing secret names (never values), and update `base/mcp/check-secrets.sh` to query `egress-proxy` instead of inspecting `dev`'s `"proxy-managed"` placeholders.

## Requirements

1. **`egress-proxy/config.go`:**
   - Add `Header string` (`json:"header,omitempty"`) to `AuthConfig`.
   - Support `auth.type == "header"` in `Validate()`: require a valid HTTP header token name (rejecting `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`) and a valid `TokenEnv` (`envNameRe`).
   - Update `BuildHeader(lookupEnv)` to return `(headerName, headerValue, ok)` for `bearer`, `basic`, and `header`.
   - Reserve `"status"` alongside `"healthz"` as disallowed `injectRoutes[].id` values in `ParseConfig`.
2. **`egress-proxy/proxy.go`:**
   - In `InjectHandler()` `Rewrite`, strip both incoming `Authorization` and the route's target `headerName` before setting `headerName: headerValue`.
   - Serve `GET /status` on `:8080` returning `200 OK` JSON `{"missingSecrets":[...]}` (sorted, deduplicated env var names across all `injectRoutes` that are unset or empty in `p.lookupEnv`; zero secret values ever included).
3. **`base/mcp/check-secrets.sh`:**
   - Query `${DEV_SETUP_PROXY_STATUS_URL:-http://egress-proxy:8080/status}` with `curl -fsS --max-time 2` using POSIX sh only (zero Node/`jq` dependency).
   - Print a warning for each missing secret instructing the user to export it on the host and recreate the Compose stack — never suggesting `remoteEnv` injection into `dev` (INV-3).
   - Remove reliance on `/etc/dev-setup/secrets` for proxy-managed secrets.

## Verification

- [x] Tier 1: `go test -race -v ./...` in `egress-proxy/` passes with unit tests for `header` auth (injection + stripping + invalid/forbidden header rejection), `GET /status` (all set, partial missing, deduplication, zero secret value leakage), and reserved `"status"` route ID rejection.
- [x] Tier 1: `sh -n base/mcp/check-secrets.sh` passes and unit test verifies warning output against a mock `/status` response (and confirms no `remoteEnv` recommendation).
- [x] Tier 1: `npm run test:unit` passes.

## Comments

### Resolution
- **Built & committed:**
  - `3111c00` — Added `AuthConfig.Header`, `header` auth validation (HTTP token regex + rejecting `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`), 3-value `BuildHeader`, reserved `"status"` route ID (`egress-proxy/config.go`), dual header stripping (`Authorization` + target header) and `GET /status` missing-secret names endpoint (`egress-proxy/proxy.go`), POSIX sh proxy-backed `base/mcp/check-secrets.sh`, Tier 1 tests (`egress-proxy/proxy_test.go`, `tests/check-secrets.test.mjs`, wired into `package.json` `test:unit`), and `ARCHITECTURE.md` reconciliation.
  - `6112d35` — Review follow-up deduplicating `BuildHeader` env lookup via `SecretEnv()` and decoupling empty `missingSecrets` assertion from exact JSON formatting.
- **Not checked / deferred:**
  - Tier 2 Docker smoke test (`egress-proxy` container + `curl` + `check-secrets.sh`) was not run here; Ticket 01 scopes verification to Tier 1 unit tests, and Tier 2/3 container smoke coverage is tracked in Ticket 06.
- **Review dispositions (3-axis parallel review against `4bcd1dd...HEAD`):**
  - *Standards — `BuildHeader` duplicated `lookupEnv`*: **Fixed** in `6112d35`.
  - *Standards — `TestStatusEndpoint` exact JSON whitespace check*: **Fixed** in `6112d35` (unmarshals and checks `MissingSecrets != nil && len == 0`).
  - *Standards — `Repeated Switches` / `Primitive Obsession` on `AuthConfig.Type`, `TestStatusEndpoint` 2-subtest setup, `check-secrets.test.mjs` remediation copy checks*: **Declined** — 3 static schemes in one small Go block are idiomatic; 2 short inline subtests are clearer than a helper; host-export + recreate remediation wording is required by Ticket 01 Requirement 3.
  - *Design — missing Tier 2 container smoke test*: **Declined** — Ticket 01 verification is Tier 1 only; Tier 2/3 smoke is deferred to Ticket 06.
  - *Spec*: Pass (zero findings).
