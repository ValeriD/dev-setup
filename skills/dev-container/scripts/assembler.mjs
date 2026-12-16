// Deep module for Kit manifest validation, parameter substitution, multi-Kit
// merge with fail-closed collision detection, and deterministic host-side
// Compose sandbox assembly (ADR-0006, ADR-0007, ADR-0008).
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import {
  compileSchema,
  DEFAULT_MCP_GATEWAY_URL,
  hasStdioMcp,
  ManifestError,
  mergeLayers,
  normalizeWorldReadable,
  renderHostExtensions,
  schema as extensionsSchema,
  validateManifest,
  writeAtomic,
} from '../../../installer/src/index.mjs';

let cachedKitSchema = null;
let cachedValidateKitShape = null;

/** Lazily load kits/kit.schema.json so importing commands.mjs works in minimal test checkouts without kits/. */
export function getKitSchema() {
  if (!cachedKitSchema) {
    cachedKitSchema = JSON.parse(readFileSync(new URL('../../../kits/kit.schema.json', import.meta.url), 'utf8'));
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
const DIGEST_REF = /@sha256:[0-9a-f]{64}$/;
const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const EXACT_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PARAM_PLACEHOLDER_RE = /\$\{param:([a-zA-Z][a-zA-Z0-9_-]*)\}/g;
const RESERVED_SERVICES = new Set(['dev', 'egress-proxy', 'mcp-gateway']);
const SUBSTITUTABLE_SECTIONS = ['sidecar', 'devEnv', 'egress', 'injectRoutes', 'extensions'];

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

/** Validate an injectRoute upstream matches egress-proxy/config.go requirements. */
function validateInjectRouteSemantic(route, idx) {
  const problems = [];
  if (route.id === 'healthz') {
    problems.push(`injectRoutes[${idx}]: reserved route id "healthz" is not allowed`);
  }
  if (typeof route.upstream === 'string' && !hasParamPlaceholder(route.upstream)) {
    let parsed;
    try {
      parsed = new URL(route.upstream);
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
      problems.push(`injectRoutes[${idx}] (${route.id ?? 'unknown'}): upstream ${JSON.stringify(route.upstream)} must be a valid https:// origin without path, query, or userinfo`);
    }
  }
  if (typeof route.allowedPathRegex === 'string' && !hasParamPlaceholder(route.allowedPathRegex)) {
    try {
      new RegExp(route.allowedPathRegex);
    } catch (err) {
      problems.push(`injectRoutes[${idx}] (${route.id ?? 'unknown'}): invalid allowedPathRegex: ${err.message}`);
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
 * Validate a Kit manifest object against kits/kit.schema.json plus security
 * invariants (INV-1, INV-6, reserved service names, param declarations, and
 * Pinned Ref validation on extensions).
 * Returns an array of problem strings (empty when valid).
 */
export function validateKit(kit, label = '') {
  const prefix = (msg) => (label ? `${label}: ${msg}` : msg);
  if (kit === null || typeof kit !== 'object' || Array.isArray(kit)) {
    return [prefix('kit manifest must be a JSON object')];
  }

  const problems = [];
  const validateShape = getKitValidator();
  if (!validateShape(kit)) {
    for (const e of validateShape.errors) {
      problems.push(formatAjvError(e));
    }
  }

  // Sidecar security invariants (INV-1, INV-6, reserved service names)
  if (kit.sidecar && typeof kit.sidecar === 'object') {
    if (RESERVED_SERVICES.has(kit.sidecar.service)) {
      problems.push(`sidecar.service "${kit.sidecar.service}" is a reserved core service name`);
    }
    if (Array.isArray(kit.sidecar.networks)) {
      const badNets = kit.sidecar.networks.filter((n) => n !== 'sandbox-net');
      if (badNets.length > 0) {
        problems.push(`sidecar.networks may only attach to "sandbox-net" (INV-1); disallowed: ${badNets.join(', ')}`);
      }
    }
    if (Array.isArray(kit.sidecar.volumes)) {
      for (const vol of kit.sidecar.volumes) {
        if (typeof vol === 'string' && vol.includes('docker.sock')) {
          problems.push(`sidecar.volumes must never mount docker.sock (INV-6): ${vol}`);
        }
      }
    }
    if (typeof kit.sidecar.image === 'string' && !hasParamPlaceholder(kit.sidecar.image) && !isPinnedSidecarImage(kit.sidecar.image)) {
      problems.push(`sidecar.image ${JSON.stringify(kit.sidecar.image)} must be pinned by digest or concrete non-latest tag`);
    }
  }

  // Egress domain validation (for literal entries without placeholders)
  if (Array.isArray(kit.egress)) {
    kit.egress.forEach((d, i) => {
      if (typeof d === 'string' && !hasParamPlaceholder(d) && !DOMAIN_RE.test(d)) {
        problems.push(`egress[${i}] ${JSON.stringify(d)} must be a valid lower-case hostname`);
      }
    });
  }

  // Inject routes semantic validation
  if (Array.isArray(kit.injectRoutes)) {
    kit.injectRoutes.forEach((route, i) => {
      if (route && typeof route === 'object') {
        problems.push(...validateInjectRouteSemantic(route, i));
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

  // Validate extensions immediately when they contain no param placeholders
  if (Array.isArray(kit.extensions) && kit.extensions.length > 0 && !hasParamPlaceholder(kit.extensions)) {
    for (const p of validateManifest({ extensions: kit.extensions })) {
      problems.push(p);
    }
  }

  return [...new Set(problems)].map(prefix);
}

/**
 * Load and validate a single Kit from `<kitsDir>/<name>/kit.json`.
 * Fails closed with ManifestError on missing file, invalid JSON, name mismatch,
 * or schema/invariant violation.
 */
export function loadKit(repo, name, { kitsDir } = {}) {
  if (typeof name !== 'string' || !KIT_NAME_RE.test(name)) {
    throw new ManifestError([`invalid kit name: ${JSON.stringify(name)}`]);
  }
  const baseDir = kitsDir ?? join(repo, 'kits');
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
  const problems = validateKit(parsed, file);
  if (parsed && typeof parsed === 'object' && parsed.name && parsed.name !== name) {
    problems.push(`${file}: kit.name "${parsed.name}" does not match directory name "${name}"`);
  }
  if (problems.length > 0) throw new ManifestError(problems);
  return parsed;
}

/** Detect a parameter value from a project file (currently supports `package.json:<pkg>`). */
function detectParamFromProject(detectFrom, projectDir) {
  const sep = detectFrom.indexOf(':');
  if (sep <= 0) return null;
  const sourceFile = detectFrom.slice(0, sep);
  const targetKey = detectFrom.slice(sep + 1);
  if (sourceFile !== 'package.json') return null;

  const pkgPath = join(projectDir, 'package.json');
  if (!existsSync(pkgPath)) return null;
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  } catch {
    return null;
  }
  const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
  for (const sec of sections) {
    const raw = pkg?.[sec]?.[targetKey];
    if (typeof raw === 'string') {
      const stripped = raw.trim().replace(/^[~^=v]+/, '');
      if (EXACT_VERSION_RE.test(stripped)) return stripped;
      throw new ManifestError([
        `cannot auto-detect pinned version for "${targetKey}" from package.json: "${raw}" is not a pinned semver (pass --param explicitly)`,
      ]);
    }
  }
  return null;
}

/**
 * Resolve `${param:<key>}` values for a Kit from explicit overrides, `detectFrom`,
 * or defaults; substitute them into `sidecar`, `devEnv`, `egress`, `injectRoutes`,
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
  if (resolvedKit.sidecar?.image && !isPinnedSidecarImage(resolvedKit.sidecar.image)) {
    postProblems.push(`kit "${kit.name}": resolved sidecar.image ${JSON.stringify(resolvedKit.sidecar.image)} must be pinned by digest or concrete non-latest tag`);
  }
  for (const [i, d] of (resolvedKit.egress ?? []).entries()) {
    if (!DOMAIN_RE.test(d)) {
      postProblems.push(`kit "${kit.name}": resolved egress[${i}] ${JSON.stringify(d)} is not a valid lower-case hostname`);
    }
  }
  for (const [i, route] of (resolvedKit.injectRoutes ?? []).entries()) {
    postProblems.push(...validateInjectRouteSemantic(route, i).map((p) => `kit "${kit.name}": ${p}`));
  }
  if (Array.isArray(resolvedKit.extensions) && resolvedKit.extensions.length > 0) {
    for (const p of validateManifest({ extensions: resolvedKit.extensions })) {
      postProblems.push(`kit "${kit.name}": ${p}`);
    }
  }
  if (postProblems.length > 0) throw new ManifestError(postProblems);

  return { kit: resolvedKit, resolvedParams };
}

function injectRouteEnvName(route) {
  if (route.auth?.type === 'bearer') return route.auth.tokenEnv;
  if (route.auth?.type === 'basic') return route.auth.passwordEnv;
  return null;
}

/**
 * Merge Base + Variant + resolved Kits + project Extension Manifest into a
 * normalized Compose/devcontainer assembly plan.
 * Fails closed on any collision (duplicate kit, sidecar service, injectRoute ID,
 * conflicting devEnv key, loginVolume, skill name, or MCP server name).
 */
export function mergeAssembly({
  variant,
  variantUser = 'node',
  devImage,
  egressProxyImage,
  mcpGatewayImage,
  githubRepo,
  patEnvVar = 'DEV_SETUP_GITHUB_PAT',
  baseManifest = { extensions: [], egress: [] },
  variantManifest = { extensions: [], egress: [] },
  baseEgress,
  variantEgress,
  kits = [],
  projectManifest = { extensions: [] },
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
  const devFeatures = [];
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
          passwordEnv: 'DEV_SETUP_GITHUB_PAT',
        },
      });
      routeOwners.set('github', 'base');
      egressProxyEnv.DEV_SETUP_GITHUB_PAT = `\${${patEnvVar}:-}`;
    }
  }

  // Core dev environment keys (Kits cannot overwrite these with conflicting values)
  const coreDevEnv = {
    HTTPS_PROXY: 'http://egress-proxy:3128',
    HTTP_PROXY: 'http://egress-proxy:3128',
    DEV_SETUP_GITHUB_PAT: 'proxy-managed',
  };
  for (const [k, v] of Object.entries(coreDevEnv)) {
    devEnvOwners.set(k, { owner: 'base', value: v });
  }

  for (const kit of kits) {
    if (seenKits.has(kit.name)) {
      problems.push(`duplicate kit "${kit.name}" in selection`);
      continue;
    }
    seenKits.add(kit.name);

    // Sidecar
    if (kit.sidecar) {
      const svc = kit.sidecar.service;
      if (RESERVED_SERVICES.has(svc)) {
        problems.push(`kit "${kit.name}": sidecar service "${svc}" collides with reserved core service`);
      } else if (sidecarOwners.has(svc)) {
        problems.push(`kit "${kit.name}": duplicate sidecar service "${svc}" (already declared by kit "${sidecarOwners.get(svc)}")`);
      } else {
        sidecarOwners.set(svc, kit.name);
        sidecars.push({
          ...kit.sidecar,
          networks: ['sandbox-net'],
          cap_drop: kit.sidecar.cap_drop ?? ['ALL'],
          security_opt: kit.sidecar.security_opt ?? ['no-new-privileges:true'],
        });
      }
    }

    // Inject routes
    for (const route of kit.injectRoutes ?? []) {
      if (routeOwners.has(route.id)) {
        problems.push(`kit "${kit.name}": duplicate injectRoute id "${route.id}" (already declared by ${routeOwners.get(route.id)})`);
      } else {
        routeOwners.set(route.id, `kit "${kit.name}"`);
        injectRoutes.push(route);
        const envVar = injectRouteEnvName(route);
        if (envVar && !(envVar in egressProxyEnv)) {
          egressProxyEnv[envVar] = `\${${envVar}:-}`;
        }
      }
    }

    // devEnv
    for (const [k, v] of Object.entries(kit.devEnv ?? {})) {
      if (k === 'NO_PROXY') {
        problems.push(`kit "${kit.name}": devEnv cannot override managed key "NO_PROXY"`);
        continue;
      }
      if (devEnvOwners.has(k)) {
        const prev = devEnvOwners.get(k);
        if (prev.value !== v) {
          problems.push(`kit "${kit.name}": conflicting devEnv "${k}" (${JSON.stringify(v)} vs ${JSON.stringify(prev.value)} from ${prev.owner})`);
        }
      } else {
        devEnvOwners.set(k, { owner: `kit "${kit.name}"`, value: v });
        kitDevEnv[k] = v;
      }
    }

    // devFeature
    if (kit.devFeature) {
      if (!devFeatures.includes(kit.devFeature)) devFeatures.push(kit.devFeature);
    }

    // loginVolume
    if (kit.loginVolume) {
      const volName = kit.loginVolume.name;
      const containerPath = kit.loginVolume.containerPath.replaceAll('${user}', variantUser);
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

    // Egress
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

  // Merge extensions across Base + Variant + Kits + Project via installer's mergeLayers
  // (checks duplicate skills & MCP server names across all layers).
  const kitExtensionLayers = kits
    .filter((k) => Array.isArray(k.extensions) && k.extensions.length > 0)
    .map((k) => ({ label: `kit:${k.name}`, manifest: { extensions: k.extensions } }));
  const extensionLayers = [
    { label: 'base:extensions/base.json', manifest: { extensions: baseManifest.extensions ?? [], egress: baseEgress ?? baseManifest.egress ?? [] } },
    { label: `variant:variants/${variant}/extensions.json`, manifest: { extensions: variantManifest.extensions ?? [], egress: variantEgress ?? variantManifest.egress ?? [] } },
    ...kitExtensionLayers,
    { label: 'project:.devcontainer/extensions.json', manifest: projectManifest },
  ];
  let mergedExtensions;
  try {
    mergedExtensions = mergeLayers(extensionLayers);
  } catch (err) {
    if (err instanceof ManifestError) {
      problems.push(...err.problems);
    } else {
      throw err;
    }
  }

  if (problems.length > 0) throw new ManifestError(problems);

  const hasGateway = hasStdioMcp(mergedExtensions.extensions);
  const sidecarNames = sidecars.map((s) => s.service);
  const noProxyHosts = ['localhost', '127.0.0.1', 'egress-proxy', ...(hasGateway ? ['mcp-gateway'] : []), ...sidecarNames];
  const gatewayNoProxyHosts = ['localhost', '127.0.0.1', 'egress-proxy', ...sidecarNames];

  // Forward non-secret Kit devEnv keys (placeholders like "proxy-managed" or internal sidecar/proxy
  // URLs, already INV-3 validated above) that stdio MCP servers explicitly declare in `env`.
  const gatewayEnvEntries = [];
  for (const ext of mergedExtensions.extensions) {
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
    DEV_SETUP_GITHUB_PAT: 'proxy-managed',
    GIT_AUTHOR_NAME: '${GIT_AUTHOR_NAME:-}',
    GIT_AUTHOR_EMAIL: '${GIT_AUTHOR_EMAIL:-}',
    GIT_COMMITTER_NAME: '${GIT_AUTHOR_NAME:-}',
    GIT_COMMITTER_EMAIL: '${GIT_AUTHOR_EMAIL:-}',
    ...Object.fromEntries(Object.entries(kitDevEnv).sort(([a], [b]) => a.localeCompare(b))),
  };

  const resolvedBaseEgress = baseEgress ?? baseManifest.egress ?? [];
  const resolvedVariantEgress = variantEgress ?? variantManifest.egress ?? [];
  const allowDomains = [...new Set([...resolvedBaseEgress, ...resolvedVariantEgress, ...kitEgress, ...mergedExtensions.egress])];

  return {
    variant,
    variantUser,
    devImage,
    egressProxyImage,
    mcpGatewayImage,
    activeAgents: [...activeAgents],
    sidecars,
    injectRoutes,
    egressProxyEnv,
    devEnv,
    devFeatures,
    loginVolumes,
    allowDomains,
    hasGateway,
    gatewayNoProxy: gatewayNoProxyHosts.join(','),
    gatewayEnv,
    kitExtensionLayers,
    mergedExtensions,
  };
}

// ---------- Deterministic YAML / JSON rendering ----------

function yamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const s = String(value);
  // Quote strings that YAML parsers might misinterpret as booleans, nulls, numbers, comments, or flow syntax
  if (
    s === '' ||
    /^(true|false|yes|no|on|off|null|~)$/i.test(s) ||
    /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s) ||
    /^[\[\]{}&*!|>'"%@`,?#\s]|[\s:#]$|:\s|\n/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

function renderYamlBlock(obj, indent = 0) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const [key, val] of Object.entries(obj)) {
    if (val === undefined) continue;
    if (val === null) {
      lines.push(`${pad}${key}:`);
    } else if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${pad}${key}: []`);
      } else {
        lines.push(`${pad}${key}:`);
        for (const item of val) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const sub = renderYamlBlock(item, indent + 4);
            lines.push(`${pad}  - ${sub.trimStart()}`);
          } else {
            lines.push(`${pad}  - ${yamlScalar(item)}`);
          }
        }
      }
    } else if (typeof val === 'object') {
      if (Object.keys(val).length === 0) {
        lines.push(`${pad}${key}:`);
      } else {
        lines.push(`${pad}${key}:`);
        lines.push(renderYamlBlock(val, indent + 2));
      }
    } else {
      lines.push(`${pad}${key}: ${yamlScalar(val)}`);
    }
  }
  return lines.join('\n');
}

/** Render deterministic `.devcontainer/docker-compose.yml` from an assembly plan. */
export function renderComposeYaml(plan) {
  const activeAgentSet = new Set(plan.activeAgents);
  const services = {};

  services['egress-proxy'] = {
    image: plan.egressProxyImage,
    read_only: true,
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    networks: ['sandbox-net', 'egress-net'],
    volumes: ['./generated/egress-proxy.json:/etc/egress-proxy/config.json:ro'],
    ...(Object.keys(plan.egressProxyEnv).length > 0 ? { environment: plan.egressProxyEnv } : {}),
  };

  if (plan.hasGateway) {
    services['mcp-gateway'] = {
      image: plan.mcpGatewayImage,
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      networks: ['sandbox-net'],
      depends_on: {
        'egress-proxy': { condition: 'service_healthy' },
      },
      volumes: ['./generated/mcp-gateway.json:/etc/mcp-gateway/config.json:ro'],
      environment: {
        HTTPS_PROXY: 'http://egress-proxy:3128',
        HTTP_PROXY: 'http://egress-proxy:3128',
        NO_PROXY: plan.gatewayNoProxy,
        ...(plan.gatewayEnv ?? {}),
      },
    };
  }

  for (const sc of plan.sidecars) {
    const { service, ...rest } = sc;
    services[service] = rest;
  }

  const devVolumes = [
    '..:/workspace',
    '../.git/hooks:/workspace/.git/hooks:ro',
    '../.git/config:/workspace/.git/config:ro',
    '../.devcontainer:/workspace/.devcontainer:ro',
    '../.vscode:/workspace/.vscode:ro',
    ...(activeAgentSet.has('claude') ? ['./generated/claude:/etc/claude-code:ro'] : []),
    ...(activeAgentSet.has('codex') ? ['./generated/codex:/etc/codex:ro'] : []),
    './generated/marketplaces:/opt/dev-setup/marketplaces:ro',
    './generated/hooks:/opt/dev-setup/hooks:ro',
    './generated/secrets:/etc/dev-setup/secrets:ro',
    ...plan.loginVolumes.map((v) => `${v.name}:${v.containerPath}`),
  ];

  services.dev = {
    image: plan.devImage,
    user: plan.variantUser,
    init: true,
    command: 'sleep infinity',
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    mem_limit: '8g',
    pids_limit: 2048,
    networks: ['sandbox-net'],
    depends_on: {
      'egress-proxy': { condition: 'service_healthy' },
    },
    environment: plan.devEnv,
    volumes: devVolumes,
  };

  const doc = {
    networks: {
      'sandbox-net': { internal: true },
      'egress-net': { internal: false },
    },
    services,
    ...(plan.loginVolumes.length > 0
      ? { volumes: Object.fromEntries(plan.loginVolumes.map((v) => [v.name, null])) }
      : {}),
  };

  const header = [
    '# Generated by dev-container assemble (ADR-0006, ADR-0007, ADR-0008).',
    '# Real secrets live exclusively in egress-proxy (never in dev or sidecars).',
    '',
  ].join('\n');

  return `${header}${renderYamlBlock(doc)}\n`;
}

/** Render deterministic `.devcontainer/devcontainer.json` from an assembly plan. */
export function renderDevcontainerJson(plan) {
  const dc = {
    name: plan.variant,
    dockerComposeFile: 'docker-compose.yml',
    service: 'dev',
    workspaceFolder: '/workspace',
    remoteUser: plan.variantUser,
    shutdownAction: 'stopCompose',
    initializeCommand: 'test -d .git || git init -q; mkdir -p .git/hooks .vscode .devcontainer; touch .git/config',
    ...(plan.devFeatures.length > 0
      ? { features: Object.fromEntries(plan.devFeatures.map((f) => [f, {}])) }
      : {}),
    remoteEnv: {
      GIT_AUTHOR_NAME: '${localEnv:GIT_AUTHOR_NAME}',
      GIT_AUTHOR_EMAIL: '${localEnv:GIT_AUTHOR_EMAIL}',
      GIT_COMMITTER_NAME: '${localEnv:GIT_AUTHOR_NAME}',
      GIT_COMMITTER_EMAIL: '${localEnv:GIT_AUTHOR_EMAIL}',
    },
  };
  return `${JSON.stringify(dc, null, 2)}\n`;
}

// ---------- Local Dev Container Feature staging ----------

function resolveLocalDevFeature(kitName, devFeature, baseKitsDir) {
  if (typeof devFeature !== 'string' || !devFeature) return null;
  const kitDir = resolve(baseKitsDir, kitName);
  const candidate = resolve(kitDir, devFeature);
  if (candidate !== kitDir && !candidate.startsWith(kitDir + sep)) return null;
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) return null;
  if (!existsSync(join(candidate, 'devcontainer-feature.json'))) return null;
  return { kitName, srcDir: candidate, targetRef: `./features/${kitName}` };
}

function syncLocalFeatures(dcDir, localFeatures) {
  const featuresDir = join(dcDir, 'features');
  if (localFeatures.length === 0) {
    if (existsSync(featuresDir)) rmSync(featuresDir, { recursive: true, force: true });
    return [];
  }
  const stageDir = join(dcDir, `.features.tmp-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(stageDir, { recursive: true });
    for (const feat of localFeatures) {
      const dest = join(stageDir, feat.kitName);
      cpSync(feat.srcDir, dest, { recursive: true });
      normalizeWorldReadable(dest);
    }
    if (existsSync(featuresDir)) rmSync(featuresDir, { recursive: true, force: true });
    renameSync(stageDir, featuresDir);
  } catch (err) {
    if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
  return localFeatures.map((f) => `.devcontainer/features/${f.kitName}/devcontainer-feature.json`);
}

// ---------- End-to-end host assembly ----------

/**
 * Assemble a Consuming Project's `.devcontainer/` from Base + Variant + selected Kits +
 * `.devcontainer/extensions.json`. Fails closed before mutating any file if validation,
 * parameter resolution, or collision checks fail.
 */
export function assembleProject({
  repo,
  kitsDir,
  variant,
  projectDir,
  image,
  egressProxyImage,
  mcpGatewayImage,
  githubRepo,
  patEnvVar,
  kits = [],
  agentKits,
  params = {},
  gitBase,
  gatewayUrl = DEFAULT_MCP_GATEWAY_URL,
}) {
  const project = resolve(projectDir);
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new ManifestError([`${project} is not a directory`]);
  }
  if (typeof image !== 'string' || !DIGEST_REF.test(image)) {
    throw new ManifestError([`--image must be digest-pinned (…@sha256:<64 hex>), got ${JSON.stringify(image)}`]);
  }

  const variantDir = join(repo, 'variants', variant);
  if (!existsSync(join(variantDir, 'variant.json'))) {
    throw new ManifestError([`unknown Variant "${variant}"`]);
  }

  // Read Template defaults for egressProxyImage, patEnvVar, githubRepo, and remoteUser when not explicitly passed
  const tplManifestPath = join(repo, 'templates', variant, 'devcontainer-template.json');
  const tplOptions = existsSync(tplManifestPath)
    ? (JSON.parse(readFileSync(tplManifestPath, 'utf8')).options ?? {})
    : {};
  const tplDcPath = join(repo, 'templates', variant, '.devcontainer/devcontainer.json');
  let variantUser = 'node';
  if (existsSync(tplDcPath)) {
    const m = readFileSync(tplDcPath, 'utf8').match(/"remoteUser"\s*:\s*"([^"]+)"/);
    if (m) variantUser = m[1];
  }
  const resolvedProxyImage = egressProxyImage ?? tplOptions.egressProxyImage?.default;
  if (typeof resolvedProxyImage !== 'string' || !DIGEST_REF.test(resolvedProxyImage)) {
    throw new ManifestError([`--egress-proxy-image must be digest-pinned (…@sha256:<64 hex>), got ${JSON.stringify(resolvedProxyImage)}`]);
  }
  const resolvedGatewayImage = mcpGatewayImage ?? tplOptions.mcpGatewayImage?.default;
  if (resolvedGatewayImage !== undefined && (typeof resolvedGatewayImage !== 'string' || !DIGEST_REF.test(resolvedGatewayImage))) {
    throw new ManifestError([`--mcp-gateway-image must be digest-pinned (…@sha256:<64 hex>), got ${JSON.stringify(resolvedGatewayImage)}`]);
  }
  const resolvedPatEnvVar = patEnvVar ?? tplOptions.patEnvVar?.default ?? 'DEV_SETUP_GITHUB_PAT';
  const resolvedGithubRepo = githubRepo ?? tplOptions.githubRepo?.default ?? 'owner/repo';

  // Determine which Kits to load: combine agentKits + optional kits without duplicates.
  // If no agent kit is explicitly named in `kits` and `agentKits` was not explicitly provided,
  // default to DEFAULT_AGENT_KITS (claude, codex).
  const loadedRequested = [];
  const requestedNames = [];
  for (const k of kits) {
    if (!requestedNames.includes(k)) requestedNames.push(k);
  }
  const hasExplicitAgentInKits = requestedNames.some((n) => DEFAULT_AGENT_KITS.includes(n));
  const agentList = agentKits !== undefined
    ? agentKits
    : hasExplicitAgentInKits
      ? []
      : DEFAULT_AGENT_KITS;

  const allKitNames = [];
  for (const name of [...agentList, ...requestedNames]) {
    if (!allKitNames.includes(name)) allKitNames.push(name);
  }

  const baseKitsDir = kitsDir ?? join(repo, 'kits');
  const localFeatures = [];
  const resolvedParamsByKit = {};
  for (const name of allKitNames) {
    const rawKit = loadKit(repo, name, { kitsDir });
    const { kit: resolvedKit, resolvedParams } = resolveKitParams(rawKit, {
      projectDir: project,
      explicitParams: params,
    });
    if (resolvedKit.devFeature) {
      const localFeature = resolveLocalDevFeature(name, resolvedKit.devFeature, baseKitsDir);
      if (localFeature) {
        localFeatures.push(localFeature);
        resolvedKit.devFeature = localFeature.targetRef;
      }
    }
    loadedRequested.push(resolvedKit);
    if (Object.keys(resolvedParams).length > 0) {
      resolvedParamsByKit[name] = resolvedParams;
    }
  }

  const activeAgents = loadedRequested.filter((k) => k.agent).map((k) => k.agent);

  // Read Base, Variant, and Project manifests
  const baseManifestPath = join(repo, 'extensions/base.json');
  const variantManifestPath = join(repo, 'variants', variant, 'extensions.json');
  const projectManifestPath = join(project, '.devcontainer/extensions.json');
  const baseManifest = JSON.parse(readFileSync(baseManifestPath, 'utf8'));
  const variantManifest = JSON.parse(readFileSync(variantManifestPath, 'utf8'));
  const projectManifestExists = existsSync(projectManifestPath);
  const projectManifest = projectManifestExists
    ? JSON.parse(readFileSync(projectManifestPath, 'utf8'))
    : { $schema: extensionsSchema.$id, extensions: [] };

  // Validate project manifest before merging
  const projProblems = validateManifest(projectManifest);
  if (projProblems.length > 0) {
    throw new ManifestError(projProblems.map((p) => `${projectManifestPath}: ${p}`));
  }

  // Merge everything and fail closed BEFORE writing any file
  const plan = mergeAssembly({
    variant,
    variantUser,
    devImage: image,
    egressProxyImage: resolvedProxyImage,
    mcpGatewayImage: resolvedGatewayImage,
    githubRepo: resolvedGithubRepo,
    patEnvVar: resolvedPatEnvVar,
    baseManifest,
    variantManifest,
    kits: loadedRequested,
    projectManifest,
    activeAgents,
  });

  if (plan.hasGateway && (typeof plan.mcpGatewayImage !== 'string' || !DIGEST_REF.test(plan.mcpGatewayImage))) {
    throw new ManifestError([`--mcp-gateway-image must be digest-pinned (…@sha256:<64 hex>) when stdio MCP servers are declared, got ${JSON.stringify(plan.mcpGatewayImage)}`]);
  }

  // Prepare .devcontainer/ and ensure extensions.json exists for renderHostExtensions
  const dcDir = join(project, '.devcontainer');
  mkdirSync(dcDir, { recursive: true });
  if (!projectManifestExists) {
    writeAtomic(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`);
  }

  // Render .devcontainer/generated/ via installer's renderHostExtensions (atomic staging)
  const outDir = join(dcDir, 'generated');
  const hostExt = renderHostExtensions({
    manifests: [baseManifestPath, variantManifestPath, projectManifestPath],
    extraLayers: plan.kitExtensionLayers,
    outDir,
    claudePolicy: join(repo, 'kits/claude/managed-settings.json'),
    codexConfigBase: join(repo, 'kits/codex/config.toml'),
    egressProxyBase: { injectRoutes: plan.injectRoutes },
    agents: plan.activeAgents,
    extraEgress: plan.allowDomains,
    gatewayUrl,
    ...(gitBase ? { gitBase } : {}),
  });

  // Stage local devFeatures into .devcontainer/features/<kit>/ (or clean up stale ones)
  const featureFiles = syncLocalFeatures(dcDir, localFeatures);

  // Atomically write docker-compose.yml and devcontainer.json
  const composePath = join(dcDir, 'docker-compose.yml');
  const devcontainerPath = join(dcDir, 'devcontainer.json');
  writeAtomic(composePath, renderComposeYaml(plan));
  writeAtomic(devcontainerPath, renderDevcontainerJson(plan));

  const files = [
    '.devcontainer/docker-compose.yml',
    '.devcontainer/devcontainer.json',
    '.devcontainer/extensions.json',
    '.devcontainer/generated/egress-proxy.json',
    ...(plan.hasGateway ? ['.devcontainer/generated/mcp-gateway.json'] : []),
    ...featureFiles,
  ];

  return {
    ok: true,
    dir: project,
    variant,
    kits: allKitNames,
    agentKits: plan.activeAgents,
    params: resolvedParamsByKit,
    sidecars: plan.sidecars.map((s) => s.service),
    injectRoutes: plan.injectRoutes.map((r) => r.id),
    devFeatures: plan.devFeatures,
    hasGateway: plan.hasGateway,
    gatewayServers: hostExt.gatewayServers,
    mcp: hostExt.mcp,
    skills: hostExt.skills,
    egress: hostExt.egress,
    secrets: hostExt.secrets,
    files,
  };
}
