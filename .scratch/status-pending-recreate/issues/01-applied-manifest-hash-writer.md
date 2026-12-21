# 01 — Restore `pendingRecreate` manifest hash detection in `status`

Status: needs-triage

## Problem

`skills/dev-container/scripts/status.mjs` reads `APPLIED_HASH_PATH = '/run/dev-setup/applied-manifest'` from the running container to detect whether `.devcontainer/addons.json` changed since the container was last built/started (`container.pendingRecreate`).

Nothing in the repository writes `/run/dev-setup/applied-manifest` anymore — its writer used to be the pre-ADR-0006 `base/egress/start.sh`, which was removed when egress moved to the `egress-proxy` sidecar and add-on rendering moved to build-time `core/addon-builder/`.

As a result, `status` on current images cannot determine whether a project's `addons.json` changes are pending a container recreate.

## Proposed Direction

- During build-time add-on rendering (`core/addon-builder/cli.mjs`), write the SHA-256 hash of the input `addons.resolved.json` (or `addons.json`) into `/out/opt/dev-setup/applied-manifest` (root-owned `0644`), **or** compare the container's baked manifest hash against the project's current `.devcontainer/addons.json` / `.devcontainer/egress-proxy.json`.
- Update `APPLIED_HASH_PATH` in `skills/dev-container/scripts/status.mjs` and add a Tier 2 test verifying `pendingRecreate` flips from `false` → `true` when `.devcontainer/addons.json` is edited.
