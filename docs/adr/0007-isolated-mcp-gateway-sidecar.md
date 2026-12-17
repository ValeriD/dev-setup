---
status: accepted
---

# Isolated MCP Gateway sidecar for stdio MCP servers

Previously, stdio MCP servers (`kind: "mcp"`) were installed with `pnpm` inside the dev container and spawned as child processes of the Agent under the same `uid=node`. That gave every stdio MCP server direct read/write access to `/workspace`, Agent login volumes (`~/.claude`, `~/.codex`), and every other tool's environment variables, and forced non-Node Variants (Python, Go, Rust) to ship Node and `pnpm` just to run npm-based MCP servers.

We move stdio MCP servers into an optional **MCP Gateway** sidecar on the Sandbox Network (included whenever a Consuming Project or Kit declares stdio MCP servers). The MCP Gateway installs pinned stdio servers, exposes them to Agents inside the dev container over internal HTTP/SSE (`mcp-remote`), and routes its own outbound traffic through the Egress Proxy so real API keys are injected at the proxy boundary rather than held in either container.

## Considered Options

- **Keep stdio MCPs inside the dev container with a private Node runtime:** rejected because it leaves MCP servers in the same blast radius as Agent login volumes, `/workspace`, and dev build scripts, and bloats non-Node Variants with a ~50 MB runtime.
- **One container per MCP server:** rejected as unnecessary operational overhead for personal dev environments; one shared MCP Gateway with proxy-injected secrets provides the core isolation boundary with a single sidecar.

## Consequences

- Non-Node Variants (Python, Go, Rust) need zero Node or `pnpm` inside the dev container.
- Stdio MCP servers have no access to `~/.claude`, `~/.codex`, or `/workspace` unless a Kit explicitly mounts `/workspace` read-only for a specific tool.
- Projects with no stdio MCP servers omit the MCP Gateway sidecar entirely.
- ADR-0004's unified Extension Manifest stays intact: `kind: "mcp"` declarations are now translated into MCP Gateway config + internal `mcp-remote` entries for Claude Code and Codex.
