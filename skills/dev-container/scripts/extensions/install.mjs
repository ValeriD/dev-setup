// Host-side layer merge and `.devcontainer/generated/` rendering (ADR-0006, ADR-0007).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { assertValidManifest, describeEntry, ManifestError } from './validate.mjs';
import { DEFAULT_MCP_GATEWAY_URL, writeMcpConfig } from './mcp.mjs';
import { normalizeWorldReadable, writeAtomic } from './files.mjs';
import { secretDeclarers, renderSecretsList } from './secrets.mjs';
import { installClaude, writeJson } from './claude.mjs';
import { fetchBySha, repoUrl, copyTree, pathInCheckout, DEFAULT_GIT_BASE } from './fetch.mjs';

const CONTAINER_MARKETPLACES = '/opt/dev-setup/marketplaces';
const CONTAINER_HOOKS = '/opt/dev-setup/hooks';
const MANAGED_HOST_ENTRIES = ['claude', 'codex', 'marketplaces', 'hooks', 'egress-proxy.json', 'mcp-gateway.json', 'secrets'];

/** Read and validate a manifest file. Problems are prefixed with the file path. */
export function loadManifest(file) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${file}: cannot read manifest: ${err.message}`]);
  }
  return assertValidManifest(parsed, file);
}

/** Skill directory name: explicit `name`, else the last segment of the source path (or repo name for '.'). */
export function skillName(entry) {
  if (entry.name) return entry.name;
  const p = entry.source.path;
  return p === '.' ? entry.source.github.split('/')[1] : basename(p);
}

/**
 * Union of Extension Layers (in order), of their Egress Allowlist domains and of
 * their top-level (container-wide) Named Secrets.
 * @param {{label: string, manifest: object}[]} layers
 */
export function mergeLayers(layers) {
  const extensions = [];
  const egress = [];
  const secrets = [];
  const skills = new Map();
  const servers = new Map();
  const problems = [];
  for (const { label, manifest } of layers) {
    manifest.extensions.forEach((entry, i) => {
      if (entry.kind === 'skill') {
        const n = skillName(entry);
        if (skills.has(n)) {
          problems.push(`${label}: ${describeEntry(entry, i)}: skill name "${n}" is already declared by ${skills.get(n)}`);
          return;
        }
        skills.set(n, `${label} extensions[${i}]`);
      }
      if (entry.kind === 'mcp' || entry.kind === 'mcp-remote') {
        if (servers.has(entry.name)) {
          problems.push(`${label}: ${describeEntry(entry, i)}: MCP server name "${entry.name}" is already declared by ${servers.get(entry.name)}`);
          return;
        }
        servers.set(entry.name, `${label} extensions[${i}]`);
      }
      extensions.push({ ...entry, layer: label });
      for (const d of entry.egress ?? []) egress.push(d);
    });
    for (const d of manifest.egress ?? []) egress.push(d);
    for (const n of manifest.secrets ?? []) secrets.push(n);
  }
  if (problems.length) throw new ManifestError(problems);
  return { extensions, egress: [...new Set(egress)], secrets: [...new Set(secrets)] };
}

function loadLayers(files) {
  const problems = [];
  const layers = [];
  for (const file of files) {
    try {
      layers.push({ label: file, manifest: loadManifest(file) });
    } catch (err) {
      if (!(err instanceof ManifestError)) throw err;
      problems.push(...err.problems);
    }
  }
  if (problems.length) throw new ManifestError(problems);
  return layers;
}

function renderSkills(extensions, { claudeSkills, codexSkills, gitBase = DEFAULT_GIT_BASE }) {
  const targets = { claude: claudeSkills, codex: codexSkills };
  const installed = [];
  extensions.forEach((entry, i) => {
    if (entry.kind !== 'skill') return;
    const name = skillName(entry);
    let checkout;
    try {
      checkout = fetchBySha(repoUrl(entry.source.github, gitBase), entry.source.sha);
      const src = pathInCheckout(checkout.dir, entry.source.path);
      if (!existsSync(join(src, 'SKILL.md'))) throw new Error(`no SKILL.md at "${entry.source.path}"`);
      for (const agent of entry.agents) {
        const dest = join(targets[agent], name);
        rmSync(dest, { recursive: true, force: true });
        mkdirSync(dirname(dest), { recursive: true });
        copyTree(src, dest);
      }
    } catch (err) {
      throw new ManifestError([`${entry.layer}: ${describeEntry(entry, i)}: ${err.message}`]);
    } finally {
      checkout?.cleanup();
    }
    installed.push({ name, agents: entry.agents, sha: entry.source.sha });
  });
  return installed;
}

function writeSecretsList(file, merged) {
  const declarers = secretDeclarers(merged.extensions, merged.secrets);
  writeAtomic(file, renderSecretsList(declarers));
  return [...declarers.keys()];
}

/**
 * Host-side extension rendering (ADR-0006 / ADR-0007):
 * Validates and merges all layer manifests, fetches pinned skills/plugins/hooks
 * on the host, and renders `.devcontainer/generated/` with world-readable
 * permissions (0644/0755) for read-only bind-mounting into `dev`, `egress-proxy`,
 * and `mcp-gateway`.
 *
 * Renders into a staging directory first so any validation or fetch failure
 * leaves existing generated artifacts untouched (fail closed).
 */
export function renderHostExtensions({
  manifests,
  extraLayers = [],
  outDir,
  claudePolicy,
  codexConfigBase,
  egressProxyBase,
  agents = ['claude', 'codex'],
  extraEgress = [],
  gatewayUrl = DEFAULT_MCP_GATEWAY_URL,
  gitBase = DEFAULT_GIT_BASE,
}) {
  // 1. Validate and merge all layers before touching the filesystem.
  const validatedExtra = extraLayers.map(({ label, manifest }) => ({
    label,
    manifest: assertValidManifest(manifest, label),
  }));
  const merged = mergeLayers([...loadLayers(manifests), ...validatedExtra]);
  const egress = [...new Set([...merged.egress, ...extraEgress])];
  const policy = JSON.parse(readFileSync(claudePolicy, 'utf8'));
  const codexBase = readFileSync(codexConfigBase, 'utf8');
  const injectRoutes = Array.isArray(egressProxyBase?.injectRoutes) ? egressProxyBase.injectRoutes : [];

  // 2. Stage everything in a sibling temp directory so fetch errors leave outDir untouched.
  mkdirSync(dirname(outDir), { recursive: true });
  const stage = mkdtempSync(join(dirname(outDir), '.dev-setup-generated-'));
  try {
    const claudeDir = join(stage, 'claude');
    const codexDir = join(stage, 'codex');
    const claudeSkills = join(claudeDir, '.claude/skills');
    const codexSkills = join(codexDir, 'skills');
    const marketplaces = join(stage, 'marketplaces');
    const hooks = join(stage, 'hooks');
    const claudeMcp = join(claudeDir, 'managed-mcp.json');
    const codexConfig = join(codexDir, 'config.toml');
    const gatewayConfig = join(stage, 'mcp-gateway.json');
    const egressProxyOut = join(stage, 'egress-proxy.json');
    const secretsOut = join(stage, 'secrets');

    mkdirSync(claudeSkills, { recursive: true });
    mkdirSync(codexSkills, { recursive: true });

    const skills = renderSkills(merged.extensions, { claudeSkills, codexSkills, gitBase });
    const claude = installClaude(merged.extensions, {
      layer: 'host',
      marketplaces,
      hooks,
      containerMarketplaces: CONTAINER_MARKETPLACES,
      containerHooks: CONTAINER_HOOKS,
      gitBase,
    });
    writeJson(join(claudeDir, 'managed-settings.json'), { ...policy, ...claude.settings });

    // Seed base Codex config before MCP block rendering; if no Codex MCPs exist, base config stands as-is.
    writeAtomic(codexConfig, codexBase);
    const mcp = writeMcpConfig(merged.extensions, {
      claudeMcp,
      codexConfig,
      gatewayUrl,
      gatewayConfig,
    });

    const secrets = writeSecretsList(secretsOut, merged);
    writeJson(egressProxyOut, {
      allowDomains: egress,
      injectRoutes,
    });

    normalizeWorldReadable(stage);

    // 3. Commit staged artifacts into outDir, removing any stale managed entries (e.g. removed MCPs/skills/unselected agents).
    const activeAgents = new Set(agents);
    mkdirSync(outDir, { recursive: true });
    chmodSync(outDir, 0o755);
    for (const name of MANAGED_HOST_ENTRIES) {
      const dest = join(outDir, name);
      rmSync(dest, { recursive: true, force: true });
      if ((name === 'claude' || name === 'codex') && !activeAgents.has(name)) continue;
      const src = join(stage, name);
      if (existsSync(src)) renameSync(src, dest);
    }

    return {
      skills,
      plugins: claude.plugins,
      hooks: claude.hooks,
      mcp: mcp.servers,
      gatewayServers: mcp.gatewayServers,
      egress,
      secrets,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
