// Unit tests for host-side extension rendering (`renderHostExtensions`).
// Uses local bare-git fixtures; no network, no Docker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { ManifestError, renderHostExtensions } from '../extensions/index.mjs';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const CLAUDE_POLICY = join(REPO, 'kits/claude/managed-settings.json');
const CODEX_BASE = join(REPO, 'kits/codex/config.toml');

const root = mkdtempSync(join(tmpdir(), 'extensions-host-render-'));
const gitBase = join(root, 'git');
const sha = {};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

function makeRepo(name, files) {
  const work = join(root, 'work', name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(work, path, '..'), { recursive: true });
    writeFileSync(join(work, path), body);
  }
  git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  sha[name] = git(work, 'rev-parse', 'HEAD');
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  git(root, 'clone', '-q', '--bare', work, join(gitBase, `acme/${name}.git`));
}

let seq = 0;
function writeManifest(doc) {
  const file = join(root, `manifest-${++seq}.json`);
  writeFileSync(file, JSON.stringify(doc, null, 2));
  return file;
}

before(() => {
  makeRepo('ext', {
    'skills/greet/SKILL.md': '---\nname: greet\ndescription: greet skill\n---\nHello!\n',
    'plugins/helper/.claude-plugin/plugin.json': JSON.stringify({ name: 'helper', version: '1.0.0' }),
    'plugins/helper/skills/helper/SKILL.md': '---\nname: helper\ndescription: helper\n---\n',
    'hooks/on-start.sh': '#!/bin/sh\necho hook-ran\n',
  });
});
after(() => rmSync(root, { recursive: true, force: true }));

test('renderHostExtensions renders skills, plugins, hooks, gateway MCPs, egress-proxy.json, and secrets with container paths and 0644/0755 perms', () => {
  const outDir = join(root, 'out-full');
  const baseMf = writeManifest({
    extensions: [],
    egress: ['registry.npmjs.org', 'github.com'],
  });
  const projectMf = writeManifest({
    extensions: [
      { kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/ext', path: 'skills/greet', sha: sha.ext }, egress: ['skills.example.com'] },
      { kind: 'plugin', agents: ['claude'], source: { github: 'acme/ext', path: 'plugins/helper', sha: sha.ext } },
      { kind: 'hook', agents: ['claude'], event: 'SessionStart', matcher: 'startup', source: { github: 'acme/ext', path: 'hooks/on-start.sh', sha: sha.ext } },
      { kind: 'mcp', name: 'my-stdio', agents: ['claude', 'codex'], source: { npm: '@acme/mcp-srv', version: '1.2.3' }, env: ['ACME_KEY'], egress: ['api.acme.example'] },
      { kind: 'mcp-remote', name: 'my-remote', agents: ['claude'], url: 'https://mcp.remote.example/sse', bearerTokenEnv: 'REMOTE_TOKEN', egress: ['mcp.remote.example'] },
    ],
    egress: ['custom.example.com'],
    secrets: ['EXTRA_SECRET'],
  });

  const existingProxy = {
    allowDomains: ['stale.example.com'],
    injectRoutes: [
      { id: 'github', upstream: 'https://github.com', allowedPathRegex: '^/ValeriD/demo(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$', auth: { type: 'basic', username: 'x-access-token', passwordEnv: 'DEV_SETUP_GITHUB_PAT' } },
    ],
  };

  const res = renderHostExtensions({
    manifests: [baseMf, projectMf],
    outDir,
    claudePolicy: CLAUDE_POLICY,
    codexConfigBase: CODEX_BASE,
    egressProxyBase: existingProxy,
    gitBase,
  });

  assert.equal(res.skills.length, 1);
  assert.equal(res.plugins.length, 1);
  assert.equal(res.hooks, 1);
  assert.deepEqual(res.mcp, ['my-stdio', 'my-remote']);
  assert.deepEqual(res.gatewayServers, ['my-stdio']);
  assert.deepEqual(res.secrets, ['ACME_KEY', 'REMOTE_TOKEN', 'EXTRA_SECRET']);

  // Skills landed in both Agent trees.
  assert.match(readFileSync(join(outDir, 'claude/.claude/skills/greet/SKILL.md'), 'utf8'), /Hello!/);
  assert.match(readFileSync(join(outDir, 'codex/skills/greet/SKILL.md'), 'utf8'), /Hello!/);

  // Claude managed-settings.json keeps policy and uses CONTAINER paths (never host outDir paths).
  const settings = JSON.parse(readFileSync(join(outDir, 'claude/managed-settings.json'), 'utf8'));
  assert.equal(settings.allowManagedHooksOnly, true);
  assert.deepEqual(settings.strictKnownMarketplaces, [{ source: 'directory', path: '/opt/dev-setup/marketplaces/host' }]);
  assert.deepEqual(settings.extraKnownMarketplaces['dev-setup-host'], { source: { source: 'directory', path: '/opt/dev-setup/marketplaces/host' } });
  assert.equal(settings.enabledPlugins['helper@dev-setup-host'], true);
  const hookCmd = settings.hooks.SessionStart[0].hooks[0].command;
  assert.match(hookCmd, /^\/opt\/dev-setup\/hooks\/host\/\d+-on-start\.sh$/);
  assert.ok(!hookCmd.includes(outDir), 'hook command must use container path, not host path');

  // Marketplace & hook files exist on host with world-readable/executable permissions.
  const mktJson = JSON.parse(readFileSync(join(outDir, 'marketplaces/host/.claude-plugin/marketplace.json'), 'utf8'));
  assert.deepEqual(mktJson.plugins, [{ name: 'helper', source: './plugins/helper' }]);
  const hostHookFile = join(outDir, 'hooks/host', hookCmd.split('/').pop());
  assert.ok(existsSync(hostHookFile));
  assert.equal(statSync(hostHookFile).mode & 0o777, 0o755);

  // MCP configs use gateway HTTP URL for stdio MCP and remote URL for mcp-remote.
  const claudeMcp = JSON.parse(readFileSync(join(outDir, 'claude/managed-mcp.json'), 'utf8'));
  assert.deepEqual(claudeMcp.mcpServers['my-stdio'], { type: 'http', url: 'http://mcp-gateway:8090/mcp/my-stdio' });
  assert.deepEqual(claudeMcp.mcpServers['my-remote'], {
    type: 'http',
    url: 'https://mcp.remote.example/sse',
    headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' },
  });

  const codexToml = parseToml(readFileSync(join(outDir, 'codex/config.toml'), 'utf8'));
  assert.equal(codexToml.sandbox_mode, 'danger-full-access');
  assert.deepEqual({ ...codexToml.mcp_servers['my-stdio'] }, { url: 'http://mcp-gateway:8090/mcp/my-stdio' });
  assert.equal(codexToml.mcp_servers['my-remote'], undefined);

  // mcp-gateway.json contains only stdio MCPs.
  const gw = JSON.parse(readFileSync(join(outDir, 'mcp-gateway.json'), 'utf8'));
  assert.deepEqual(gw, {
    servers: [{ name: 'my-stdio', source: { npm: '@acme/mcp-srv', version: '1.2.3' }, env: ['ACME_KEY'] }],
  });

  // egress-proxy.json merges allowDomains and preserves injectRoutes.
  const proxyCfg = JSON.parse(readFileSync(join(outDir, 'egress-proxy.json'), 'utf8'));
  assert.deepEqual(proxyCfg.allowDomains, [
    'registry.npmjs.org',
    'github.com',
    'skills.example.com',
    'api.acme.example',
    'mcp.remote.example',
    'custom.example.com',
  ]);
  assert.deepEqual(proxyCfg.injectRoutes, existingProxy.injectRoutes);

  // World-readable permissions on directories (0755) and data files (0644).
  assert.equal(statSync(outDir).mode & 0o777, 0o755);
  assert.equal(statSync(join(outDir, 'claude')).mode & 0o777, 0o755);
  assert.equal(statSync(join(outDir, 'claude/managed-settings.json')).mode & 0o777, 0o644);
  assert.equal(statSync(join(outDir, 'egress-proxy.json')).mode & 0o777, 0o644);
  assert.equal(statSync(join(outDir, 'mcp-gateway.json')).mode & 0o777, 0o644);
  assert.equal(statSync(join(outDir, 'secrets')).mode & 0o777, 0o644);
});

test('renderHostExtensions omits managed-mcp.json and mcp-gateway.json when no MCPs exist, and cleans stale artifacts on re-render', () => {
  const outDir = join(root, 'out-clean');
  const fullMf = writeManifest({
    extensions: [
      { kind: 'skill', agents: ['claude'], source: { github: 'acme/ext', path: 'skills/greet', sha: sha.ext } },
      { kind: 'mcp', name: 'my-stdio', agents: ['claude', 'codex'], source: { npm: '@acme/mcp-srv', version: '1.2.3' } },
    ],
    egress: ['github.com'],
  });
  renderHostExtensions({
    manifests: [fullMf],
    outDir,
    claudePolicy: CLAUDE_POLICY,
    codexConfigBase: CODEX_BASE,
    gitBase,
  });
  assert.ok(existsSync(join(outDir, 'claude/.claude/skills/greet/SKILL.md')));
  assert.ok(existsSync(join(outDir, 'claude/managed-mcp.json')));
  assert.ok(existsSync(join(outDir, 'mcp-gateway.json')));

  // Re-render with empty extensions: stale skill, managed-mcp.json, and mcp-gateway.json must be gone.
  const emptyMf = writeManifest({ extensions: [], egress: ['github.com'] });
  const res = renderHostExtensions({
    manifests: [emptyMf],
    outDir,
    claudePolicy: CLAUDE_POLICY,
    codexConfigBase: CODEX_BASE,
    gitBase,
  });
  assert.deepEqual(res.skills, []);
  assert.deepEqual(res.mcp, []);
  assert.deepEqual(res.gatewayServers, []);
  assert.ok(!existsSync(join(outDir, 'claude/.claude/skills/greet')), 'removed skill must be cleaned up');
  assert.ok(!existsSync(join(outDir, 'claude/managed-mcp.json')), 'managed-mcp.json must be absent when no Claude MCPs exist (ADR-0004)');
  assert.ok(!existsSync(join(outDir, 'mcp-gateway.json')), 'mcp-gateway.json must be absent when no stdio MCPs exist (ADR-0007)');
  assert.equal(parseToml(readFileSync(join(outDir, 'codex/config.toml'), 'utf8')).mcp_servers, undefined);
});

test('renderHostExtensions fails closed on invalid manifest without mutating existing outDir', () => {
  const outDir = join(root, 'out-failclosed');
  const goodMf = writeManifest({ extensions: [], egress: ['github.com'] });
  renderHostExtensions({
    manifests: [goodMf],
    outDir,
    claudePolicy: CLAUDE_POLICY,
    codexConfigBase: CODEX_BASE,
    gitBase,
  });
  const beforeProxy = readFileSync(join(outDir, 'egress-proxy.json'), 'utf8');

  const badMf = writeManifest({
    extensions: [{ kind: 'skill', agents: ['claude'], source: { github: 'acme/ext', path: 'skills/greet', sha: 'main' } }],
  });
  assert.throws(
    () => renderHostExtensions({ manifests: [badMf], outDir, claudePolicy: CLAUDE_POLICY, codexConfigBase: CODEX_BASE, gitBase }),
    ManifestError,
  );
  assert.equal(readFileSync(join(outDir, 'egress-proxy.json'), 'utf8'), beforeProxy);
});
