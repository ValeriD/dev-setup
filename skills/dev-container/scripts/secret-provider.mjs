// Host-side Secret Provider registry (ADR-0010). A provider injects Secret values into the
// environment of the command it wraps. No value ever passes through the helper: check() discards
// all output and reads only an exit code.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const CONFIG_VERSION = 1;
export const INFISICAL_INSTALL_HINT = 'install the Infisical CLI (https://infisical.com/docs/cli/overview)';
export const INFISICAL_LOGIN_HINT = 'run `infisical login` and check projectId/env/path/domain';

/**
 * Spawns an already wrapped command line. The program is always one of two fixed literals:
 * the provider binary (`infisical`) or the passthrough launcher (`npx`).
 */
export function spawnArgv(argv, opts = {}) {
  const [bin, ...rest] = argv;
  if (bin === 'infisical') return spawnSync('infisical', rest, opts);
  if (bin === 'npx') return spawnSync('npx', rest, opts);
  throw new Error(`unexpected provider program: ${bin}`);
}

const env = {
  name: 'env',
  fields: ['provider'],
  check: () => ({ ok: true }),
  wrap: (_cfg, cmd) => cmd,
};

const infisical = {
  name: 'infisical',
  fields: ['provider', 'projectId', 'env', 'path', 'domain'],
  required: ['projectId'],
  defaults: { env: 'dev', path: '/' },
  wrap: (cfg, cmd) => [
    'infisical', 'run', '--projectId', cfg.projectId, '--env', cfg.env,
    ...(cfg.path ? ['--path', cfg.path] : []),
    ...(cfg.domain ? ['--domain', cfg.domain] : []),
    '--', ...cmd,
  ],
  check(cfg) {
    const probe = spawnSync('infisical', ['--version'], { stdio: 'ignore' });
    if (probe.error || probe.status !== 0) return { ok: false, hint: INFISICAL_INSTALL_HINT };
    // Exit code only: the dry run's output is never captured.
    const dry = spawnArgv(infisical.wrap(cfg, ['true']), { stdio: 'ignore' });
    return dry.status === 0 ? { ok: true } : { ok: false, hint: INFISICAL_LOGIN_HINT };
  },
};

export const PROVIDERS = { env, infisical };

const BINDING_FIELDS = new Set(Object.values(PROVIDERS).flatMap((p) => p.fields));
const VALUE_LIKE_KEY = /token|secret|key|password/i;
const MAX_FIELD_LENGTH = 128;

/** Returns an error string for a binding object, or null. */
function bindingError(where, b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return `${where}: must be an object`;
  for (const [k, v] of Object.entries(b)) {
    if (VALUE_LIKE_KEY.test(k)) return `${where}: field "${k}" looks like it holds a secret value; only non-secret bindings belong here`;
    if (!BINDING_FIELDS.has(k)) return `${where}: unknown field "${k}"`;
    if (typeof v !== 'string') return `${where}.${k}: must be a string`;
    if (k !== 'domain' && v.length > MAX_FIELD_LENGTH) return `${where}.${k}: longer than ${MAX_FIELD_LENGTH} characters, looks like a secret value`;
  }
  if (b.provider !== undefined && !PROVIDERS[b.provider]) return `${where}.provider: unknown provider "${b.provider}" (known: ${Object.keys(PROVIDERS).join(', ')})`;
  if (b.domain !== undefined && !/^https:\/\/\S+$/.test(b.domain)) return `${where}.domain: must be an https:// URL`;
  return null;
}

/** Validates a parsed secrets.json document. Returns an error string or null. */
export function validateConfig(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return 'must be a JSON object';
  for (const k of Object.keys(doc)) if (!['version', 'default', 'projects'].includes(k)) return `unknown top-level key "${k}"`;
  if (doc.version !== CONFIG_VERSION) return `version must be ${CONFIG_VERSION}`;
  if (doc.default !== undefined) { const e = bindingError('default', doc.default); if (e) return e; }
  if (doc.projects !== undefined) {
    if (!doc.projects || typeof doc.projects !== 'object' || Array.isArray(doc.projects)) return 'projects: must be an object';
    for (const [id, b] of Object.entries(doc.projects)) { const e = bindingError(`projects["${id}"]`, b); if (e) return e; }
  }
  return null;
}

/** Pure: parses and validates the text of secrets.json. Returns { doc } or { error } (prefixed with the config path). */
function parseConfig(configText, configPath) {
  let doc;
  try { doc = JSON.parse(configText); } catch (e) { return { error: `${configPath}: not valid JSON (${e.message})` }; }
  const bad = validateConfig(doc);
  return bad ? { error: `${configPath}: ${bad}` } : { doc };
}

/** Pure: the `projects` key matching an origin slug, case-insensitively, or undefined. */
const slugKeyOf = (projects, originSlug) => {
  const slug = originSlug?.toLowerCase();
  return slug ? Object.keys(projects).find((k) => k.toLowerCase() === slug) : undefined;
};

/**
 * Pure: resolves the Secret Provider binding for a project from the text of secrets.json.
 * Order: canonical project path, then origin slug, then default; the default sits under the
 * project binding, field by field. A missing file (configText null/undefined) means `env`.
 * Returns { binding } or { error }.
 */
export function resolveBinding({ configText, projectPath, originSlug, configPath = 'secrets.json' }) {
  if (configText === null || configText === undefined) return { binding: { provider: 'env' } };
  const parsed = parseConfig(configText, configPath);
  if (parsed.error) return parsed;
  const { doc } = parsed;
  const projects = doc.projects ?? {};
  const slugKey = slugKeyOf(projects, originSlug);
  const own = projects[projectPath] ?? (slugKey ? projects[slugKey] : undefined);
  const merged = { ...(doc.default ?? {}), ...(own ?? {}) };
  if (!merged.provider) return { binding: { provider: 'env' } };
  const provider = PROVIDERS[merged.provider];
  // Only the chosen provider's declared fields survive: a default's fields for another provider do not leak.
  const withDefaults = { ...provider.defaults, ...merged };
  const binding = Object.fromEntries(provider.fields.filter((f) => f in withDefaults).map((f) => [f, withDefaults[f]]));
  for (const f of provider.required ?? []) {
    if (!binding[f]) return { error: `${configPath}: provider "${binding.provider}" needs "${f}" for ${projectPath}` };
  }
  return { binding };
}

/**
 * Pure: the text of secrets.json with `fields` bound to this project, or { error } (nothing to write).
 * The key is the project's existing entry (path first, then origin slug, matched as resolveBinding does),
 * else the origin slug, else the canonical path. Other entries are kept as they are. Only the binding
 * fields the provider knows are accepted, and the result must validate and resolve for this project.
 */
export function withBinding({ configText, projectPath, originSlug, fields, configPath = 'secrets.json' }) {
  let doc = { version: CONFIG_VERSION, projects: {} };
  if (configText !== null && configText !== undefined) {
    const parsed = parseConfig(configText, configPath);
    if (parsed.error) return { error: `${parsed.error}; nothing was written` };
    doc = parsed.doc;
  }
  const provider = PROVIDERS[fields.provider];
  if (!provider) return { error: `unknown provider "${fields.provider}" (known: ${Object.keys(PROVIDERS).join(', ')})` };
  const binding = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  for (const k of Object.keys(binding)) {
    if (!provider.fields.includes(k)) return { error: `provider "${provider.name}" takes no "${k}"` };
  }
  const projects = { ...(doc.projects ?? {}) };
  const key = (projectPath in projects && projectPath)
    || slugKeyOf(projects, originSlug)
    || originSlug
    || projectPath;
  projects[key] = binding;
  const next = { ...doc, projects };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const resolved = resolveBinding({ configText: text, projectPath, originSlug, configPath });
  if (resolved.error) return { error: `${resolved.error}; nothing was written` };
  return { text, key, binding: resolved.binding };
}

// ---------- Host I/O: config file, git slug, per-project resolution, presence ----------

/** True when the named variable is set to a non-empty string in this process. */
export const isSet = (name) => typeof process.env[name] === 'string' && process.env[name] !== '';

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

