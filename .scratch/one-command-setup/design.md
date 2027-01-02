---
type: technical-design
status: proposed
touches:
  - skills/dev-container
  - catalog/presets
  - catalog/kits
  - docs
adrs:
  - ADR-0005
  - ADR-0008
  - ADR-0009
---

# Technical Design: One Preset, one command

Replaces the six tickets in `.scratch/assemble-followups/issues/` (closed as superseded, not implemented). Their Problem and Evidence sections still hold; their Decisions do not.

## Design capsule

Pick a Preset, run one command, and the whole stack runs: Dev Container, Egress Proxy, sidecars, skills and MCP servers.

- **Preset = full recipe:** Toolchain, Kits and Agent Add-ons, as `CONTEXT.md` already defines it. It is copied into the project (ADR-0005), never referenced.
- **One source of truth:** `.devcontainer/addons.json` holds every choice for the project. Every other file in `.devcontainer/` is generated from it.
- **Changes go through the skill:** Presets, individual Kits, add-ons, egress and Secrets can each be added or removed at any time. A project is not limited to what a Preset ships.
- **No supported manual customisation:** there is no `docker-compose.override.yml` hook. Something a project needs, such as a database, is added as a Kit so it gets the same hardening.
- **Nothing changes unasked:** a committed `.devcontainer/addons.lock.json` holds the resolved inputs. Only an explicit update changes them.
- **Separate tokens:** private add-ons are downloaded with their own read-only PAT.
- **Acceptance test:** in an empty project, adopt `frontend-development`, run one command, and an Agent opens a page served on `dev`'s localhost in the browser.

## Existing shape

- `assembleProject` (`assembler.mjs`) takes the Toolchain, image, Kits, params, PAT variable and GitHub repo as flags, and saves none of them as inputs.
- `core/images.json` uses `:latest`, resolved and cosign-verified against GHCR on every `assemble`. Kit and Toolchain definitions are read from the dev-setups checkout.
- `up` (`project.mjs`) only runs `devcontainer up`; it never assembles.
- `renderDevcontainerJson` (`compose-render.mjs`) always writes `remoteEnv: {}`, so re-assembling wipes the Secret lines the skill added by hand.
- The manifest schema already allows `toolchain` and `kits` (strings). No script reads them and neither Preset sets them.
- Without `--github-repo`, the GitHub route is written for the literal `owner/repo`.

---

## 1. Project manifest (`addons.json`)

New or newly used fields. Exact names may be adjusted by the implementing ticket.

| Field | Purpose |
|---|---|
| `toolchain` | The project's Toolchain |
| `kits[]` | `{ name, preset?, params? }`. No `preset` tag means the user added the Kit directly |
| `githubRepo` | Optional override when the origin is absent or wrong |
| `patEnvVar` | Optional; default `DEV_SETUP_GITHUB_PAT` |
| `addonsPatEnvVar` | Optional; default `DEV_SETUP_ADDONS_GITHUB_PAT` |
| Secret host mapping | Needed when the host variable's name differs from the Secret's. Today this exists only in `remoteEnv` |

- `remoteEnv` is generated from the declared Secrets (top-level, `env`, `bearerTokenEnv`) and this mapping, always as `${localEnv:NAME}` references. Values never appear (INV-3).
- The GitHub repo is read from the project's `.git/config`, HTTPS or SSH, without running `git`. With no GitHub origin and no override, no route is written and the output says so.

## 2. Lockfile (`addons.lock.json`)

- Holds image digests **and copies of the resolved Toolchain, Base and Kit definitions**. Digests alone are not enough: a `git pull` in dev-setups could otherwise change a project's egress, MCP versions or sidecars.
- Holds a hash of the project inputs: `addons.json`, the detected GitHub repo and the detected Kit params (such as the Playwright version).
- Adding a Kit resolves and verifies only that Kit; existing pins stay.
- An explicit update re-resolves everything, verifies signatures, and shows the diff before the project changes. A failed verification changes nothing.

## 3. Commands

- **`H assemble <dir>`** takes no flags for an existing project. It regenerates from the manifest and lockfile. The skill runs it after every edit so the user can review the diff before starting.
- **`H up <dir>`** regenerates first when the input hash changed, and lists the files it changed. Otherwise it starts the existing files with no network lookups by `H` and no diff.
- **`H validate <dir>`** reports generated files that differ from what the manifest and lockfile produce, whether stale or edited by hand.
- Hand edits are not blocked, but they are unsupported and the next regeneration overwrites them.
- Generated files and the lockfile are committed, so VS Code "Reopen in Container" works on a fresh clone.

## 4. Presets and Kits

- Adopting a Preset copies its Kits and add-ons, tagged with its name. Several Presets combine. If they need different Toolchains, setup stops and asks.
- Removing a Preset removes its entries, and a Kit only when no other Preset and no direct choice needs it.
- Kits can be listed, added and removed on their own through the skill, during onboarding or later. Onboard and migrate show the Kits a Preset brings and offer the rest.
- A Kit the catalog lacks is first authored with `/build-kit`.
- "Add this to my setup" changes the project. Changing the Preset itself for future projects is a separate, explicit choice; the skill asks if it is unclear.
- `frontend-development` brings the Playwright Kit and the `playwright-cli` executable.
- The 14 `ValeriD/skills` entries in `engineering-workflow` get `"private": true`. The add flow sets it when a source needs authentication.
- Version detection covers the root and pnpm workspace `package.json` files. Conflicting versions stop and ask. With none found, the Kit's pinned default applies, updated by Renovate.

## 5. Separate PAT for private add-ons

Option A of `.scratch/modular-sandbox/issues/12-separate-readonly-pat-for-private-addons.md`.

- The add-ons PAT reaches only the image build (`git_pat`); the repository PAT reaches only the Egress Proxy.
- If the add-ons PAT is missing, stop with a hint. Do not fall back to the repository PAT.
- Both work with a Secret Provider (ADR-0010) and appear by name in `H status`.

## 6. Existing projects

- A project without a lockfile starts unchanged. `H up` suggests the migration but never performs it.
- The migration imports the Toolchain, image digests, Kits, params, PAT variable and Secret mappings from the generated files, then shows the diff. Anything it cannot map is listed, not dropped.

## 7. Browser

Tested 2026-12-22 with real images; the files are in `browser-spike/`. Results are for Playwright 1.63.0 unless noted.

### Decided

- **Shared network namespace.** The sidecar uses `network_mode: service:dev`, so `localhost` is the same in `dev` and in the browser. Pages bound to `127.0.0.1` open without `exposeNetwork`, and the browser has no internet route.
- **Local image.** Built from the official Playwright image with the matching `playwright` package installed, so nothing downloads at start. Runs as `pwuser` with all capabilities dropped. Healthy in about 5 s.
- **Port 3333**, so it does not clash with dev servers on 3000. The port is taken inside `dev`.
- **WebSocket, not CDP.** CDP needs no version match, but it drops Firefox, WebKit and unchanged project tests, and needs its own forwarder and process supervision.
- **Lifecycle.** `depends_on: dev` with `restart: true`. The healthcheck tests for `eth0` as well as the port: recreating only `dev` strands the sidecar, and a port-only check still says healthy. A full `up -d` repairs it.

### Versions

A WebSocket client must have the server's Playwright major.minor; otherwise it is refused with `428 … version mismatch`.

| Client | Works with 1.63 | Fails |
|---|---|---|
| `@playwright/cli` | 0.1.19 | 0.1.27 (1.67 alpha) |
| `@playwright/mcp` | 0.0.80 | 0.0.28 (1.53), 0.0.88 (1.67) |

- The Kit pins `playwright-cli` and its matching browser server together. Renovate must update them as a pair, and a test checks that they match.
- If the project's own Playwright has another major.minor, a second server at the project's version is added for its tests. Otherwise one server does both. This avoids a table mapping every Playwright version to a CLI version. Two versions side by side were tested (1.63.0 and 1.67 alpha, in one image: 3.34 GB instead of 2.56 GB).

### Clients

- **Project tests:** `PW_TEST_CONNECT_WS_ENDPOINT=ws://127.0.0.1:<port>/`. An unchanged `@playwright/test` test passed. Only scripts that call `chromium.launch()` themselves need changing.
- **`playwright-cli`:** `PLAYWRIGHT_MCP_CONFIG` names a file with `{"browser":{"browserName":"chromium","remoteEndpoint":"ws://127.0.0.1:3333/?browser=chromium"}}`. The `?browser=chromium` suffix is required.

### No Playwright MCP server

Decided 2026-12-22: the Kit drops its `@playwright/mcp` add-on. Agents use the browser through `playwright-cli` in `dev`.

- The browser server listens on `127.0.0.1` only, so nothing outside `dev`'s network namespace can connect to it.
- Reasons: the pinned 0.0.28 does not work with the sidecar, and a working version (0.0.80) needs an unauthenticated listener on `0.0.0.0`, through which anything on `internal-net` could reach `dev`'s loopback services.
- Existing projects lose the MCP entry when they migrate or update; the diff shows it.
- Tests that use the Playwright Kit as their example of a Kit with an MCP server need another fixture.

### Implementation notes

- The Kit validator only allows `networks: [internal-net]` and a pinned `image` (`kit-loader.mjs`). The schema, validator and renderer need narrow support for a locally built sidecar and for `service:dev`. No other `network_mode` may be allowed (INV-1).
- The `playwright` host name no longer exists; remove it from `NO_PROXY`.
- Apply the repository's supply-chain rules (pnpm policy, digest-pinned base) to the sidecar image. The spike used plain npm.

### Not tested yet

The assembled project through the devcontainer CLI, including `H up --recreate`; VS Code Reopen and Rebuild; a Docker daemon restart; arm64. The smoke test must cover `H up` and `H up --recreate`, since recreating `dev` is what strands the sidecar.

## 8. ADRs

A new ADR records the lockfile, generation on `H up`, and the rule that generated files are not customised by hand. ADR-0008 needs a note that Presets now carry Kits.

## 9. Testing

- Tier 1: manifest and lockfile round trip, zero diff when nothing changed, a changed dev-setups checkout leaving a locked project alone, `remoteEnv` generation, origin parsing, Preset and Kit removal, version detection, migration.
- Smoke: the acceptance test in the capsule, with the real images.
