// Kit manifest schema validation, parameter resolution/substitution, unified
// secrets[] expansion, and multi-Kit assembly merge with fail-closed collision
// detection (ADR-0006, ADR-0007, ADR-0008, ADR-0009).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileSchema,
  hasStdioMcp,
  ManifestError,
  mergeLayers,
  validateManifest,
} from './addons/index.mjs';
import { ADDONS_PAT_ENV, PAT_ENV } from './manifests.mjs';
import { DIGEST_REF } from './registry.mjs';

let cachedKitSchema = null;
let cachedValidateKitShape = null;

/** Lazily load catalog/kits/kit.schema.json so importing commands.mjs works in minimal test checkouts without catalog/kits/. */
export function getKitSchema() {
  if (!cachedKitSchema) {
    cachedKitSchema = JSON.parse(readFileSync(new URL('../../../catalog/kits/kit.schema.json', import.meta.url), 'utf8'));
  }
  return cachedKitSchema;
}

function getKitValidator() {
  if (!cachedValidateKitShape) {
    cachedValidateKitShape = compileSchema(getKitSchema());
  }
  return cachedValidateKitShape;
}

export const DEFAULT_AGENT_KITS = ['claude', 'codex'];
export const DEFAULT_MCP_GATEWAY_IMAGE = 'ghcr.io/valerid/dev-setup/mcp-gateway:latest';

const KIT_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const OVERLAY_REF_RE = /^ghcr\.io\/valerid\/dev-setup\/kits\/[a-z0-9-]+:[^@\s]+(@sha256:[0-9a-f]{64})?$/;
const PARAM_PLACEHOLDER_RE = /\$\{param:([a-zA-Z][a-zA-Z0-9_-]*)\}/g;
const NPM_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const BIN_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const RESERVED_SERVICES = new Set(['dev', 'egress-proxy', 'mcp-gateway']);
const RESERVED_ROUTE_IDS = new Set(['healthz', 'status']);
const FORBIDDEN_AUTH_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
const SUBSTITUTABLE_SECTIONS = ['sidecar', 'versionSidecar', 'devEnv', 'egress', 'secrets', 'addons'];

function escapeRegexLiteral(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Collect all ${param:<key>} keys referenced anywhere inside a value. */
function collectParamRefs(value, out = new Set()) {
  if (typeof value === 'string') {
    for (const m of value.matchAll(PARAM_PLACEHOLDER_RE)) out.add(m[1]);
  } else if (Array.isArray(value)) {
    for (const item of value) collectParamRefs(item, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectParamRefs(v, out);
  }
  return out;
}

/** Recursively replace ${param:<key>} in strings using `values`. */
function substituteParams(value, values) {
  if (typeof value === 'string') {
    return value.replace(PARAM_PLACEHOLDER_RE, (match, key) => (key in values ? values[key] : match));
  }
  if (Array.isArray(value)) return value.map((item) => substituteParams(item, values));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteParams(v, values)]));
  }
  return value;
}

function hasParamPlaceholder(value) {
  return collectParamRefs(value).size > 0;
}

/** Validate a kit secrets[] entry against egress-proxy/config.go requirements. */
function validateSecretSemantic(secret, idx) {
  const problems = [];
  if (RESERVED_ROUTE_IDS.has(secret.routeId)) {
    problems.push(`secrets[${idx}]: reserved routeId "${secret.routeId}" is not allowed`);
  }
  if (typeof secret.upstream === 'string' && !hasParamPlaceholder(secret.upstream)) {
    let parsed;
    try {
      parsed = new URL(secret.upstream);
    } catch {
      parsed = null;
    }
    if (
      !parsed ||
      parsed.protocol !== 'https:' ||
      !parsed.host ||
      parsed.username ||
      parsed.password ||
      (parsed.pathname !== '' && parsed.pathname !== '/') ||
      parsed.search ||
      parsed.hash
    ) {
      problems.push(`secrets[${idx}] (${secret.routeId ?? 'unknown'}): upstream ${JSON.stringify(secret.upstream)} must be a valid https:// origin without path, query, or userinfo`);
    }
  }
  if (typeof secret.allowedPathRegex === 'string' && !hasParamPlaceholder(secret.allowedPathRegex)) {
    try {
      new RegExp(secret.allowedPathRegex);
    } catch (err) {
      problems.push(`secrets[${idx}] (${secret.routeId ?? 'unknown'}): invalid allowedPathRegex: ${err.message}`);
    }
  }
  if (secret.auth?.type === 'header' && typeof secret.auth.header === 'string') {
    if (FORBIDDEN_AUTH_HEADERS.has(secret.auth.header.toLowerCase())) {
      problems.push(`secrets[${idx}] (${secret.routeId ?? 'unknown'}): forbidden auth header ${JSON.stringify(secret.auth.header)}`);
    }
  }
  return problems;
}

/** Check whether a resolved sidecar image reference is pinned (digest or concrete non-:latest tag). */
function isPinnedSidecarImage(image) {
  if (typeof image !== 'string' || !image.trim()) return false;
  if (DIGEST_REF.test(image)) return true;
  const slash = image.lastIndexOf('/');
  const colon = image.lastIndexOf(':');
  if (colon <= slash) return false; // tagless image floats to :latest
  const tag = image.slice(colon + 1);
  if (!tag || tag.toLowerCase() === 'latest') return false;
  return true;
}

/** INV-1 and INV-6 checks for one sidecar. Values holding ${param:...} are checked again after substitution. */
function validateSidecar(sidecar, where) {
  const problems = [];
  if (RESERVED_SERVICES.has(sidecar.service)) {
    problems.push(`${where}.service "${sidecar.service}" is a reserved core service name`);
  }
  if (Array.isArray(sidecar.networks)) {
    const badNets = sidecar.networks.filter((n) => n !== 'internal-net');
    if (badNets.length > 0) {
      problems.push(`${where}.networks may only attach to "internal-net" (INV-1); disallowed: ${badNets.join(', ')}`);
    }
  }
  if (sidecar.network_mode !== undefined) {
    if (sidecar.network_mode !== 'service:dev') {
      problems.push(`${where}.network_mode may only be "service:dev" (INV-1), got ${JSON.stringify(sidecar.network_mode)}`);
    }
    if (sidecar.networks !== undefined) {
      problems.push(`${where} cannot declare both network_mode and networks`);
    }
    // It sits inside dev's network namespace, so its hardening may not be relaxed.
    if (sidecar.cap_drop !== undefined && !sidecar.cap_drop.includes('ALL')) {
      problems.push(`${where}.cap_drop must include "ALL" when sharing dev's network namespace`);
    }
    if (sidecar.security_opt !== undefined && !sidecar.security_opt.includes('no-new-privileges:true')) {
      problems.push(`${where}.security_opt must include "no-new-privileges:true" when sharing dev's network namespace`);
    }
  }
  if (Array.isArray(sidecar.volumes)) {
    for (const vol of sidecar.volumes) {
      if (typeof vol === 'string' && vol.includes('docker.sock')) {
        problems.push(`${where}.volumes must never mount docker.sock (INV-6): ${vol}`);
      }
    }
  }
  if (typeof sidecar.image === 'string' && !hasParamPlaceholder(sidecar.image) && !isPinnedSidecarImage(sidecar.image)) {
    problems.push(`${where}.image ${JSON.stringify(sidecar.image)} must be pinned by digest or concrete non-latest tag`);
  }
  if (sidecar.build) {
    if (sidecar.user !== undefined) problems.push(`${where}.user is set by build.user on a locally built sidecar`);
    for (const [name, version] of Object.entries(sidecar.build.npm ?? {})) {
      if (!NPM_NAME_RE.test(name)) problems.push(`${where}.build.npm: invalid package name ${JSON.stringify(name)}`);
      if (!hasParamPlaceholder(version) && !EXACT_VERSION_RE.test(version)) {
        problems.push(`${where}.build.npm "${name}" must be an exact version, got ${JSON.stringify(version)}`);
      }
    }
    for (const [bin] of sidecar.build.setup ?? []) {
      if (!BIN_NAME_RE.test(bin ?? '')) problems.push(`${where}.build.setup: ${JSON.stringify(bin)} is not a package bin name`);
    }
  }
  return problems;
}

function formatAjvError(e) {
  const where = e.instancePath ? e.instancePath.slice(1) : 'kit';
  const extra = e.keyword === 'additionalProperties'
    ? ` ("${e.params.additionalProperty}")`
    : e.keyword === 'enum'
      ? ` (${e.params.allowedValues.join(', ')})`
      : '';
  return `${where} ${e.message}${extra}`;
}

/**
 * Validate a Kit manifest object against catalog/kits/kit.schema.json plus security
 * invariants (overlay digest pinning, policyPath prefix, INV-1, INV-6,
 * reserved service names, reserved routeIds, forbidden auth headers,
 * param declarations, and Pinned Ref validation on extensions).
 * Returns an array of problem strings (empty when valid).
 */
export function validateKit(kit, label = '', { allowLocalImage = false } = {}) {
  const prefix = (msg) => (label ? `${label}: ${msg}` : msg);
  if (kit === null || typeof kit !== 'object' || Array.isArray(kit)) {
    return [prefix('kit manifest must be a JSON object')];
  }

  const problems = [];
  const validateShape = getKitValidator();
  if (!validateShape(kit)) {
    for (const e of validateShape.errors) {
      if (e.keyword === 'if') continue;
      problems.push(formatAjvError(e));
    }
  }

  // Kit Image ref validation (relaxed only when allowLocalImage is explicitly enabled)
  if (typeof kit.image === 'string' && !allowLocalImage) {
    if (!OVERLAY_REF_RE.test(kit.image)) {
      problems.push(`image ${JSON.stringify(kit.image)} must be a ghcr.io/valerid/dev-setup/kits/<name>:<version>[@sha256:<64 hex>] reference`);
    } else if (typeof kit.name === 'string' && typeof kit.version === 'string') {
      const expectedBase = `ghcr.io/valerid/dev-setup/kits/${kit.name}:${kit.version}`;
      if (kit.image !== expectedBase && !kit.image.startsWith(`${expectedBase}@sha256:`)) {
        problems.push(`image ${JSON.stringify(kit.image)} must match kit name and version (${expectedBase}[@sha256:<64 hex>])`);
      }
    }
  }

  // Agent policyPath must stay strictly under /etc/dev-setup/kits/<name>/
  if (typeof kit.policyPath === 'string' && typeof kit.name === 'string') {
    const expectedPrefix = `/etc/dev-setup/kits/${kit.name}/`;
    if (!kit.policyPath.startsWith(expectedPrefix) || /(^|\/)\.\.(\/|$)/.test(kit.policyPath)) {
      problems.push(`policyPath ${JSON.stringify(kit.policyPath)} must be under ${expectedPrefix} without path traversal`);
    }
  }

  // Sidecar security invariants (INV-1, INV-6, reserved service names)
  for (const [where, sidecar] of [['sidecar', kit.sidecar], ['versionSidecar.sidecar', kit.versionSidecar?.sidecar]]) {
    if (sidecar && typeof sidecar === 'object') problems.push(...validateSidecar(sidecar, where));
  }
  if (kit.versionSidecar && !(kit.versionSidecar.param in (kit.params ?? {}))) {
    problems.push(`versionSidecar.param "${kit.versionSidecar.param}" is not a declared parameter`);
  }

  // Egress domain validation (for literal entries without placeholders)
  if (Array.isArray(kit.egress)) {
    kit.egress.forEach((d, i) => {
      if (typeof d === 'string' && !hasParamPlaceholder(d) && !DOMAIN_RE.test(d)) {
        problems.push(`egress[${i}] ${JSON.stringify(d)} must be a valid lower-case hostname`);
      }
    });
  }

  // devEnv must never contain host-env ${...} expansions (only ${param:...} placeholders are allowed; INV-3)
  for (const devEnv of [kit.devEnv, kit.versionSidecar?.devEnv]) {
    if (!devEnv || typeof devEnv !== 'object' || Array.isArray(devEnv)) continue;
    for (const [k, v] of Object.entries(devEnv)) {
      if (typeof v === 'string' && /\$\{/.test(v.replace(PARAM_PLACEHOLDER_RE, ''))) {
        problems.push(`INV-3 violation: devEnv "${k}" must not use host env expansion (${JSON.stringify(v)})`);
      }
    }
  }

  // Unified secrets[] semantic validation
  if (Array.isArray(kit.secrets)) {
    const seenRouteIds = new Set();
    const seenSecretDevEnv = new Map();
    kit.secrets.forEach((secret, i) => {
      if (secret && typeof secret === 'object') {
        problems.push(...validateSecretSemantic(secret, i));
        if (typeof secret.routeId === 'string') {
          if (seenRouteIds.has(secret.routeId)) {
            problems.push(`secrets[${i}]: duplicate routeId "${secret.routeId}" within kit`);
          }
          seenRouteIds.add(secret.routeId);
        }
        const pairs = [];
        if (typeof secret.name === 'string') pairs.push([secret.name, 'proxy-managed']);
        if (typeof secret.baseUrlEnv === 'string' && typeof secret.routeId === 'string') {
          pairs.push([secret.baseUrlEnv, `http://egress-proxy:8080/${secret.routeId}`]);
        }
        for (const [envKey, envVal] of pairs) {
          if (seenSecretDevEnv.has(envKey) && seenSecretDevEnv.get(envKey) !== envVal) {
            problems.push(`secrets[${i}]: conflicting devEnv "${envKey}" (${JSON.stringify(envVal)} vs ${JSON.stringify(seenSecretDevEnv.get(envKey))})`);
          } else {
            seenSecretDevEnv.set(envKey, envVal);
          }
        }
      }
    });
  }

  // Every ${param:<key>} reference must be declared in kit.params
  const declaredParams = new Set(Object.keys(kit.params ?? {}));
  for (const section of SUBSTITUTABLE_SECTIONS) {
    if (kit[section] === undefined) continue;
    for (const ref of collectParamRefs(kit[section])) {
      if (!declaredParams.has(ref)) {
        problems.push(`${section} references undeclared parameter "\${param:${ref}}"`);
      }
    }
  }

  (Array.isArray(kit.addons) ? kit.addons : []).forEach((entry, i) => {
    if (entry?.requiresKit !== undefined) problems.push(`addons[${i}]: "requiresKit" is not allowed in a Kit: Kits do not depend on other Kits`);
  });

  // Validate addons immediately when they contain no param placeholders
  if (Array.isArray(kit.addons) && kit.addons.length > 0 && !hasParamPlaceholder(kit.addons)) {
    for (const p of validateManifest({ addons: kit.addons })) {
      problems.push(p);
    }
  }

  return [...new Set(problems)].map(prefix);
}

/**
 * Discover Kit directory names under `<kitsDir>` (default `<repo>/kits`),
 * ignoring any `_`-prefixed directories (such as `_template`).
 */
export function listKits(repo, { kitsDir } = {}) {
  const baseDir = kitsDir ?? join(repo, 'catalog/kits');
  if (!existsSync(baseDir)) return [];
  const names = [];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    if (existsSync(join(baseDir, entry.name, 'kit.json'))) {
      names.push(entry.name);
    }
  }
  return names.sort();
}

/**
 * Load and validate a single Kit from `<kitsDir>/<name>/kit.json`.
 * Fails closed with ManifestError on missing file, invalid JSON, name mismatch,
 * `_`-prefixed names, or schema/invariant violation.
 */
export function loadKit(repo, name, { kitsDir, allowLocalImage = false } = {}) {
  if (typeof name !== 'string' || !KIT_NAME_RE.test(name)) {
    throw new ManifestError([`invalid kit name: ${JSON.stringify(name)}`]);
  }
  const baseDir = kitsDir ?? join(repo, 'catalog/kits');
  const file = join(baseDir, name, 'kit.json');
  if (!existsSync(file)) {
    throw new ManifestError([`unknown kit "${name}" (${file} not found)`]);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${file}: cannot parse kit.json: ${err.message}`]);
  }
  const problems = validateKit(parsed, file, { allowLocalImage });
  if (parsed && typeof parsed === 'object' && parsed.name && parsed.name !== name) {
    problems.push(`${file}: kit.name "${parsed.name}" does not match directory name "${name}"`);
  }
  if (problems.length > 0) throw new ManifestError(problems);
  return parsed;
}

/** The `packages:` globs of a pnpm-workspace.yaml (block or inline list). */
function pnpmWorkspacePatterns(projectDir) {
  const file = join(projectDir, 'pnpm-workspace.yaml');
  if (!existsSync(file)) return [];
  const patterns = [];
  let inPackages = false;
  const add = (raw) => {
    const value = raw.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/^\.\//, '').replace(/\/+$/, '');
    if (value) patterns.push(value);
  };
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '');
    if (!line.trim()) continue;
    const key = line.match(/^packages\s*:\s*(.*)$/);
    if (key) {
      const inline = key[1].match(/^\[(.*)\]\s*$/);
      if (inline) inline[1].split(',').forEach(add);
      inPackages = !inline;
      continue;
    }
    const item = line.match(/^\s*-\s+(.*)$/);
    if (inPackages && item) add(item[1]);
    else inPackages = false;
  }
  return patterns;
}

/** The version pnpm-workspace.yaml gives `pkg` in its `catalog:` or a named one of `catalogs:`, or null. */
function pnpmCatalogVersion(projectDir, catalog, pkg) {
  const file = join(projectDir, 'pnpm-workspace.yaml');
  if (!existsSync(file)) return null;
  const keys = [];
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = raw.replace(/(^|\s)#.*$/, '').match(/^( *)(?:"([^"]+)"|'([^']+)'|([^\s:'"-][^:\s]*))\s*:\s*(.*)$/);
    if (!m) continue;
    while (keys.length && keys.at(-1).indent >= m[1].length) keys.pop();
    keys.push({ indent: m[1].length, key: m[2] ?? m[3] ?? m[4] });
    const path = keys.map((k) => k.key);
    const inCatalog = path.length === 2 ? path[0] === 'catalog' && catalog === 'default' : path.length === 3 && path[0] === 'catalogs' && path[1] === catalog;
    if (inCatalog && path.at(-1) === pkg) return m[5].trim().replace(/^(['"])(.*)\1$/, '$2') || null;
  }
  return null;
}

/** Whether a directory matching `glob` can lie below `dir`, so that only those are walked. */
function mayHold(glob, dir) {
  const [want, have] = [glob.split('/'), dir.split('/')];
  for (const [i, part] of have.entries()) {
    if (want[i]?.includes('**')) return true;
    if (want[i] === undefined || !globToRegex(want[i]).test(part)) return false;
  }
  return want.length > have.length;
}

function globToRegex(glob) {
  const source = glob
    .split(/(\*\*\/|\/\*\*|\*\*|\*)/)
    .map((part) => {
      if (part === '**/') return '(?:.*/)?';
      if (part === '/**') return '(?:/.*)?';
      if (part === '**') return '.*';
      if (part === '*') return '[^/]*';
      return escapeRegexLiteral(part);
    })
    .join('');
  return new RegExp(`^${source}$`);
}

/** Relative paths of the root and pnpm workspace package.json files. Symlinked and dot directories are skipped. */
function packageJsonFiles(projectDir) {
  const patterns = pnpmWorkspacePatterns(projectDir);
  const wanted = patterns.filter((p) => !p.startsWith('!'));
  const include = wanted.map(globToRegex);
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => globToRegex(p.slice(1).replace(/^\.\//, '')));
  const files = existsSync(join(projectDir, 'package.json')) ? ['package.json'] : [];
  if (include.length === 0) return files;
  const walk = (rel) => {
    for (const entry of readdirSync(join(projectDir, rel), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const dir = rel ? `${rel}/${entry.name}` : entry.name;
      if (include.some((re) => re.test(dir)) && !exclude.some((re) => re.test(dir)) && existsSync(join(projectDir, dir, 'package.json'))) {
        files.push(`${dir}/package.json`);
      }
      if (wanted.some((p) => mayHold(p, dir))) walk(dir);
    }
  };
  walk('');
  // The root file stays first; the rest are in a stable order.
  const [root, ...others] = files[0] === 'package.json' ? files : [null, ...files];
  return [...(root ? [root] : []), ...others.sort()];
}

/**
 * Detect a parameter value from the project (currently `package.json:<pkg>`,
 * read from the root and pnpm workspace package.json files).
 */
export function detectParamFromProject(detectFrom, projectDir) {
  const sep = detectFrom.indexOf(':');
  if (sep <= 0) return null;
  const sourceFile = detectFrom.slice(0, sep);
  const targetKey = detectFrom.slice(sep + 1);
  if (sourceFile !== 'package.json') return null;

  const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  let found = null;
  for (const file of packageJsonFiles(projectDir)) {
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(join(projectDir, file), 'utf8'));
    } catch {
      continue;
    }
    const spec = sections.map((sec) => pkg?.[sec]?.[targetKey]).find((v) => typeof v === 'string');
    if (spec === undefined) continue;
    const catalog = spec.match(/^catalog:(.*)$/)?.[1].trim();
    const raw = catalog === undefined ? spec : pnpmCatalogVersion(projectDir, catalog || 'default', targetKey) ?? spec;
    const version = raw.trim().replace(/^[~^=v]+/, '');
    if (!EXACT_VERSION_RE.test(version)) {
      throw new ManifestError([
        `cannot auto-detect pinned version for "${targetKey}" from ${file}: "${raw}" is not a pinned semver (set the Kit's param explicitly: kits[].params in addons.json, or --param)`,
      ]);
    }
    if (found && found.version !== version) {
      throw new ManifestError([
        `conflicting versions of "${targetKey}": ${found.file} has ${found.version}, ${file} has ${version} (set the Kit's param explicitly: kits[].params in addons.json, or --param)`,
      ]);
    }
    found ??= { version, file };
  }
  return found?.version ?? null;
}

const majorMinor = (version) => version.split('.').slice(0, 2).join('.');

/**
 * Resolve `${param:<key>}` values for a Kit from explicit overrides, `detectFrom`,
 * or defaults; substitute them into `sidecar`, `devEnv`, `egress`, `secrets`,
 * and `extensions`; and re-validate all resolved values (fail closed).
 */
export function resolveKitParams(kit, { projectDir, explicitParams = {} } = {}) {
  const resolvedParams = {};
  const problems = [];

  for (const [key, spec] of Object.entries(kit.params ?? {})) {
    const qualified = `${kit.name}.${key}`;
    let value;
    if (qualified in explicitParams) {
      value = explicitParams[qualified];
    } else if (key in explicitParams) {
      value = explicitParams[key];
    } else if (spec.detectFrom && projectDir) {
      value = detectParamFromProject(spec.detectFrom, projectDir);
    }
    if ((value === undefined || value === null) && spec.default !== undefined) {
      value = spec.default;
    }
    if (value === undefined || value === null || value === '') {
      const hint = spec.detectFrom ? ` (not found via ${spec.detectFrom})` : '';
      problems.push(`kit "${kit.name}": missing required parameter "${key}"${hint}; pass --param ${kit.name}.${key}=<value>`);
      continue;
    }
    const strVal = String(value);
    if (spec.pattern) {
      const re = new RegExp(spec.pattern);
      if (!re.test(strVal)) {
        problems.push(`kit "${kit.name}": parameter "${key}" value ${JSON.stringify(strVal)} does not match pattern ${spec.pattern}`);
        continue;
      }
    }
    resolvedParams[key] = strVal;
  }

  if (problems.length > 0) throw new ManifestError(problems);

  const resolvedKit = { ...kit };
  for (const section of SUBSTITUTABLE_SECTIONS) {
    if (resolvedKit[section] !== undefined) {
      resolvedKit[section] = substituteParams(resolvedKit[section], resolvedParams);
    }
  }

  // Post-substitution fail-closed checks
  const postProblems = [];
  for (const section of SUBSTITUTABLE_SECTIONS) {
    if (resolvedKit[section] === undefined) continue;
    for (const leftover of collectParamRefs(resolvedKit[section])) {
      postProblems.push(`kit "${kit.name}": unresolved placeholder "\${param:${leftover}}" in ${section}`);
    }
  }
  for (const [where, sidecar] of [['sidecar', resolvedKit.sidecar], ['versionSidecar.sidecar', resolvedKit.versionSidecar?.sidecar]]) {
    if (sidecar) postProblems.push(...validateSidecar(sidecar, where).map((p) => `kit "${kit.name}": resolved ${p}`));
  }
  for (const [i, d] of (resolvedKit.egress ?? []).entries()) {
    if (!DOMAIN_RE.test(d)) {
      postProblems.push(`kit "${kit.name}": resolved egress[${i}] ${JSON.stringify(d)} is not a valid lower-case hostname`);
    }
  }
  for (const [i, secret] of (resolvedKit.secrets ?? []).entries()) {
    postProblems.push(...validateSecretSemantic(secret, i).map((p) => `kit "${kit.name}": ${p}`));
  }
  if (Array.isArray(resolvedKit.addons) && resolvedKit.addons.length > 0) {
    for (const p of validateManifest({ addons: resolvedKit.addons })) {
      postProblems.push(`kit "${kit.name}": ${p}`);
    }
  }
  if (postProblems.length > 0) throw new ManifestError(postProblems);

  const { versionSidecar, ...selected } = resolvedKit;
  if (versionSidecar && majorMinor(resolvedParams[versionSidecar.param]) !== majorMinor(versionSidecar.unlessMinorOf)) {
    selected.extraSidecars = [versionSidecar.sidecar];
    selected.devEnv = { ...selected.devEnv, ...versionSidecar.devEnv };
  }

  return { kit: selected, resolvedParams };
}

function expandSecretAuth(secret) {
  const { auth, name } = secret;
  if (auth.type === 'bearer') {
    return { type: 'bearer', tokenEnv: name };
  }
  if (auth.type === 'basic') {
    return { type: 'basic', username: auth.username, passwordEnv: name };
  }
  if (auth.type === 'header') {
    return { type: 'header', header: auth.header, tokenEnv: name };
  }
  throw new ManifestError([`unsupported secret auth type: ${JSON.stringify(auth?.type)}`]);
}

/**
 * Expand a Kit's unified `secrets[]` declarations into:
 * - `injectRoutes` for egress-proxy.json
 * - `egressProxyEnv` for egress-proxy Compose service only (host env expansion)
 * - `devEnv` (`proxy-managed` placeholder + optional `baseUrlEnv`)
 * - `gatewayEnv` (subset of `devEnv` referenced by the Kit's stdio MCP `env`)
 *
 * Intentionally does NOT add `secrets[].upstream` to `allowDomains`: the `:8080`
 * inject listener dials `upstream` directly without opening `:3128` CONNECT.
 */
export function expandKitSecrets(kit) {
  const injectRoutes = [];
  const egressProxyEnv = {};
  const devEnv = {};
  const gatewayEnv = {};

  const assignDevEnv = (key, value) => {
    if (key in devEnv && devEnv[key] !== value) {
      throw new ManifestError([
        `kit "${kit.name ?? 'unknown'}": conflicting secrets[] devEnv "${key}" (${JSON.stringify(value)} vs ${JSON.stringify(devEnv[key])})`,
      ]);
    }
    devEnv[key] = value;
  };

  for (const s of kit.secrets ?? []) {
    injectRoutes.push({
      id: s.routeId,
      upstream: s.upstream,
      ...(s.allowedPathRegex ? { allowedPathRegex: s.allowedPathRegex } : {}),
      auth: expandSecretAuth(s),
    });
    egressProxyEnv[s.name] = `\${${s.name}:-}`;
    assignDevEnv(s.name, 'proxy-managed');
    if (s.baseUrlEnv) {
      assignDevEnv(s.baseUrlEnv, `http://egress-proxy:8080/${s.routeId}`);
    }
  }

  for (const ext of kit.addons ?? []) {
    if (ext.kind !== 'mcp' || !Array.isArray(ext.env)) continue;
    for (const envName of ext.env) {
      if (envName in devEnv) {
        gatewayEnv[envName] = devEnv[envName];
      }
    }
  }

  return { injectRoutes, egressProxyEnv, devEnv, gatewayEnv };
}

/**
 * Merge Base + Variant + resolved Kits + project Extension Manifest into a
 * normalized Compose/devcontainer assembly plan.
 * Fails closed on any collision (duplicate kit, incompatible requiresVariant,
 * sidecar service, injectRoute ID, conflicting devEnv key, loginVolume,
 * skill name, or MCP server name).
 */
export function mergeAssembly({
  toolchain,
  toolchainUser = 'node',
  devImage,
  egressProxyImage,
  mcpGatewayImage,
  addonBuilderImage,
  githubRepo,
  patEnvVar = PAT_ENV,
  addonsPatEnvVar = ADDONS_PAT_ENV,
  baseManifest = { addons: [], egress: [] },
  toolchainManifest = { addons: [], egress: [] },
  baseEgress,
  toolchainEgress,
  kits = [],
  projectManifest = { addons: [] },
  activeAgents = DEFAULT_AGENT_KITS,
}) {
  const problems = [];
  const seenKits = new Set();
  const sidecarOwners = new Map();
  const routeOwners = new Map();
  const devEnvOwners = new Map();
  const volumeOwners = new Map();
  const volumePathOwners = new Map();

  const sidecars = [];
  const injectRoutes = [];
  const egressProxyEnv = {};
  const kitDevEnv = {};
  const kitImages = [];
  const loginVolumes = [];
  const kitEgress = [];

  // Base GitHub secret-injection route (ADR-0006, INV-4: strict owner/repo validation + regex escaping)
  if (githubRepo) {
    if (typeof githubRepo !== 'string' || !GITHUB_REPO_RE.test(githubRepo)) {
      problems.push(`invalid githubRepo ${JSON.stringify(githubRepo)} (expected <owner>/<repo>)`);
    } else {
      const escapedRepo = escapeRegexLiteral(githubRepo);
      injectRoutes.push({
        id: 'github',
        upstream: 'https://github.com',
        allowedPathRegex: `^/${escapedRepo}(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$`,
        auth: {
          type: 'basic',
          username: 'x-access-token',
          passwordEnv: PAT_ENV,
        },
      });
      routeOwners.set('github', 'base');
      egressProxyEnv[PAT_ENV] = `\${${patEnvVar}:-}`;
    }
  }

  // Core dev environment keys (Kits cannot overwrite these with conflicting values)
  const coreDevEnv = {
    HTTPS_PROXY: 'http://egress-proxy:3128',
    HTTP_PROXY: 'http://egress-proxy:3128',
    [PAT_ENV]: 'proxy-managed',
  };
  for (const [k, v] of Object.entries(coreDevEnv)) {
    devEnvOwners.set(k, { owner: 'base', value: v });
  }

  function recordDevEnv(kitName, k, v) {
    if (k === 'NO_PROXY') {
      problems.push(`kit "${kitName}": devEnv cannot override managed key "NO_PROXY"`);
      return;
    }
    if (devEnvOwners.has(k)) {
      const prev = devEnvOwners.get(k);
      if (prev.value !== v) {
        problems.push(`kit "${kitName}": conflicting devEnv "${k}" (${JSON.stringify(v)} vs ${JSON.stringify(prev.value)} from ${prev.owner})`);
      }
    } else {
      devEnvOwners.set(k, { owner: `kit "${kitName}"`, value: v });
      kitDevEnv[k] = v;
    }
  }

  for (const kit of kits) {
    if (seenKits.has(kit.name)) {
      problems.push(`duplicate kit "${kit.name}" in selection`);
      continue;
    }
    seenKits.add(kit.name);

    // requiresToolchain check (fail closed)
    if (Array.isArray(kit.requiresToolchain) && kit.requiresToolchain.length > 0 && !kit.requiresToolchain.includes(toolchain)) {
      problems.push(`kit "${kit.name}": requires toolchain ${kit.requiresToolchain.join(' or ')}, got "${toolchain}"`);
    }

    // Ordered Kit Image tracking
    if (kit.image) {
      kitImages.push({
        name: kit.name,
        type: kit.type,
        image: kit.image,
        ...(kit.policyPath ? { policyPath: kit.policyPath } : {}),
      });
    }

    // Sidecar
    for (const sidecar of [kit.sidecar, ...(kit.extraSidecars ?? [])].filter(Boolean)) {
      const svc = sidecar.service;
      if (RESERVED_SERVICES.has(svc)) {
        problems.push(`kit "${kit.name}": sidecar service "${svc}" collides with reserved core service`);
      } else if (sidecarOwners.has(svc)) {
        problems.push(`kit "${kit.name}": duplicate sidecar service "${svc}" (already declared by kit "${sidecarOwners.get(svc)}")`);
      } else {
        sidecarOwners.set(svc, kit.name);
        sidecars.push({
          ...sidecar,
          // A sidecar inside dev's network namespace has no networks of its own, and must follow dev's restarts.
          ...(sidecar.network_mode === 'service:dev'
            ? { depends_on: { dev: { condition: 'service_started', restart: true } } }
            : { networks: ['internal-net'] }),
          cap_drop: sidecar.cap_drop ?? ['ALL'],
          security_opt: sidecar.security_opt ?? ['no-new-privileges:true'],
        });
      }
    }

    // Unified secrets[] expansion (injectRoutes + egressProxyEnv + devEnv; never widens allowDomains)
    if (Array.isArray(kit.secrets) && kit.secrets.length > 0) {
      const expanded = expandKitSecrets(kit);
      for (const route of expanded.injectRoutes) {
        if (routeOwners.has(route.id)) {
          problems.push(`kit "${kit.name}": duplicate injectRoute id "${route.id}" (already declared by ${routeOwners.get(route.id)})`);
        } else {
          routeOwners.set(route.id, `kit "${kit.name}"`);
          injectRoutes.push(route);
        }
      }
      for (const [envVar, expr] of Object.entries(expanded.egressProxyEnv)) {
        if (!(envVar in egressProxyEnv)) {
          egressProxyEnv[envVar] = expr;
        }
      }
      for (const [k, v] of Object.entries(expanded.devEnv)) {
        recordDevEnv(kit.name, k, v);
      }
    }

    // devEnv
    for (const [k, v] of Object.entries(kit.devEnv ?? {})) {
      recordDevEnv(kit.name, k, v);
    }

    // loginVolume (target resolved under /home/<toolchainUser>/<target>)
    if (kit.loginVolume) {
      const volName = kit.loginVolume.name;
      const containerPath = `/home/${toolchainUser}/${kit.loginVolume.target}`;
      if (volumeOwners.has(volName)) {
        problems.push(`kit "${kit.name}": duplicate loginVolume "${volName}" (already declared by kit "${volumeOwners.get(volName)}")`);
      } else if (volumePathOwners.has(containerPath)) {
        problems.push(`kit "${kit.name}": duplicate loginVolume containerPath "${containerPath}" (already declared by kit "${volumePathOwners.get(containerPath)}")`);
      } else {
        volumeOwners.set(volName, kit.name);
        volumePathOwners.set(containerPath, kit.name);
        loginVolumes.push({ name: volName, containerPath });
      }
    }

    // Egress (explicit domains only; secrets[].upstream is never added)
    for (const d of kit.egress ?? []) kitEgress.push(d);
  }

  // INV-3 guard: neither devEnv nor any sidecar.environment may contain Compose host-env
  // expansions (${...}); real host secrets live exclusively in egress-proxy.
  for (const [k, v] of Object.entries(kitDevEnv)) {
    if (/\$\{/.test(v)) {
      problems.push(`INV-3 violation: devEnv "${k}" must not use host env expansion (${JSON.stringify(v)}); use a placeholder like "proxy-managed"`);
    }
  }
  for (const sc of sidecars) {
    for (const [k, v] of Object.entries(sc.environment ?? {})) {
      if (/\$\{/.test(v)) {
        problems.push(`INV-3 violation: sidecar "${sc.service}" environment "${k}" must not use host env expansion (${JSON.stringify(v)})`);
      }
    }
  }

  // Merge Agent Add-ons across Base + Toolchain + Kits + Project via mergeLayers
  // (checks duplicate skills & MCP server names across all layers).
  const kitAddonLayers = kits
    .filter((k) => Array.isArray(k.addons) && k.addons.length > 0)
    .map((k) => ({ label: `kit:${k.name}`, manifest: { addons: k.addons } }));
  const addonLayers = [
    { label: 'base:core/base/addons.json', manifest: { addons: baseManifest.addons ?? [], egress: baseEgress ?? baseManifest.egress ?? [] } },
    { label: `toolchain:catalog/toolchains/${toolchain}/addons.json`, manifest: { addons: toolchainManifest.addons ?? [], egress: toolchainEgress ?? toolchainManifest.egress ?? [] } },
    ...kitAddonLayers,
    { label: 'project:.devcontainer/addons.json', manifest: projectManifest },
  ];
  let mergedAddons;
  try {
    mergedAddons = mergeLayers(addonLayers);
  } catch (err) {
    if (err instanceof ManifestError) {
      problems.push(...err.problems);
    } else {
      throw err;
    }
  }

  if (problems.length > 0) throw new ManifestError(problems);

  const hasGateway = hasStdioMcp(mergedAddons.addons);
  const hasPrivateAddons = mergedAddons.addons.some((e) => e.private === true);
  // Sidecars sharing dev's namespace are reached on localhost and have no host name of their own.
  const sidecarNames = sidecars.filter((s) => !s.network_mode).map((s) => s.service);
  const noProxyHosts = ['localhost', '127.0.0.1', 'egress-proxy', ...(hasGateway ? ['mcp-gateway'] : []), ...sidecarNames];
  const gatewayNoProxyHosts = ['localhost', '127.0.0.1', 'egress-proxy', ...sidecarNames];

  // Forward non-secret Kit devEnv keys (placeholders like "proxy-managed" or internal sidecar/proxy
  // URLs, already INV-3 validated above) that stdio MCP servers explicitly declare in `env`.
  const gatewayEnvEntries = [];
  for (const ext of mergedAddons.addons) {
    if (ext.kind !== 'mcp' || !Array.isArray(ext.env)) continue;
    for (const envName of ext.env) {
      if (envName in kitDevEnv) {
        gatewayEnvEntries.push([envName, kitDevEnv[envName]]);
      }
    }
  }
  const gatewayEnv = Object.fromEntries(
    gatewayEnvEntries.sort(([a], [b]) => a.localeCompare(b)),
  );

  const devEnv = {
    HTTPS_PROXY: 'http://egress-proxy:3128',
    HTTP_PROXY: 'http://egress-proxy:3128',
    NO_PROXY: noProxyHosts.join(','),
    [PAT_ENV]: 'proxy-managed',
    GIT_AUTHOR_NAME: '${GIT_AUTHOR_NAME:-}',
    GIT_AUTHOR_EMAIL: '${GIT_AUTHOR_EMAIL:-}',
    GIT_COMMITTER_NAME: '${GIT_AUTHOR_NAME:-}',
    GIT_COMMITTER_EMAIL: '${GIT_AUTHOR_EMAIL:-}',
    ...Object.fromEntries(Object.entries(kitDevEnv).sort(([a], [b]) => a.localeCompare(b))),
  };

  const resolvedBaseEgress = baseEgress ?? baseManifest.egress ?? [];
  const resolvedToolchainEgress = toolchainEgress ?? toolchainManifest.egress ?? [];
  const allowDomains = [...new Set([...resolvedBaseEgress, ...resolvedToolchainEgress, ...kitEgress, ...mergedAddons.egress])];

  return {
    toolchain,
    toolchainUser,
    devImage,
    egressProxyImage,
    mcpGatewayImage,
    addonBuilderImage,
    patEnvVar,
    addonsPatEnvVar,
    activeAgents: [...activeAgents],
    kitImages,
    sidecars,
    injectRoutes,
    egressProxyEnv,
    devEnv,
    loginVolumes,
    allowDomains,
    hasGateway,
    hasPrivateAddons,
    gatewayNoProxy: gatewayNoProxyHosts.join(','),
    gatewayEnv,
    kitAddonLayers,
    mergedAddons,
  };
}
