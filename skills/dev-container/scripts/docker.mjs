// Unified Docker, devcontainer CLI, and cosign subprocess adapter for the skill helper.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDERS, resolveBinding, spawnArgv, withBinding } from './secret-provider.mjs';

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

/** `<owner>/<repo>` of the project's `origin` remote, or null. */
function originSlug(project) {
  const r = spawnSync('git', ['-C', project, 'remote', 'get-url', 'origin'], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout.trim().match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/)?.[1] ?? null) : null;
}

const providers = new Map();

/** `${XDG_CONFIG_HOME:-~/.config}/dev-setups/secrets.json`: host-only, non-secret bindings. */
const secretsConfigPath = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dev-setups', 'secrets.json');

/**
 * The project's resolved Secret Provider (config read and check() run once per helper invocation).
 * Returns { provider, binding } or { error, hint } (fail closed: never falls back to `env`).
 */
export function providerFor(project) {
  if (providers.has(project)) return providers.get(project);
  const configPath = secretsConfigPath();
  const configText = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  const resolved = resolveBinding({ configText, projectPath: existsSync(project) ? realpathSync(project) : project, originSlug: configText ? originSlug(project) : null, configPath });
  let result;
  if (resolved.error) {
    result = { error: resolved.error, hint: `fix ${configPath}` };
  } else {
    const provider = PROVIDERS[resolved.binding.provider];
    const checked = provider.check(resolved.binding);
    result = checked.ok
      ? { provider, binding: resolved.binding }
      : { error: `secret provider "${provider.name}" is not usable`, hint: checked.hint, name: provider.name };
  }
  providers.set(project, result);
  return result;
}

/**
 * `H bind-secrets`: writes the project's binding into secrets.json (atomically, keeping every other
 * entry), then runs the provider's check(). Returns { key, config, binding, provider: { name, ok, hint? } }
 * or { error } when nothing was written. Only non-secret binding fields are ever written or returned.
 */
export function bindSecrets(project, fields) {
  const configPath = secretsConfigPath();
  const projectPath = realpathSync(project);
  const r = withBinding({
    configText: existsSync(configPath) ? readFileSync(configPath, 'utf8') : null,
    projectPath, originSlug: originSlug(projectPath), fields, configPath,
  });
  if (r.error) return { error: r.error, config: configPath };
  mkdirSync(dirname(configPath), { recursive: true });
  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, r.text);
  renameSync(tmp, configPath);
  providers.delete(project);
  const resolved = providerFor(project);
  const provider = resolved.error
    ? { name: resolved.name ?? r.binding.provider, ok: false, hint: resolved.hint }
    : { name: resolved.provider.name, ok: true };
  return { key: r.key, config: configPath, binding: r.binding, provider };
}

const HELPER = join(dirname(fileURLToPath(import.meta.url)), 'dev-container.mjs');
const isSet = (name) => typeof process.env[name] === 'string' && process.env[name] !== '';

/** Names are variable names only; the same rule guards `env-presence --names`. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Which of `names` are set, as { provider: { name, ok, hint? }, set: { NAME: true|false|null }, shadowed: [NAME] }.
 * Under `env` this reads the helper's own environment. Under another provider the helper re-runs itself
 * as `env-presence` wrapped by the provider, with the host's own values of these names removed from its
 * environment, so a `true` there means the provider supplies it. A name is set when the host or the
 * provider has it, and shadowed when both do. When the provider is unusable every name is null (unknown).
 * Only booleans cross the process boundary: no value is read here.
 */
export function envPresence(project, names) {
  const resolved = providerFor(project);
  if (resolved.error) {
    return { provider: { name: resolved.name ?? null, ok: false, hint: resolved.hint, error: resolved.error }, set: Object.fromEntries(names.map((n) => [n, null])), shadowed: [] };
  }
  const host = Object.fromEntries(names.map((n) => [n, isSet(n)]));
  const info = { name: resolved.provider.name, ok: true };
  if (resolved.provider.name === 'env' || !names.length) return { provider: info, set: host, shadowed: [] };
  const env = { ...process.env };
  for (const n of names) delete env[n];
  const argv = resolved.provider.wrap(resolved.binding, [process.execPath, HELPER, 'env-presence', '--names', names.join(',')]);
  const r = spawnArgv(argv, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  let held = null;
  try {
    held = JSON.parse(r.stdout);
  } catch { /* unknown below */ }
  if (r.status !== 0 || !held) {
    return { provider: { ...info, ok: false, hint: 'the provider could not report which names it sets' }, set: Object.fromEntries(names.map((n) => [n, null])), shadowed: [] };
  }
  return {
    provider: info,
    set: Object.fromEntries(names.map((n) => [n, host[n] || held[n] === true])),
    shadowed: names.filter((n) => host[n] && held[n] === true),
  };
}

/** `H status` and `H up` warning text for names set on the host and overridden by the provider. */
export const shadowWarnings = (providerName, shadowed) => shadowed.map((n) => `${n} is set on the host and overridden by ${providerName}`);

/**
 * Run `npx -y @devcontainers/cli@... <args>` through the project's Secret Provider and return
 * `{ code, out, err }`, or `{ blocked: { error, hint } }` before any call when the provider is unusable.
 */
export function devcontainer(args, { project, ...opts } = {}) {
  const resolved = providerFor(project);
  if (resolved.error) return { blocked: { error: resolved.error, hint: resolved.hint } };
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
