Status: ready-for-agent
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

- Go unit tests covering: allowed domain + matching SNI, SNI mismatch rejection, raw IP rejection, port-80 rejection, reverse-proxy header stripping & secret injection, `allowedPathRegex` enforcement (GitHub repo allow vs Gist/foreign-repo 403), and invalid config fail-closed.
