Status: ready-for-agent
Blocked by: 02, 03, 04

# 05: Update host assembler, add `dockerfile-render.mjs`, and migrate `templates/node/`

**Spec:** [spec.md](../spec.md) (Section 4)
**Design:** [design.md](../design.md) (Section 5)

## Goal

Switch `skills/dev-container/scripts/` (`assembler.mjs`, `compose-render.mjs`, new `dockerfile-render.mjs`) and `templates/node/` from host-rendered `.devcontainer/generated/` + local `devFeature` staging to the minimal declarative `.devcontainer/` layout with generated multi-stage `.devcontainer/Dockerfile`.

## Requirements

1. **New `skills/dev-container/scripts/dockerfile-render.mjs`:**
   - Pure deterministic `renderDevDockerfile(plan)` emitting:
     1. `FROM <extension-builder>@sha256:... AS ext-builder`
     2. `COPY --from=<agent-kit>@sha256:... /etc/dev-setup/kits/ /etc/dev-setup/kits/` for each selected `agent` Kit
     3. `COPY extensions.resolved.json /in/extensions.resolved.json`
     4. `RUN --mount=type=cache,target=/root/.cache/dev-setup-git` (+ `--mount=type=secret,id=git_pat,required=false` **only** when `plan.hasPrivateExtensions` is `true`) invoking `extension-builder`
     5. `FROM <variant>@sha256:...` → `USER root` → `COPY --from=<kit>@sha256:... / /` for each overlay Kit → `COPY --from=ext-builder /out/ /` → conditional `mkdir`/`chown` for `loginVolumes` → `USER <variantUser>`.
2. **`skills/dev-container/scripts/compose-render.mjs`:**
   - Change `services.dev` from `image:` to `build: { context: ., dockerfile: Dockerfile }` (+ `secrets: [git_pat]` and top-level `secrets: { git_pat: { environment: DEV_SETUP_GITHUB_PAT } }` **only** when `plan.hasPrivateExtensions === true`).
   - Mount `./egress-proxy.json` and `./mcp-gateway.json` directly into sidecars; remove all `./generated/*` volume mounts from `dev`.
   - Remove `resolveLocalDevFeature()`, `syncLocalFeatures()`, and `features` emission from `renderDevcontainerJson()`.
3. **`skills/dev-container/scripts/assembler.mjs`:**
   - Stop calling `renderHostExtensions()` (zero host `git` execution during `assemble`).
   - Atomically write `.devcontainer/{extensions.json,extensions.resolved.json,egress-proxy.json,Dockerfile,docker-compose.yml,devcontainer.json}` and optional `mcp-gateway.json` (deleting stale `mcp-gateway.json`, legacy `generated/`, and legacy `features/` if present).
4. **`templates/node/`:**
   - Replace starter `generated/` tree with minimal declarative starter files (`Dockerfile`, `docker-compose.yml`, `devcontainer.json`, `extensions.json`, `extensions.resolved.json`, `egress-proxy.json`).

## Verification

- [ ] Tier 1: Unit/snapshot tests for `dockerfile-render.mjs`, `compose-render.mjs`, `assembler.mjs`, and `tests/compose-template.test.mjs` verifying stage order, conditional `build.secrets` (omitted on public-only, present on `private: true`), zero `./generated/` or `./features/`, and zero host `git` invocation during `assemble`.
- [ ] Tier 1: `npm run test:unit` passes.
