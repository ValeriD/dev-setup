// Host-side Secret Provider registry (ADR-0010). A provider injects Secret values into the
// environment of the command it wraps. No value ever passes through the helper: check() discards
// all output and reads only an exit code.
import { spawnSync } from 'node:child_process';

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

const BINDING_FIELDS = new Set(['provider', 'projectId', 'env', 'path', 'domain']);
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

/**
 * Pure: resolves the Secret Provider binding for a project from the text of secrets.json.
 * Order: canonical project path, then origin slug, then default; the default sits under the
 * project binding, field by field. A missing file (configText null/undefined) means `env`.
 * Returns { binding } or { error }.
 */
export function resolveBinding({ configText, projectPath, originSlug, configPath = 'secrets.json' }) {
  if (configText === null || configText === undefined) return { binding: { provider: 'env' } };
  let doc;
  try { doc = JSON.parse(configText); } catch (e) { return { error: `${configPath}: not valid JSON (${e.message})` }; }
  const bad = validateConfig(doc);
  if (bad) return { error: `${configPath}: ${bad}` };
  const projects = doc.projects ?? {};
  const slug = originSlug?.toLowerCase();
  const slugKey = slug && Object.keys(projects).find((k) => k.toLowerCase() === slug);
  const own = projects[projectPath] ?? (slugKey ? projects[slugKey] : undefined);
  const merged = { ...(doc.default ?? {}), ...(own ?? {}) };
  if (!merged.provider) return { binding: { provider: 'env' } };
  const provider = PROVIDERS[merged.provider];
  const binding = { ...provider.defaults, ...merged };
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
    try { doc = JSON.parse(configText); } catch (e) { return { error: `${configPath}: not valid JSON (${e.message}); nothing was written` }; }
    const bad = validateConfig(doc);
    if (bad) return { error: `${configPath}: ${bad}; nothing was written` };
  }
  const provider = PROVIDERS[fields.provider];
  if (!provider) return { error: `unknown provider "${fields.provider}" (known: ${Object.keys(PROVIDERS).join(', ')})` };
  const binding = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  for (const k of Object.keys(binding)) {
    if (!provider.fields.includes(k)) return { error: `provider "${provider.name}" takes no "${k}"` };
  }
  const projects = { ...(doc.projects ?? {}) };
  const slug = originSlug?.toLowerCase();
  const key = (projectPath in projects && projectPath)
    || (slug && Object.keys(projects).find((k) => k.toLowerCase() === slug))
    || originSlug
    || projectPath;
  projects[key] = binding;
  const next = { ...doc, projects };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const resolved = resolveBinding({ configText: text, projectPath, originSlug, configPath });
  if (resolved.error) return { error: `${resolved.error}; nothing was written` };
  return { text, key, binding: resolved.binding };
}
