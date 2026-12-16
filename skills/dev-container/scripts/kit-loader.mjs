// Kit manifest schema validation, parameter resolution/substitution, and
// multi-Kit assembly merge with fail-closed collision detection (ADR-0006, ADR-0007, ADR-0008).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileSchema,
  hasStdioMcp,
  ManifestError,
  mergeLayers,
  validateManifest,
} from '../../../installer/src/index.mjs';
import { DIGEST_REF } from './registry.mjs';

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
