// Host-side Compose sandbox assembly orchestrator (ADR-0006, ADR-0007, ADR-0008).
// Delegates Kit loading/merging to kit-loader.mjs and YAML/JSON/feature rendering
// to compose-render.mjs, re-exporting their public symbols for existing callers.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_MCP_GATEWAY_URL,
  ManifestError,
  renderHostExtensions,
  schema as extensionsSchema,
  validateManifest,
  writeAtomic,
} from '../../../installer/src/index.mjs';
import {
  renderComposeYaml,
  renderDevcontainerJson,
  resolveLocalDevFeature,
  syncLocalFeatures,
} from './compose-render.mjs';
import {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  getKitSchema,
  loadKit,
  mergeAssembly,
  resolveKitParams,
  validateKit,
} from './kit-loader.mjs';
import { DIGEST_REF } from './registry.mjs';

export {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  getKitSchema,
  loadKit,
  mergeAssembly,
  renderComposeYaml,
  renderDevcontainerJson,
  resolveKitParams,
  validateKit,
};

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
