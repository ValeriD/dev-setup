# Dev Setups

A catalogue of hardened, composable development containers built from a language Toolchain, selectable Kits, and declarative Agent Add-ons.

## Language

### Composition

**Base**:
The shared OS hardening and universal system configuration beneath every Toolchain, containing no language runtimes, Agents, or domain CLIs.
_Avoid_: Core, common layer

**Toolchain**:
A published container image defining a project's language and package-management environment on top of Base (e.g. Node, Python, Go), with no Agents preinstalled.
_Avoid_: Variant, runtime, flavour, stack, language base

**Kit**:
A composable, versioned capability bundle that a Consuming Project can select — an **Agent Kit** (an AI coding CLI), a **CLI Kit** (a domain CLI), or a **Service Kit** (an isolated companion service) — bringing its own egress domains, Secrets, and default Agent Add-ons.
_Avoid_: Module, plugin, profile, feature

**Kit Image**:
An additive, scratch-built OCI image containing a Kit's binaries and static policy files, layered into the Dev Container at build time.
_Avoid_: Kit overlay, overlay, layer image

**Preset**:
A named starting recipe combining a Toolchain, a set of Kits, and default Agent Add-ons for a common kind of project. It is copied into a Consuming Project, never referenced.
_Avoid_: Template, profile, starter pack

**Consuming Project**:
A project that develops inside an assembled Dev Container configured from this catalogue.
_Avoid_: Client project, downstream repo

**Project Manifest**:
`.devcontainer/addons.json` of a Consuming Project: every choice for it (Toolchain, Kits and their params, Agent Add-ons, egress domains, Secret names). It is also the project's Add-on Manifest.
_Avoid_: Project config, settings file

**Lockfile**:
`.devcontainer/addons.lock.json`: the image digests, the copies of the Base, Toolchain and Kit definitions and the npm dependency locks of the sidecars and stdio MCP servers that a Consuming Project is generated from. Images are resolved only on the first assemble, when something is added that it lacks (such as a Kit), on an update, and on a migration for the MCP Gateway and any image the older project never pinned.
_Avoid_: Pin file, cache

### Dev Container & Boundary

**Dev Container**:
The assembled multi-container Compose stack in a Consuming Project: the rootless development container, Egress Proxy, optional MCP Gateway, and any Service Kit sidecars. It is generated from the Project Manifest and the Lockfile, and is not customised by hand.
_Avoid_: Sandbox, workspace container

**Internal Network**:
The isolated container network with no direct internet route that connects the development container, Egress Proxy, MCP Gateway, and Service Kit sidecars. A sidecar may instead share the development container's network namespace (the Playwright browser does).
_Avoid_: Sandbox network, internal bridge, private VLAN

**Egress Network**:
The external-facing container network that only the Egress Proxy attaches to for outbound internet access.
_Avoid_: Public network, external bridge

**Egress Allowlist**:
The set of outbound domains the Egress Proxy permits, assembled from Base, Toolchain, selected Kits, and the Consuming Project.
_Avoid_: Whitelist, firewall rules

**Egress Proxy**:
The dedicated sidecar bridging the Internal Network to the Egress Network, enforcing the Egress Allowlist and injecting Secrets on approved host and path rules.
_Avoid_: Firewall, reverse proxy, forward proxy

**MCP Gateway**:
The optional sidecar on the Internal Network that runs stdio MCP servers isolated from the development container's environment, login state, and workspace, exposing them to Agents over internal HTTP.
_Avoid_: MCP runner, MCP bridge, tool host

**Protected Paths**:
Host-executed workspace paths (such as git hooks, git config, devcontainer config, and editor settings) mounted read-only inside the development container so code inside the container cannot plant host-side execution.
_Avoid_: RO overlays, read-only overlays

**Secret**:
A sensitive host value (such as an API token or PAT) declared by name only and injected exclusively at the boundary — by the Egress Proxy at runtime or transiently during image build — so its value never enters the development container.
_Avoid_: Named Secret, credential, container-wide secret

**Secret Provider**:
A host-side secret manager (Infisical in v1; `env` is the default passthrough) that supplies Secret values to the devcontainer CLI's environment when the Dev Container is created, bound per project in host-only config and never reachable from any container. It fails closed: a configured provider that cannot be used stops the command instead of falling back to host variables.
_Avoid_: Vault, secret store, credential helper

**Environment Variable**:
A non-sensitive configuration value (such as git author identity or internal service URLs) passed directly into the development container or a sidecar.
_Avoid_: Secret, credential

### Agents & Add-ons

**Agent**:
An AI coding CLI supplied by an Agent Kit that runs inside the Dev Container (e.g. Claude Code, Codex).
_Avoid_: Assistant, bot, AI

**Agent Add-on**:
A declarative customization scoped exclusively to Agents: a skill, plugin, hook, or MCP server.
_Avoid_: Agent Extension, extension, tool

**Add-on Layer**:
A declared list of Agent Add-ons contributed at one scope — Base, Toolchain, Kit, or Consuming Project — whose union forms the effective set.
_Avoid_: Extension Layer, overlay, profile

**Add-on Manifest**:
The declarative file that lists one Add-on Layer, specifying each Agent Add-on's kind, Pinned Ref, and target Agents.
_Avoid_: Extension Manifest, config, plugin list

**Add-on Builder**:
The throwaway build-time OCI stage that fetches pinned Agent Add-ons and renders read-only Agent configuration into the Dev Container image without requiring host git or language runtimes.
_Avoid_: Extension Builder, host renderer

**Pinned Ref**:
An immutable pointer to an Agent Add-on's exact content: a full commit SHA or an exact package version.
_Avoid_: Version, tag, branch
