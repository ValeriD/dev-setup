Status: closed
Blocked by: none

# 01: Build `egress-proxy` (L7 SNI allowlist + secret-injecting reverse proxy)

## Goal

Create a small, zero-dependency Go binary and minimal container image (`egress-proxy/`) that acts as the sole network bridge between `sandbox-net` (`internal: true`) and the internet (ADR-0006).

## Requirements

1. **`:3128` — L7 HTTPS `CONNECT` proxy:**
   - Allow `CONNECT <host>:443` only; reject port 80, non-443 ports, plain HTTP proxy requests, and raw IPv4/IPv6 literals.
   - Check `<host>` against `allowDomains` (exact match or subdomain).
   - Peek TLS `ClientHello` SNI on the tunnelled connection and reject if SNI is missing or does not match the `CONNECT` host (closes shared CDN IP bypass).
2. **`:8080` — Secret-injecting reverse proxy:**
   - Route `/<route-id>/*` to the configured HTTPS `upstream` origin with verified upstream TLS.
   - Enforce optional `allowedPathRegex` (fail closed with 403 on mismatch; used to scope GitHub PAT to `<owner>/<repo>.git` and block Gists).
   - Strip incoming `Authorization` headers and inject the real credential (`bearer` or `basic`) from `egress-proxy`'s own environment.
3. **`/healthz` endpoint** and strict config validation at startup (exit non-zero on invalid JSON, bad domain, or bad regex).
4. **Minimal image:** Multi-stage `Dockerfile` (digest-pinned Go builder → `scratch`/`distroless`, non-root user, read-only rootfs compatible).

## Verification

- [x] Go unit tests covering: allowed domain + matching SNI, missing/mismatched SNI rejection, raw IP rejection, port-80 rejection, reverse-proxy header stripping & secret injection, `allowedPathRegex` enforcement (GitHub repo allow vs Gist/foreign-repo 403), and invalid config fail-closed.

## Comments

### Resolution (2026-12-16)

- **Built & committed:** `egress-proxy/` (`go.mod`, `config.go`, `sni.go`, `proxy.go`, `main.go`, `proxy_test.go`, `Dockerfile`) + `ARCHITECTURE.md` index row in commits `bb82a1c` and `97e037d` on `arch/modular-sandbox`. `go vet` and `go test -race -v ./...` (28 subtests) pass.
- **Not checked here (deferred to Ticket 02):** Tier 2 Docker image build & `--internal` network container smoke test (will run when `egress-proxy` is wired into the Compose Template in Ticket 02, avoiding premature image builds locally per `docs/agents/testing.md`).
- **Review findings disposition:**
  - *Standards — glossary `"credentials"` / `"reverse proxy"` wording:* **Fixed** (`97e037d`).
  - *Standards — repeated `AuthConfig.Type` switch, duplicated `normalizeHost`/`isValidDomain`/`copyHalfClose`, `tlsHandshakeClientHel` typo:* **Fixed** (`97e037d`).
  - *Standards — tautological base64 in test & duplicate port-8443 test:* **Fixed** (`97e037d`).
  - *Spec — trailing garbage in config JSON, non-origin upstream URL, reserved `healthz` route ID, missing-SNI & exact-domain tests:* **Fixed** (`97e037d`).
  - *Spec — `--healthcheck` / `HEALTHCHECK` and `ARCHITECTURE.md` row:* **Declined** (`service_healthy` in `design.md` Section 1 requires a self-probe in distroless; `ARCHITECTURE.md` update required by `docs/agents/architecture.md`).
  - *Design — missing Tier 2 container smoke test:* **Declined for Ticket 01** (deferred to Ticket 02 Compose wiring per Ticket 01's Verification scope and `docs/agents/testing.md`).
