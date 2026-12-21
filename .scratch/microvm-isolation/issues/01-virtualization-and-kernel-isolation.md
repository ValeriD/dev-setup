Status: needs-triage
Type: research
Blocked by: none

# 01: Virtualization and kernel-level isolation (beyond shared-kernel containers)

## Problem

Today `dev-setups` isolates autonomous Agents using rootless Docker Compose containers (`cap_drop: [ALL]`, `no-new-privileges`, read-only Protected Paths, `--internal` network, Egress Proxy secret injection, isolated MCP Gateway). On Linux, however, all containers still share the host Linux kernel:

- A Linux kernel vulnerability could allow container escape to the host.
- Workflows that legitimately need container builds or nested containers (e.g., running Testcontainers / Docker Compose inside the sandbox) cannot run safely without violating `INV-6` (no host `docker.sock`).

## Research Scope

Evaluate kernel/VM isolation layers compatible with `dev-setups`'s Compose + Kit + Egress Proxy architecture across Linux (primary) and macOS:

1. **OCI runtime drop-ins (lowest friction):**
   - **Kata Containers** (KVM microVM per container/pod) — compatibility with Docker Compose `--internal` networks, bind-mounted `/workspace` (virtiofs), and `egress-proxy` sidecars.
   - **gVisor (`runsc`)** — user-space kernel interception; check performance on Node/pnpm/builds and compatibility with `dev` + `playwright` + `egress-proxy`.
2. **Per-sandbox microVM envelope:**
   - **Firecracker / Cloud Hypervisor / Lima / Colima / Apple Virtualization** — running the entire Compose stack (`dev` + `egress-proxy` + `mcp-gateway` + Service Kits) inside a dedicated throwaway VM, with `egress-proxy` or host-side secret injection sitting *outside* the guest VM boundary.
   - Evaluate whether a private Docker daemon inside the microVM unlocks safe Docker-in-Docker / Testcontainers without touching host `docker.sock`.
3. **Comparison & trade-offs:**
   - Startup latency, RAM/CPU overhead, `/workspace` file-watch (`inotify`) and I/O performance, VS Code / `@devcontainers/cli` compatibility, Linux vs macOS portability, and impact on `INV-1`–`INV-9`.

## Deliverable

A short architecture comparison + recommended path (or ADR) deciding whether to adopt an OCI runtime (`kata` / `gVisor`), a per-sandbox microVM wrapper, or keep standard rootless containers as the default with an opt-in hardened VM backend.
