// Pure rendering of a Consuming Project's generated `.devcontainer/` files from its manifest,
// its lockfile and the inputs detected from the project. Reads nothing from the project or the
// catalogue and writes nothing, so the same arguments always give the same text.
import {
  DEFAULT_MCP_GATEWAY_URL,
  describeEntry,
  ManifestError,
  renderMcpGatewayConfig,
  secretDeclarers,
} from './addons/index.mjs';
import { renderComposeYaml, renderDevcontainerJson } from './compose-render.mjs';
import { renderDevDockerfile, renderSidecarFiles } from './dockerfile-render.mjs';
import { DEFAULT_AGENT_KITS, mergeAssembly, resolveKitParams } from './kit-loader.mjs';
import { inputHash } from './lockfile.mjs';
import { ADDONS_PAT_ENV, createdFromHash, PAT_ENV, sha256 } from './manifests.mjs';
import { neededLocks } from './npm-lock.mjs';

const json = (doc) => `${JSON.stringify(doc, null, 2)}\n`;

/** A `kits[]` item as an object: a string is an untagged Kit. */
export const kitItem = (item) => (typeof item === 'string' ? { name: item } : item);

/** The names of the Kits to assemble, in assembly order: the default Agent Kits when no Agent Kit is listed, then `kits[]`. */
export function kitNames(manifest) {
  const listed = (manifest.kits ?? []).map((i) => kitItem(i).name);
  const hasAgent = listed.some((name) => DEFAULT_AGENT_KITS.includes(name));
  return [...new Set([...(hasAgent ? [] : DEFAULT_AGENT_KITS), ...listed])];
}

/**
 * The Kits to assemble: the manifest's `kits[]` collapsed by name (one Kit may be listed once
 * per Preset tag and once untagged).
 * @returns {Map<string, Record<string, string>>} name -> its `params`, in assembly order
 */
export function selectKits(manifest) {
  const items = (manifest.kits ?? []).map(kitItem);
  const selected = new Map(kitNames(manifest).map((name) => [name, {}]));
  const problems = [];
  for (const { name, params = {} } of items) {
    const merged = selected.get(name);
    for (const [key, value] of Object.entries(params)) {
      if (key in merged && merged[key] !== value) {
        problems.push(`kit "${name}": conflicting params "${key}" (${JSON.stringify(merged[key])} vs ${JSON.stringify(value)}); give every kits[] entry of this Kit the same value`);
      }
      merged[key] = value;
    }
  }
  if (problems.length) throw new ManifestError(problems);
  return selected;
}

/** The params in `chosen` that the Kit does not declare, one problem each. */
export const unknownParams = (name, chosen, definition) => Object.keys(chosen)
  .filter((key) => !Object.hasOwn(definition.params ?? {}, key))
  .map((key) => `kit "${name}" has no parameter "${key}"`);

/** One problem per add-on of the project whose `requiresKit` names a Kit it does not have. */
export function requiredKitProblems(manifest) {
  const names = kitNames(manifest);
  return manifest.addons.flatMap((e, i) => (e.requiresKit && !names.includes(e.requiresKit)
    ? [`${describeEntry(e, i)} needs Kit "${e.requiresKit}", which is not selected: add it to "kits", or remove the entry`]
    : []));
}

/**
 * `remoteEnv`: one `${localEnv:HOST}` reference per declared Secret that no compose service
 * already handles. A Secret the Egress Proxy injects stays out of `dev` (INV-3).
 */
function remoteEnvFor(plan, declared, hostEnv) {
  const proxyHostVars = new Set([PAT_ENV, plan.patEnvVar]);
  for (const name of Object.keys(plan.egressProxyEnv)) {
    if (name !== PAT_ENV) proxyHostVars.add(hostEnv[name] ?? name);
  }
  const problems = [];
  const lines = [];
  for (const name of [...declared].sort()) {
    if (name in plan.devEnv || name in plan.egressProxyEnv) continue;
    const host = hostEnv[name] ?? name;
    if (proxyHostVars.has(host)) {
      problems.push(`INV-3 violation: Secret ${name} would pass the host variable ${host} into dev, but that variable belongs to the Egress Proxy`);
    }
    lines.push([name, `\${localEnv:${host}}`]);
  }
  if (problems.length) throw new ManifestError(problems);
  return Object.fromEntries(lines);
}

/**
 * The add-ons PAT reaches the image build only: its host variable is not the repository PAT's,
 * and no generated line passes it into dev, the Egress Proxy or a sidecar (INV-3).
 */
function addonsPatProblems(plan) {
  const name = plan.addonsPatEnvVar;
  if (name === plan.patEnvVar) {
    return [`"addonsPatEnvVar" and "patEnvVar" both name ${name}: the add-ons PAT and the repository PAT must differ`];
  }
  const reference = new RegExp(`\\$\\{(localEnv:)?${name}(?![A-Za-z0-9_])`);
  const targets = {
    dev: [plan.devEnv, plan.remoteEnv],
    'egress-proxy': [plan.egressProxyEnv],
    'mcp-gateway': [plan.gatewayEnv],
  };
  return Object.entries(targets).flatMap(([target, envs]) => envs
    .flatMap((env) => Object.entries(env ?? {}))
    .filter(([, value]) => reference.test(value))
    .map(([variable]) => `INV-3 violation: ${variable} would pass the host variable ${name} into ${target}, but it holds the add-ons PAT, which only the image build receives`));
}

/**
 * The assembly plan of a manifest, its lockfile's definitions and the detected inputs.
 * `plan.mcpGatewayImage` is undefined when the lockfile has no pin for it.
 */
export function planProject({ manifest, lock, detected }) {
  if (manifest.toolchain !== lock.toolchain.name) {
    throw new ManifestError([`the lockfile is for Toolchain "${lock.toolchain.name}", not "${manifest.toolchain}"`]);
  }
  const missingKits = requiredKitProblems(manifest);
  if (missingKits.length) throw new ManifestError(missingKits);
  const hostEnv = manifest.hostEnv ?? {};
  if (PAT_ENV in hostEnv) throw new ManifestError([`hostEnv: set "patEnvVar" to rename the host variable of ${PAT_ENV}`]);

  const params = {};
  const kits = [...selectKits(manifest)].map(([name, chosen]) => {
    const definition = lock.kits[name];
    if (!definition) throw new ManifestError([`the lockfile has no definition of kit "${name}"`]);
    const unknown = unknownParams(name, chosen, definition);
    if (unknown.length) throw new ManifestError(unknown);
    const { kit, resolvedParams } = resolveKitParams(definition, {
      explicitParams: { ...detected.params?.[name], ...chosen },
    });
    if (Object.keys(resolvedParams).length) params[name] = resolvedParams;
    return kit;
  });

  const githubRepo = manifest.githubRepo ?? detected.githubRepo ?? null;
  const plan = mergeAssembly({
    toolchain: lock.toolchain.name,
    toolchainUser: lock.toolchain.remoteUser,
    devImage: lock.images.toolchain,
    egressProxyImage: lock.images.egressProxy,
    mcpGatewayImage: lock.images.mcpGateway,
    addonBuilderImage: lock.images.addonBuilder,
    githubRepo,
    patEnvVar: manifest.patEnvVar ?? PAT_ENV,
    addonsPatEnvVar: manifest.addonsPatEnvVar ?? ADDONS_PAT_ENV,
    baseManifest: lock.base,
    toolchainManifest: lock.toolchain.manifest,
    kits,
    projectManifest: manifest,
    activeAgents: kits.filter((k) => k.type === 'agent').map((k) => k.name),
  });

  const declared = [...secretDeclarers(plan.mergedAddons.addons, plan.mergedAddons.secrets).keys()];
  plan.remoteEnv = remoteEnvFor(plan, declared, hostEnv);
  for (const name of Object.keys(plan.egressProxyEnv)) {
    if (name !== PAT_ENV && hostEnv[name]) plan.egressProxyEnv[name] = `\${${hostEnv[name]}:-}`;
  }
  const problems = addonsPatProblems(plan);
  if (problems.length) throw new ManifestError(problems);
  const unusedHostEnv = Object.keys(hostEnv).filter((n) => !declared.includes(n) && !(n in plan.egressProxyEnv));
  return { plan, params, githubRepo, secrets: declared, unusedHostEnv };
}

/**
 * Render every generated file.
 * @param {object} args
 * @param {object} args.manifest parsed, valid `addons.json`
 * @param {object} args.lock `addons.lock.json` data (its `inputHash` is not read)
 * @param {{githubRepo: string|null, params: object}} args.detected from `detectInputs`
 * @returns {{files: Record<string, string|null>, inputHash: string, plan: object, params: object,
 *   githubRepo: string|null, secrets: string[], unusedHostEnv: string[], gatewayServers: string[]}}
 *   `files` maps a project-relative path to its text, or null when the file must not exist
 */
export function renderProject({ manifest, lock, detected }) {
  const planned = planProject({ manifest, lock, detected });
  const { plan } = planned;
  if (plan.hasGateway && !plan.mcpGatewayImage) {
    throw new ManifestError(['the lockfile has no MCP Gateway image, which the stdio MCP servers need']);
  }
  const unlocked = Object.keys(neededLocks(plan)).filter((key) => typeof lock.packages?.[key] !== 'string');
  if (unlocked.length) throw new ManifestError(unlocked.map((key) => `the lockfile has no dependency lock of ${key}`));
  const gateway = plan.hasGateway ? renderMcpGatewayConfig(plan.mergedAddons.addons, lock.packages) : null;
  const egressProxyText = json({ allowDomains: plan.allowDomains, injectRoutes: plan.injectRoutes });
  const gatewayText = gateway && json(gateway);
  plan.configHashes = { 'egress-proxy': sha256(egressProxyText), ...(gatewayText ? { 'mcp-gateway': sha256(gatewayText) } : {}) };
  const files = {
    '.devcontainer/addons.resolved.json': json({
      agents: plan.activeAgents,
      gatewayUrl: lock.gatewayUrl ?? DEFAULT_MCP_GATEWAY_URL,
      // The pinned addon-builder may be older than `requiresKit`, and its schema refuses unknown fields.
      addons: plan.mergedAddons.addons.map(({ layer: _layer, requiresKit: _requiresKit, ...entry }) => entry),
    }),
    '.devcontainer/egress-proxy.json': egressProxyText,
    '.devcontainer/mcp-gateway.json': gatewayText,
    '.devcontainer/Dockerfile': renderDevDockerfile(plan),
    '.devcontainer/docker-compose.yml': renderComposeYaml(plan),
    '.devcontainer/devcontainer.json': renderDevcontainerJson(plan),
    ...Object.fromEntries(Object.entries(renderSidecarFiles(plan, lock.packages)).map(([name, text]) => [`.devcontainer/${name}`, text])),
  };
  // The compose file carries the hash of the files, itself included, so it is rendered again with it.
  plan.createdFrom = createdFromHash(manifest, files);
  files['.devcontainer/docker-compose.yml'] = renderComposeYaml(plan);
  return {
    ...planned,
    files,
    inputHash: inputHash(manifest, detected),
    gatewayServers: gateway ? gateway.servers.map((s) => s.name).sort() : [],
  };
}
