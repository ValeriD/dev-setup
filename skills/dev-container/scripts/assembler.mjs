// Host-side Compose Dev Container assembly orchestrator (ADR-0006, ADR-0007, ADR-0008, ADR-0009).
// Delegates Kit loading/merging to kit-loader.mjs, Compose/devcontainer rendering
// to compose-render.mjs, and Dockerfile rendering to dockerfile-render.mjs.
// Performs zero host `git` execution: all git-backed Agent Add-ons are fetched and
// rendered at `docker build` time by the `addon-builder` stage.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_MCP_GATEWAY_URL,
  ManifestError,
  renderMcpGatewayConfig,
  schema as addonsSchema,
  secretNames,
  skillName,
  validateManifest,
  writeAtomic,
} from './addons/index.mjs';
import {
  renderComposeYaml,
  renderDevcontainerJson,
} from './compose-render.mjs';
import { renderDevDockerfile, renderSidecarDockerfiles } from './dockerfile-render.mjs';
import {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  expandKitSecrets,
  getKitSchema,
  listKits,
  loadKit,
  mergeAssembly,
  resolveKitParams,
  validateKit,
} from './kit-loader.mjs';
import { PAT_ENV } from './manifests.mjs';
import { DIGEST_REF } from './registry.mjs';

export {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  expandKitSecrets,
  getKitSchema,
  listKits,
  loadKit,
  mergeAssembly,
  renderComposeYaml,
  renderDevDockerfile,
  renderDevcontainerJson,
  renderSidecarDockerfiles,
  resolveKitParams,
  validateKit,
};

const ZERO_DIGEST_RE = /@sha256:0{64}$/;

function requireDigestRef(value, flagName, suffix = '') {
  if (typeof value !== 'string' || !DIGEST_REF.test(value) || ZERO_DIGEST_RE.test(value)) {
    throw new ManifestError([`${flagName} must be digest-pinned (…@sha256:<64 hex>, non-zero)${suffix}, got ${JSON.stringify(value)}`]);
  }
  return value;
}

/**
 * Assemble a Consuming Project's `.devcontainer/` from Base + Toolchain + selected Kits +
 * `.devcontainer/addons.json`. Fails closed before mutating any file if validation,
 * parameter resolution, or collision checks fail. Never invokes `git` on the host.
 */
export function assembleProject({
  repo,
  kitsDir,
  toolchain,
  projectDir,
  image,
  egressProxyImage,
  mcpGatewayImage,
  addonBuilderImage,
  githubRepo,
  patEnvVar,
  kits = [],
  params = {},
  gatewayUrl = DEFAULT_MCP_GATEWAY_URL,
  resolveImage,
}) {
  const project = resolve(projectDir);
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new ManifestError([`${project} is not a directory`]);
  }
  requireDigestRef(image, '--image');

  const toolchainDir = join(repo, 'catalog/toolchains', toolchain);
  if (!existsSync(join(toolchainDir, 'toolchain.json'))) {
    throw new ManifestError([`unknown Toolchain "${toolchain}"`]);
  }

  // Resolve defaults for core images (core/images.json) and toolchain remoteUser when not explicitly passed.
  const coreImagesPath = join(repo, 'core/images.json');
  const coreImages = existsSync(coreImagesPath)
    ? JSON.parse(readFileSync(coreImagesPath, 'utf8'))
    : {};
  const toolchainDcPath = join(toolchainDir, 'devcontainer.json');
  let toolchainUser = 'node';
  if (existsSync(toolchainDcPath)) {
    const m = readFileSync(toolchainDcPath, 'utf8').match(/"remoteUser"\s*:\s*"([^"]+)"/);
    if (m) toolchainUser = m[1];
  }
  const resolveCatalogImage = (ref, flagName, suffix = '') => {
    if (typeof ref === 'string' && !DIGEST_REF.test(ref) && typeof resolveImage === 'function') {
      const r = resolveImage(ref);
      if (!r || (typeof r === 'object' && !r.ok)) {
        throw new ManifestError([`${flagName}: failed to resolve/verify ${JSON.stringify(ref)}: ${r?.error ?? 'unknown error'}`]);
      }
      return requireDigestRef(typeof r === 'string' ? r : r.image, flagName, suffix);
    }
    return requireDigestRef(ref, flagName, suffix);
  };

  const resolvedProxyImage = egressProxyImage !== undefined
    ? requireDigestRef(egressProxyImage, '--egress-proxy-image')
    : resolveCatalogImage(coreImages.egressProxy, '--egress-proxy-image');
  const resolvedGatewayImage = mcpGatewayImage !== undefined
    ? requireDigestRef(mcpGatewayImage, '--mcp-gateway-image')
    : coreImages.mcpGateway;
  const resolvedAddonBuilderImage = addonBuilderImage !== undefined
    ? requireDigestRef(addonBuilderImage, '--addon-builder-image')
    : resolveCatalogImage(coreImages.addonBuilder, '--addon-builder-image');
  const resolvedPatEnvVar = patEnvVar ?? PAT_ENV;
  const resolvedGithubRepo = githubRepo ?? 'owner/repo';

  // Determine which Kits to load: unified `--kits` selection.
  // If no Agent Kit is explicitly named in `kits`, default to DEFAULT_AGENT_KITS (claude, codex).
  const loadedRequested = [];
  const requestedNames = [];
  for (const k of kits) {
    if (!requestedNames.includes(k)) requestedNames.push(k);
  }
  const hasExplicitAgentInKits = requestedNames.some((n) => DEFAULT_AGENT_KITS.includes(n));
  const allKitNames = [];
  for (const name of [...(hasExplicitAgentInKits ? [] : DEFAULT_AGENT_KITS), ...requestedNames]) {
    if (!allKitNames.includes(name)) allKitNames.push(name);
  }

  const resolvedParamsByKit = {};
  for (const name of allKitNames) {
    const rawKit = loadKit(repo, name, { kitsDir });
    const { kit: resolvedKit, resolvedParams } = resolveKitParams(rawKit, {
      projectDir: project,
      explicitParams: params,
    });
    loadedRequested.push(resolvedKit);
    if (Object.keys(resolvedParams).length > 0) {
      resolvedParamsByKit[name] = resolvedParams;
    }
  }

  const activeAgents = loadedRequested.filter((k) => k.type === 'agent').map((k) => k.name);

  // Read Base, Toolchain, and Project Add-on Manifests
  const baseManifestPath = join(repo, 'core/base/addons.json');
  const toolchainManifestPath = join(repo, 'catalog/toolchains', toolchain, 'addons.json');
  const projectManifestPath = join(project, '.devcontainer/addons.json');
  const baseManifest = JSON.parse(readFileSync(baseManifestPath, 'utf8'));
  const toolchainManifest = JSON.parse(readFileSync(toolchainManifestPath, 'utf8'));
  const projectManifestExists = existsSync(projectManifestPath);
  const projectManifest = projectManifestExists
    ? JSON.parse(readFileSync(projectManifestPath, 'utf8'))
    : { $schema: addonsSchema.$id, addons: [] };

  // Validate project manifest before merging
  const projProblems = validateManifest(projectManifest);
  if (projProblems.length > 0) {
    throw new ManifestError(projProblems.map((p) => `${projectManifestPath}: ${p}`));
  }

  // Merge everything and fail closed BEFORE writing any file
  const plan = mergeAssembly({
    toolchain,
    toolchainUser,
    devImage: image,
    egressProxyImage: resolvedProxyImage,
    mcpGatewayImage: resolvedGatewayImage,
    addonBuilderImage: resolvedAddonBuilderImage,
    githubRepo: resolvedGithubRepo,
    patEnvVar: resolvedPatEnvVar,
    baseManifest,
    toolchainManifest,
    kits: loadedRequested,
    projectManifest,
    activeAgents,
  });

  if (plan.hasGateway) {
    plan.mcpGatewayImage = mcpGatewayImage !== undefined
      ? requireDigestRef(plan.mcpGatewayImage, '--mcp-gateway-image', ' when stdio MCP servers are declared')
      : resolveCatalogImage(plan.mcpGatewayImage, '--mcp-gateway-image', ' when stdio MCP servers are declared');
  }
  for (const kitImg of plan.kitImages) {
    kitImg.image = resolveCatalogImage(kitImg.image, `kit "${kitImg.name}" image`);
  }

  // Prepare .devcontainer/ and atomically write declarative ADR-0009 files
  const dcDir = join(project, '.devcontainer');
  mkdirSync(dcDir, { recursive: true });
  if (!projectManifestExists) {
    writeAtomic(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`);
  }

  const resolvedAddonsDoc = {
    agents: plan.activeAgents,
    gatewayUrl,
    addons: plan.mergedAddons.addons.map(({ layer: _layer, ...entry }) => entry),
  };
  writeAtomic(join(dcDir, 'addons.resolved.json'), `${JSON.stringify(resolvedAddonsDoc, null, 2)}\n`);

  const egressProxyDoc = {
    allowDomains: plan.allowDomains,
    injectRoutes: plan.injectRoutes,
  };
  writeAtomic(join(dcDir, 'egress-proxy.json'), `${JSON.stringify(egressProxyDoc, null, 2)}\n`);

  const mcpGatewayPath = join(dcDir, 'mcp-gateway.json');
  const gatewayServers = [];
  if (plan.hasGateway) {
    const gatewayCfg = renderMcpGatewayConfig(plan.mergedAddons.addons);
    gatewayServers.push(...gatewayCfg.servers.map((s) => s.name).sort());
    writeAtomic(mcpGatewayPath, `${JSON.stringify(gatewayCfg, null, 2)}\n`);
  } else if (existsSync(mcpGatewayPath)) {
    rmSync(mcpGatewayPath, { force: true });
  }

  writeAtomic(join(dcDir, 'Dockerfile'), renderDevDockerfile(plan));
  writeAtomic(join(dcDir, 'docker-compose.yml'), renderComposeYaml(plan));
  writeAtomic(join(dcDir, 'devcontainer.json'), renderDevcontainerJson(plan));
  const sidecarDockerfiles = renderSidecarDockerfiles(plan);
  for (const [name, content] of Object.entries(sidecarDockerfiles)) {
    writeAtomic(join(dcDir, name), content);
  }
  for (const name of readdirSync(dcDir)) {
    if (/^sidecar-[a-z0-9_-]+\.Dockerfile$/.test(name) && !(name in sidecarDockerfiles)) rmSync(join(dcDir, name), { force: true });
  }

  // Remove any legacy `.devcontainer/generated/` or `.devcontainer/features/` directories
  for (const legacy of ['generated', 'features']) {
    const legacyPath = join(dcDir, legacy);
    if (existsSync(legacyPath)) {
      rmSync(legacyPath, { recursive: true, force: true });
    }
  }

  const files = [
    '.devcontainer/Dockerfile',
    '.devcontainer/docker-compose.yml',
    '.devcontainer/devcontainer.json',
    '.devcontainer/addons.json',
    '.devcontainer/addons.resolved.json',
    '.devcontainer/egress-proxy.json',
    ...(plan.hasGateway ? ['.devcontainer/mcp-gateway.json'] : []),
    ...Object.keys(sidecarDockerfiles).map((name) => `.devcontainer/${name}`),
  ];

  const mcp = plan.mergedAddons.addons
    .filter((e) => e.kind === 'mcp' || e.kind === 'mcp-remote')
    .map((e) => e.name);
  const skills = plan.mergedAddons.addons
    .filter((e) => e.kind === 'skill')
    .map((e) => skillName(e));
  const secrets = secretNames(plan.mergedAddons.addons, plan.mergedAddons.secrets);

  return {
    ok: true,
    dir: project,
    toolchain,
    kits: allKitNames,
    agents: plan.activeAgents,
    params: resolvedParamsByKit,
    sidecars: plan.sidecars.map((s) => s.service),
    kitImages: plan.kitImages,
    injectRoutes: plan.injectRoutes.map((r) => r.id),
    hasGateway: plan.hasGateway,
    hasPrivateAddons: plan.hasPrivateAddons,
    gatewayServers,
    mcp,
    skills,
    egress: plan.allowDomains,
    secrets,
    files,
  };
}
