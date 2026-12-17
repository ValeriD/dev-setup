// Host-side Compose sandbox assembly orchestrator (ADR-0006, ADR-0007, ADR-0008, ADR-0009).
// Delegates Kit loading/merging to kit-loader.mjs, Compose/devcontainer rendering
// to compose-render.mjs, and Dockerfile rendering to dockerfile-render.mjs.
// Performs zero host `git` execution: all git-backed extensions are fetched and
// rendered at `docker build` time by the `extension-builder` stage.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_MCP_GATEWAY_URL,
  ManifestError,
  renderMcpGatewayConfig,
  schema as extensionsSchema,
  secretNames,
  skillName,
  validateManifest,
  writeAtomic,
} from './extensions/index.mjs';
import {
  renderComposeYaml,
  renderDevcontainerJson,
} from './compose-render.mjs';
import { renderDevDockerfile } from './dockerfile-render.mjs';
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
 * Assemble a Consuming Project's `.devcontainer/` from Base + Variant + selected Kits +
 * `.devcontainer/extensions.json`. Fails closed before mutating any file if validation,
 * parameter resolution, or collision checks fail. Never invokes `git` on the host.
 */
export function assembleProject({
  repo,
  kitsDir,
  variant,
  projectDir,
  image,
  egressProxyImage,
  mcpGatewayImage,
  extensionBuilderImage,
  githubRepo,
  patEnvVar,
  kits = [],
  agentKits,
  params = {},
  gatewayUrl = DEFAULT_MCP_GATEWAY_URL,
  allowPlaceholderOverlay = false,
}) {
  const project = resolve(projectDir);
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new ManifestError([`${project} is not a directory`]);
  }
  requireDigestRef(image, '--image');

  const variantDir = join(repo, 'variants', variant);
  if (!existsSync(join(variantDir, 'variant.json'))) {
    throw new ManifestError([`unknown Variant "${variant}"`]);
  }

  // Read Template defaults for sidecar/builder images, patEnvVar, githubRepo, and remoteUser when not explicitly passed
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
  const resolvedProxyImage = requireDigestRef(
    egressProxyImage ?? tplOptions.egressProxyImage?.default,
    '--egress-proxy-image',
  );
  const resolvedGatewayImage = mcpGatewayImage ?? tplOptions.mcpGatewayImage?.default;
  if (resolvedGatewayImage !== undefined) {
    requireDigestRef(resolvedGatewayImage, '--mcp-gateway-image');
  }
  const resolvedExtBuilderImage = requireDigestRef(
    extensionBuilderImage ?? tplOptions.extensionBuilderImage?.default,
    '--extension-builder-image',
  );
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
    extensionBuilderImage: resolvedExtBuilderImage,
    githubRepo: resolvedGithubRepo,
    patEnvVar: resolvedPatEnvVar,
    baseManifest,
    variantManifest,
    kits: loadedRequested,
    projectManifest,
    activeAgents,
  });

  if (plan.hasGateway) {
    requireDigestRef(plan.mcpGatewayImage, '--mcp-gateway-image', ' when stdio MCP servers are declared');
  }
  if (!allowPlaceholderOverlay) {
    for (const overlay of plan.overlays) {
      requireDigestRef(overlay.image, `kit "${overlay.name}" overlay`);
    }
  }

  // Prepare .devcontainer/ and atomically write declarative ADR-0009 files
  const dcDir = join(project, '.devcontainer');
  mkdirSync(dcDir, { recursive: true });
  if (!projectManifestExists) {
    writeAtomic(projectManifestPath, `${JSON.stringify(projectManifest, null, 2)}\n`);
  }

  const resolvedExtensionsDoc = {
    agents: plan.activeAgents,
    gatewayUrl,
    extensions: plan.mergedExtensions.extensions.map(({ layer: _layer, ...entry }) => entry),
  };
  writeAtomic(join(dcDir, 'extensions.resolved.json'), `${JSON.stringify(resolvedExtensionsDoc, null, 2)}\n`);

  const egressProxyDoc = {
    allowDomains: plan.allowDomains,
    injectRoutes: plan.injectRoutes,
  };
  writeAtomic(join(dcDir, 'egress-proxy.json'), `${JSON.stringify(egressProxyDoc, null, 2)}\n`);

  const mcpGatewayPath = join(dcDir, 'mcp-gateway.json');
  const gatewayServers = [];
  if (plan.hasGateway) {
    const gatewayCfg = renderMcpGatewayConfig(plan.mergedExtensions.extensions);
    gatewayServers.push(...gatewayCfg.servers.map((s) => s.name).sort());
    writeAtomic(mcpGatewayPath, `${JSON.stringify(gatewayCfg, null, 2)}\n`);
  } else if (existsSync(mcpGatewayPath)) {
    rmSync(mcpGatewayPath, { force: true });
  }

  writeAtomic(join(dcDir, 'Dockerfile'), renderDevDockerfile(plan));
  writeAtomic(join(dcDir, 'docker-compose.yml'), renderComposeYaml(plan));
  writeAtomic(join(dcDir, 'devcontainer.json'), renderDevcontainerJson(plan));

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
    '.devcontainer/extensions.json',
    '.devcontainer/extensions.resolved.json',
    '.devcontainer/egress-proxy.json',
    ...(plan.hasGateway ? ['.devcontainer/mcp-gateway.json'] : []),
  ];

  const mcp = plan.mergedExtensions.extensions
    .filter((e) => e.kind === 'mcp' || e.kind === 'mcp-remote')
    .map((e) => e.name);
  const skills = plan.mergedExtensions.extensions
    .filter((e) => e.kind === 'skill')
    .map((e) => skillName(e));
  const secrets = secretNames(plan.mergedExtensions.extensions, plan.mergedExtensions.secrets);

  return {
    ok: true,
    dir: project,
    variant,
    kits: allKitNames,
    agentKits: plan.activeAgents,
    params: resolvedParamsByKit,
    sidecars: plan.sidecars.map((s) => s.service),
    overlays: plan.overlays,
    injectRoutes: plan.injectRoutes.map((r) => r.id),
    hasGateway: plan.hasGateway,
    hasPrivateExtensions: plan.hasPrivateExtensions,
    gatewayServers,
    mcp,
    skills,
    egress: plan.allowDomains,
    secrets,
    files,
  };
}
