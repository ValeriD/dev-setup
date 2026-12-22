---
status: accepted
---

# Composable Kits on Compose sandboxes

A single monolithic Variant image cannot satisfy diverse project needs (e.g., Node + Playwright + Cloudflare, or Python + Postgres) without either bloating every container with unused dependencies (Chromium, multi-language toolchains) or maintaining a combinatorial matrix of Variant Dockerfiles.

We introduce **Kits** (`kits/<name>/kit.json`) as composable, pinned capability bundles layered onto a slim Variant base image. A Kit may declare any combination of: lightweight CLI tools installed into the dev container, an isolated sidecar on the Sandbox Network (e.g., Playwright browser server, Postgres), Egress Allowlist domains, Egress Proxy secret-injection rules, and Agent Extensions (skills, plugins, hooks, MCP servers). The host `/dev-container` CLI assembles a Consuming Project's `.devcontainer/docker-compose.yml`, `devcontainer.json`, Egress Proxy config, and MCP Gateway config from the selected Variant and Kits.

## Considered Options

- **All-in-one sandbox image (Docker Sandbox style):** rejected because multi-gigabyte images slow pulls/rebuilds and widen the attack surface with unused browsers, runtimes, and CLIs.
- **Combinatorial Variant Dockerfiles (`node-playwright`, `node-cloudflare`, `python-postgres`):** rejected because it does not scale and duplicates hardening across every combination.

## Consequences

- Heavy or stateful capabilities (Playwright Chromium, databases) run as isolated sidecars on the Sandbox Network, keeping the dev container slim and fast.
- Adding or removing a Kit adds or removes its sidecar, CLI tool, egress domains, secret-injection rules, and Agent Extensions together in one reviewable diff.
- Kits complement rather than replace Presets (ADR-0005): Presets remain copyable sets of Agent Extensions (`presets/*.json`), while Kits compose infrastructure, sidecars, egress/secret policies, and extensions.
  - **Note (2026-12-22):** Presets now carry Kits as well. A Preset names a Toolchain, Kits and Agent Add-ons, and all three are copied into the project's `addons.json`, Kits and Add-ons tagged with the Preset's name. The copying rule of ADR-0005 is unchanged: nothing resolves a Preset when a project is assembled. Presets name Kits; a Kit never names a Preset or another Kit. An Agent Add-on that runs a Kit's executable declares it (`requiresKit`).
- Version-coupled sidecars (such as Playwright's browser server matching `@playwright/test`) accept pinned version parameters managed by the host CLI.
