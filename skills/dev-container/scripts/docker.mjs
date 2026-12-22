// Unified Docker, devcontainer CLI, and cosign subprocess adapter for the skill helper.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { providerFor, spawnArgv } from './secret-provider.mjs';

/** Same pin as CI (CLI_VERSION) and README.md. */
export const DEVCONTAINER_CLI = '@devcontainers/cli@0.89.0';
/** cosign, run through host Docker (no host install). Tag and digest are both kept current by renovate.json. */
export const COSIGN_IMAGE = 'ghcr.io/sigstore/cosign/cosign:v3.1.3@sha256:9e5c2f2edc34351160407ca3416c61855bdf9403c3c5936e0f0be7fc261611b8';
export const STALE_LOGIN_HINT = 'If the registry answers 403 for a public image, a stale `docker login ghcr.io` is the usual cause (`docker logout ghcr.io`).';

/** What a failed spawnSync said. */
export const spawnFailure = (r) => (r.stderr || r.error?.message || '').trim();

/** Last N lines of a log string. */
export const tail = (s, n = 30) => String(s ?? '').trim().split('\n').slice(-n).join('\n');

/** Run `docker <args>` and return `{ code, out, err }`. */
export function docker(args, opts = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status, out: (r.stdout ?? '').trim(), err: spawnFailure(r) };
}

/** `{ error, hint }` when the project's Secret Provider is unusable, so no devcontainer call may run; else null. */
export function providerBlock(project) {
  const { error, hint } = providerFor(project);
  return error ? { error, hint } : null;
}

/**
 * Run `npx -y @devcontainers/cli@... <args>` through the project's Secret Provider and return
 * `{ code, out, err }`, or `{ blocked: { error, hint } }` before any call when the provider is unusable.
 */
export function devcontainer(args, { project, ...opts } = {}) {
  const blocked = providerBlock(project);
  if (blocked) return { blocked };
  const resolved = providerFor(project);
  const argv = resolved.provider.wrap(resolved.binding, ['npx', '-y', DEVCONTAINER_CLI, ...args]);
  const r = spawnArgv(argv, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Run `docker buildx imagetools inspect <ref> --format <format>` and parse JSON output. */
export function imagetools(ref, format) {
  const r = docker(['buildx', 'imagetools', 'inspect', ref, '--format', format]);
  if (r.code !== 0) return { error: `cannot read ${ref} from the registry: ${r.err}. ${STALE_LOGIN_HINT}` };
  return { value: JSON.parse(r.out) };
}

/**
 * Makes the cosign image present, pulling the public, digest-pinned image anonymously
 * (an empty Docker config, so a stale registry login cannot block it) on the current
 * context's daemon. Returns the error, or null when cosign is ready.
 */
export function pullCosignError() {
  if (spawnSync('docker', ['image', 'inspect', COSIGN_IMAGE], { stdio: 'ignore' }).status === 0) return null;
  const host = process.env.DOCKER_HOST
    || docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']).out;
  const config = mkdtempSync(join(tmpdir(), 'dc-docker-config-'));
  try {
    writeFileSync(join(config, 'config.json'), '{}');
    const env = { ...process.env, DOCKER_CONFIG: config, ...(host ? { DOCKER_HOST: host } : {}) };
    const r = docker(['pull', '-q', COSIGN_IMAGE], { env });
    return r.code === 0 ? null : `cannot pull ${COSIGN_IMAGE}: ${r.err}`;
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
}

/** Run cosign inside the pinned container image (host network for loopback test registries). */
export function cosign(args) {
  const r = spawnSync('docker', ['run', '--rm', '--network', 'host', COSIGN_IMAGE, ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return { code: r.status, out: r.stdout ?? '', err: spawnFailure(r) };
}

/** Read a single UTF-8 file from a stopped or running container via `docker cp` into a temp dir. */
export function copyFileFromContainer(id, containerPath) {
  const out = mkdtempSync(join(tmpdir(), 'dc-container-file-'));
  try {
    const cp = docker(['cp', `${id}:${containerPath}`, out]);
    if (cp.code !== 0) return null;
    const target = join(out, basename(containerPath));
    return existsSync(target) ? readFileSync(target, 'utf8').trim() : null;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
