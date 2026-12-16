---
status: accepted
supersedes: ADR-0002
---

# Egress Proxy sidecar on an internal Sandbox Network with proxy-side secret injection

ADR-0002 enforced the Egress Allowlist inside the dev container via a root start-up step (`dnsmasq` + `nftables`). That left three structural weaknesses: L3/L4 IP-only filtering allows shared CDN IP / SNI bypasses and open port 80; the dev container still required root at boot with `NET_ADMIN`, `NET_RAW`, and `DAC_READ_SEARCH`; and every Named Secret (including `DEV_SETUP_GITHUB_PAT` and MCP API tokens) lived inside the dev container's environment, readable and exfiltrable by any compromised dependency or prompt-injected Agent through allowlisted domains such as `github.com`.

We supersede ADR-0002 by placing the dev container on a Docker `--internal` Sandbox Network with no direct internet route, and routing all outbound traffic through a dedicated **Egress Proxy** sidecar — the only container connected to an external network. The Egress Proxy enforces exact L7 TLS SNI / HTTP Host allowlisting (blocking plaintext port 80 and raw IPs) and injects real Named Secrets on approved host and path rules (e.g., scoping `DEV_SETUP_GITHUB_PAT` to the Consuming Project's single `<owner>/<repo>.git` path and blocking Gists). The dev container receives only placeholder tokens and never holds real secret bytes.

## Considered Options

- **Keep root `dnsmasq` + `nftables` inside the dev container (ADR-0002):** rejected because IP-only allowlists cannot stop shared-CDN SNI bypasses or protect secrets sitting in `uid=node` env, and force root capabilities into every dev container.
- **MITM TLS-intercepting proxy with a custom CA for all traffic:** rejected as the default because it requires trusting a generated CA across every language runtime; reverse-proxy routes on the private Sandbox Network (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `CLOUDFLARE_API_BASE_URL`, `git url.*.insteadOf`, remote MCP URLs) achieve secret injection with verified upstream TLS and zero custom CA, while plain HTTPS uses SNI-only `CONNECT` allowlisting.

## Consequences

- Consuming Projects use a Docker Compose Template (`dev` + `egress-proxy`, plus optional sidecars) rather than a single-image `devcontainer.json`.
- The dev container needs zero root capabilities (`--cap-drop=ALL`, no `NET_ADMIN`, no `NET_RAW`, no `DAC_READ_SEARCH`), no `dnsmasq`, and no `nftables`.
- Secret values are passed via host env exclusively to `egress-proxy`; the dev container sees only dummy tokens.
- Tools that do not support a base-URL override for credentialed requests require either an explicit opt-in MITM route or remain on the host.
- `/var/run/docker.sock` is never mounted into any container in the stack.
