# 01 — Native `linux/arm64` multi-arch builds in CI

Status: needs-triage

## Problem

All published images (`toolchains/*`, `kits/*`, `egress-proxy`, `mcp-gateway`, `addon-builder`) currently build and publish `linux/amd64` only. Apple Silicon Macs (M1–M4) can run `amd64` containers via Rosetta 2, but native `linux/arm64` images avoid emulation overhead and support ARM Linux hosts directly.

## Scope

1. Add SHA-pinned `docker/setup-qemu-action` (or native GitHub `ubuntu-24.04-arm` runners) to `.github/workflows/ci.yml`.
2. Switch `PLATFORM` / `publish` in `.github/workflows/ci.yml` to build and push multi-arch OCI manifest lists (`linux/amd64,linux/arm64`) consistently across:
   - `toolchains/*` (verify `devcontainer build` multi-arch or buildx + metadata label parity)
   - `kits/*` (`claude`, `codex`, `cloudflare` — verify `check-kit-image.sh` against both arches)
   - `egress-proxy` and `mcp-gateway`
   - `addon-builder`
3. Verify `cosign sign` + `cosign verify` + SBOM/SLSA attestations operate on the multi-arch manifest list digest.

## Acceptance Criteria

- Every published GHCR image resolves to a multi-arch manifest list containing both `linux/amd64` and `linux/arm64`.
- `scripts/check-kit-image.sh` passes on both architectures for all Kit Images.
- `tests/pins.test.mjs` and `tests/renovate.test.mjs` cover any newly added action pins.
