# Testing strategy

Follow a 4-tier test pyramid so local iterations stay fast and never waste compute, RAM, or disk on unrelated Docker builds.

## Tiers

| Tier | Scope | Docker? | When to run |
|---|---|---|---|
| **1. Pure unit & contract** | In-process unit tests (`go test ./...`, `npm run test:unit`, non-Docker skill tests, `tests/pins.test.mjs`, `tests/renovate.test.mjs`, `sh -n` checks, Compose/Kit assembly snapshots) | None | Every edit and commit |
| **2. Scoped component smoke** | Only the component changed (e.g., `egress-proxy` + tiny `curl` container on `--internal` network, or `mcp-gateway` alone, or one Toolchain / Kit Image) | 1–2 small containers | When modifying that component's runtime/Dockerfile |
| **3. Shared-stack integration** | One Compose stack booted once per suite (`before()`/`after()`) running all read-only security probes (`INV-1`–`INV-9`) against that same stack | 1 stack | Before opening or merging a PR |
| **4. Full Toolchain & Kit matrix** | All Toolchains, reference Kits, and image publish checks | Full matrix | CI only (change-gated + manual `workflow_dispatch`) |

## Rules

1. **Test logic in-process; test boundaries in Docker.** Parsing, allowlist matching, SNI inspection, header/secret injection, schema validation, and Compose/Kit assembly belong in Tier 1 unit tests. Use Docker only to verify kernel `--internal` isolation, dropped capabilities, Protected Paths (read-only mounts), and real container wiring.
2. **Reuse one running stack for read-only probes.** Do not spin up a new container per `test()` case unless the test mutates container lifecycle state (e.g., fail-closed boot failure, login volume persistence across recreate).
3. **Never run the full acceptance suite (`npm test`) during scoped component work.** Target only the affected test file or component script, and reuse an already-built image via `DEV_SETUP_TEST_IMAGE` when iterating on tests.
