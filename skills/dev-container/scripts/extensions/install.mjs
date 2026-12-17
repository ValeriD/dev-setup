// Layer merge and build-time extension rendering for `extension-builder` (ADR-0006, ADR-0007, ADR-0009).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { AGENTS, assertValidManifest, describeEntry, ManifestError } from './validate.mjs';
import { DEFAULT_MCP_GATEWAY_URL, writeMcpConfig } from './mcp.mjs';
import { normalizeWorldReadable, writeAtomic } from './files.mjs';
import { installClaude, writeJson } from './claude.mjs';
import { fetchBySha, repoUrl, copyTree, pathInCheckout, DEFAULT_GIT_BASE } from './fetch.mjs';

const CONTAINER_MARKETPLACES = '/opt/dev-setup/marketplaces';
const CONTAINER_HOOKS = '/opt/dev-setup/hooks';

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

function renderSkills(extensions, { claudeSkills, codexSkills, gitBase = DEFAULT_GIT_BASE, cacheDir, gitPat }) {
  const targets = { claude: claudeSkills, codex: codexSkills };
  const installed = [];
  extensions.forEach((entry, i) => {
    if (entry.kind !== 'skill') return;
    const activeTargets = entry.agents.filter((agent) => Boolean(targets[agent]));
    if (activeTargets.length === 0) return;
    const name = skillName(entry);
    let checkout;
    try {
      checkout = fetchBySha(repoUrl(entry.source.github, gitBase), entry.source.sha, { cacheDir, gitPat });
      const src = pathInCheckout(checkout.dir, entry.source.path);
      if (!existsSync(join(src, 'SKILL.md'))) throw new Error(`no SKILL.md at "${entry.source.path}"`);
      for (const agent of activeTargets) {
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
    installed.push({ name, agents: activeTargets, sha: entry.source.sha });
  });
  return installed;
}

/**
 * Build-time extension rendering for the `extension-builder` OCI stage (ADR-0009):
 * Validates the resolved extension input, reads pinned Agent policy templates from
 * `kitsEtcDir/<agent>/`, fetches git-backed skills/plugins/hooks by exact 40-char SHA,
 * and renders `/out/` (`etc/claude-code/`, `etc/codex/`, `opt/dev-setup/marketplaces/`,
 * `opt/dev-setup/hooks/`) with normalized `0755`/`0644` permissions.
 *
 * Never writes `egress-proxy.json`, `mcp-gateway.json`, or `/etc/dev-setup/secrets`.
 */
export function renderBuildExtensions({
  input,
  inputLabel = 'extensions.resolved.json',
  kitsEtcDir,
  outDir,
  gitBase = DEFAULT_GIT_BASE,
  cacheDir,
  gitPat,
}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ManifestError([`${inputLabel}: resolved input must be a JSON object`]);
  }
  if (!Array.isArray(input.agents)) {
    throw new ManifestError([`${inputLabel}: "agents" must be an array`]);
  }
  const unknownAgents = input.agents.filter((a) => !AGENTS.includes(a));
  if (unknownAgents.length) {
    throw new ManifestError([`${inputLabel}: unknown agent(s): ${unknownAgents.join(', ')} (known: ${AGENTS.join(', ')})`]);
  }
  const activeAgents = new Set(input.agents);
  const gatewayUrl = input.gatewayUrl ?? DEFAULT_MCP_GATEWAY_URL;

  // Validate extensions through the shared schema + Pinned Ref + kind x Agent rules,
  // and check duplicate skill/MCP names via mergeLayers.
  const manifest = assertValidManifest({ extensions: input.extensions }, inputLabel);
  const merged = mergeLayers([{ label: inputLabel, manifest }]);

  let claudePolicy = null;
  if (activeAgents.has('claude')) {
    const policyFile = join(kitsEtcDir, 'claude', 'managed-settings.json');
    try {
      claudePolicy = JSON.parse(readFileSync(policyFile, 'utf8'));
    } catch (err) {
      throw new ManifestError([`cannot read Claude policy template ${policyFile}: ${err.message}`]);
    }
  }

  let codexBase = null;
  if (activeAgents.has('codex')) {
    const codexFile = join(kitsEtcDir, 'codex', 'config.toml');
    try {
      codexBase = readFileSync(codexFile, 'utf8');
    } catch (err) {
      throw new ManifestError([`cannot read Codex policy template ${codexFile}: ${err.message}`]);
    }
  }

  // Stage in a sibling temp directory so any fetch/validation failure leaves outDir untouched.
  mkdirSync(dirname(outDir), { recursive: true });
  const stage = mkdtempSync(join(dirname(outDir), '.dev-setup-out-'));
  try {
    const claudeDir = activeAgents.has('claude') ? join(stage, 'etc/claude-code') : null;
    const codexDir = activeAgents.has('codex') ? join(stage, 'etc/codex') : null;
    const claudeSkills = claudeDir ? join(claudeDir, '.claude/skills') : null;
    const codexSkills = codexDir ? join(codexDir, 'skills') : null;
    const claudeMcp = claudeDir ? join(claudeDir, 'managed-mcp.json') : null;
    const codexConfig = codexDir ? join(codexDir, 'config.toml') : null;

    if (claudeSkills) mkdirSync(claudeSkills, { recursive: true });
    if (codexSkills) mkdirSync(codexSkills, { recursive: true });

    const skills = renderSkills(merged.extensions, { claudeSkills, codexSkills, gitBase, cacheDir, gitPat });

    let claude = { plugins: [], hooks: 0 };
    if (claudeDir) {
      claude = installClaude(merged.extensions, {
        layer: 'build',
        marketplaces: join(stage, 'opt/dev-setup/marketplaces'),
        hooks: join(stage, 'opt/dev-setup/hooks'),
        containerMarketplaces: CONTAINER_MARKETPLACES,
        containerHooks: CONTAINER_HOOKS,
        gitBase,
        cacheDir,
        gitPat,
      });
      writeJson(join(claudeDir, 'managed-settings.json'), { ...claudePolicy, ...claude.settings });
    }

    if (codexConfig) {
      writeAtomic(codexConfig, codexBase);
    }

    const mcp = writeMcpConfig(merged.extensions, {
      claudeMcp,
      codexConfig,
      gatewayUrl,
    });

    normalizeWorldReadable(stage);

    mkdirSync(outDir, { recursive: true });
    chmodSync(outDir, 0o755);
    for (const top of ['etc', 'opt']) {
      const dest = join(outDir, top);
      rmSync(dest, { recursive: true, force: true });
      const src = join(stage, top);
      if (existsSync(src)) renameSync(src, dest);
    }

    return {
      skills,
      plugins: claude.plugins,
      hooks: claude.hooks,
      mcp: mcp.servers,
    };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
