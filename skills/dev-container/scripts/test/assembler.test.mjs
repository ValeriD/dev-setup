// Tier 1 unit & contract tests for Ticket 06:
// Kit manifest schema validation, parameter substitution, multi-Kit merge,
// collision detection, omitting mcp-gateway when zero stdio MCPs exist,
// and clean add/remove diffs. Zero Docker, zero network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assembleProject,
  getKitSchema,
  loadKit,
  mergeAssembly,
  resolveKitParams,
  validateKit,
} from '../assembler.mjs';
import { run } from '../commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@${'sha256:' + 'b'.repeat(64)}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@${'sha256:' + 'c'.repeat(64)}`;

const root = mkdtempSync(join(tmpdir(), 'dc-assembler-'));
const gitBase = join(root, 'git');
const customKitsDir = join(root, 'kits');
const sha = {};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

function makeRepo(name, files) {
  const work = join(root, 'work', name);
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(work, p, '..'), { recursive: true });
    writeFileSync(join(work, p), body);
  }
  git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  sha[name] = git(work, 'rev-parse', 'HEAD');
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  git(root, 'clone', '-q', '--bare', work, join(gitBase, `acme/${name}.git`));
}

function writeKit(name, obj) {
  const dir = join(customKitsDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'kit.json'), JSON.stringify(obj, null, 2));
}

function snapshotTree(dir, prefix = '') {
  const out = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      Object.assign(out, snapshotTree(full, rel));
    } else {
      out[rel] = readFileSync(full, 'utf8');
    }
  }
  return out;
}

before(() => {
  makeRepo('kit-skills', {
    'skills/cf-workers/SKILL.md': '---\nname: cf-workers\ndescription: Cloudflare Workers skill\n---\nWorkers guide\n',
    'skills/pw-helper/SKILL.md': '---\nname: pw-helper\ndescription: Playwright helper\n---\nPlaywright guide\n',
  });

  // Seed custom kits directory with copies of real claude/codex kits plus synthetic reference kits.
  for (const builtin of ['claude', 'codex']) {
    const src = JSON.parse(readFileSync(join(REPO, 'kits', builtin, 'kit.json'), 'utf8'));
    writeKit(builtin, src);
  }

  writeKit('playwright', {
    name: 'playwright',
    description: 'Isolated Playwright browser sidecar + MCP server (no Chromium in dev container)',
    params: {
      version: { type: 'string', detectFrom: 'package.json:@playwright/test' },
    },
    sidecar: {
      service: 'playwright',
      image: 'mcr.microsoft.com/playwright:v${param:version}-noble',
      command: ['npx', '-y', 'playwright@${param:version}', 'run-server', '--port', '3000', '--host', '0.0.0.0'],
      networks: ['sandbox-net'],
      cap_drop: ['ALL'],
      init: true,
    },
    devEnv: {
      PW_TEST_CONNECT_WS_ENDPOINT: 'ws://playwright:3000/',
    },
    egress: [],
    injectRoutes: [],
    extensions: [
      {
        kind: 'mcp',
        name: 'playwright',
        agents: ['claude', 'codex'],
        source: { npm: '@playwright/mcp', version: '0.0.28' },
      },
    ],
  });

  writeKit('cloudflare', {
    name: 'cloudflare',
    description: 'Cloudflare wrangler CLI + proxy-injected API token + Cloudflare skill',
    devFeature: './kits/cloudflare/feature',
    devEnv: {
      CLOUDFLARE_API_TOKEN: 'proxy-managed',
      CLOUDFLARE_API_BASE_URL: 'http://egress-proxy:8080/cloudflare',
    },
    egress: ['api.cloudflare.com'],
    injectRoutes: [
      {
        id: 'cloudflare',
        upstream: 'https://api.cloudflare.com',
        auth: { type: 'bearer', tokenEnv: 'CLOUDFLARE_API_TOKEN' },
      },
    ],
    extensions: [
      {
        kind: 'skill',
        name: 'cf-workers',
        agents: ['claude', 'codex'],
        source: { github: 'acme/kit-skills', path: 'skills/cf-workers', sha: sha['kit-skills'] },
      },
    ],
  });
});

after(() => rmSync(root, { recursive: true, force: true }));

// ---------- 1. Kit schema validation ----------

test('kits/kit.schema.json validates real kits/claude/kit.json and kits/codex/kit.json', () => {
  assert.equal(getKitSchema().$schema, 'http://json-schema.org/draft-07/schema#');
  for (const name of ['claude', 'codex']) {
    const kit = loadKit(REPO, name);
    assert.equal(kit.name, name);
  }
});

test('validateKit rejects invalid kits: unknown keys, egress-net sidecar, docker.sock mount, reserved service, unpinned ref, bad injectRoute, undeclared param', () => {
  // Unknown top-level property
  assert.ok(validateKit({ name: 'bad', description: 'bad', unknownField: true }).length > 0);

  // Sidecar attached to egress-net (INV-1)
  const netProblems = validateKit({
    name: 'bad-net',
    description: 'violates INV-1',
    sidecar: { service: 'db', image: 'postgres:16.4', networks: ['sandbox-net', 'egress-net'] },
  });
  assert.ok(netProblems.some((p) => /sandbox-net|egress-net|networks/i.test(p)), netProblems.join('\n'));

  // Sidecar mounting docker.sock (INV-6)
  const sockProblems = validateKit({
    name: 'bad-sock',
    description: 'violates INV-6',
    sidecar: { service: 'dind', image: 'docker:27.1', volumes: ['/var/run/docker.sock:/var/run/docker.sock'] },
  });
  assert.ok(sockProblems.some((p) => /docker\.sock/i.test(p)), sockProblems.join('\n'));

  // Reserved sidecar service name
  for (const reserved of ['dev', 'egress-proxy', 'mcp-gateway']) {
    const resProblems = validateKit({
      name: `bad-${reserved}`,
      description: 'reserved service',
      sidecar: { service: reserved, image: 'alpine:3.20' },
    });
    assert.ok(resProblems.some((p) => /reserved/i.test(p)), resProblems.join('\n'));
  }

  // Unpinned ref in extensions (floating semver range)
  const pinProblems = validateKit({
    name: 'bad-pin',
    description: 'floating mcp version',
    extensions: [
      { kind: 'mcp', name: 'bad', agents: ['claude'], source: { npm: '@acme/mcp', version: '^1.2.3' } },
    ],
  });
  assert.ok(pinProblems.some((p) => /exact version|range/i.test(p)), pinProblems.join('\n'));

  // Invalid injectRoute (non-https upstream and reserved healthz id)
  const routeProblems = validateKit({
    name: 'bad-route',
    description: 'bad routes',
    injectRoutes: [
      { id: 'healthz', upstream: 'https://api.example.com', auth: { type: 'bearer', tokenEnv: 'TOK' } },
      { id: 'plain', upstream: 'http://api.example.com', auth: { type: 'bearer', tokenEnv: 'TOK' } },
    ],
  });
  assert.ok(routeProblems.some((p) => /healthz/i.test(p)), routeProblems.join('\n'));
  assert.ok(routeProblems.some((p) => /https/i.test(p)), routeProblems.join('\n'));

  // Undeclared ${param:foo}
  const paramProblems = validateKit({
    name: 'bad-param',
    description: 'undeclared param',
    devEnv: { FOO: 'v${param:missing}' },
  });
  assert.ok(paramProblems.some((p) => /missing/i.test(p)), paramProblems.join('\n'));
});

// ---------- 2. Parameter resolution & substitution ----------

test('resolveKitParams detects version from package.json:@playwright/test and allows explicit override', () => {
  const proj = mkdtempSync(join(root, 'param-proj-'));
  writeFileSync(join(proj, 'package.json'), JSON.stringify({
    name: 'demo',
    devDependencies: { '@playwright/test': '^1.52.0' },
  }));

  const pwKit = loadKit(REPO, 'playwright', { kitsDir: customKitsDir });
  const auto = resolveKitParams(pwKit, { projectDir: proj });
  assert.equal(auto.resolvedParams.version, '1.52.0');
  assert.equal(auto.kit.sidecar.image, 'mcr.microsoft.com/playwright:v1.52.0-noble');
  assert.deepEqual(auto.kit.sidecar.command, ['npx', '-y', 'playwright@1.52.0', 'run-server', '--port', '3000', '--host', '0.0.0.0']);

  // Explicit override takes precedence over detectFrom
  const overridden = resolveKitParams(pwKit, { projectDir: proj, explicitParams: { 'playwright.version': '1.53.1' } });
  assert.equal(overridden.resolvedParams.version, '1.53.1');
  assert.equal(overridden.kit.sidecar.image, 'mcr.microsoft.com/playwright:v1.53.1-noble');

  // Missing param with no package.json fails closed
  const emptyProj = mkdtempSync(join(root, 'empty-proj-'));
  assert.throws(() => resolveKitParams(pwKit, { projectDir: emptyProj }), /missing required parameter.*version/i);
});

test('resolveKitParams fails closed when substitution produces unpinned :latest sidecar image or floating extension version', () => {
  const proj = mkdtempSync(join(root, 'bad-sub-'));
  const floatingSidecarKit = {
    name: 'dyn-sidecar',
    description: 'dynamic sidecar image',
    params: { tag: { type: 'string' } },
    sidecar: { service: 'svc', image: 'example.com/tool:${param:tag}' },
  };
  assert.throws(
    () => resolveKitParams(floatingSidecarKit, { projectDir: proj, explicitParams: { tag: 'latest' } }),
    /latest|pinned/i,
  );

  const floatingExtKit = {
    name: 'dyn-ext',
    description: 'dynamic ext version',
    params: { ver: { type: 'string' } },
    extensions: [
      { kind: 'mcp', name: 'dyn', agents: ['claude'], source: { npm: '@acme/dyn', version: '${param:ver}' } },
    ],
  };
  assert.throws(
    () => resolveKitParams(floatingExtKit, { projectDir: proj, explicitParams: { ver: '^1.0.0' } }),
    /exact version/i,
  );
});

// ---------- 3. Collision detection ----------

test('mergeAssembly fails closed on sidecar, injectRoute, conflicting devEnv, and duplicate extension collisions', () => {
  const baseArgs = {
    variant: 'node',
    devImage: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    mcpGatewayImage: GATEWAY_IMAGE,
    githubRepo: 'ValeriD/demo',
    patEnvVar: 'DEV_SETUP_GITHUB_PAT',
    baseEgress: ['registry.npmjs.org', 'github.com'],
    projectManifest: { extensions: [] },
    activeAgents: ['claude', 'codex'],
  };

  // Duplicate sidecar service name
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', sidecar: { service: 'cache', image: 'redis:7.4.0' } },
      { name: 'k2', description: 'k2', sidecar: { service: 'cache', image: 'valkey/valkey:8.0.0' } },
    ],
  }), /sidecar service "cache"/i);

  // Duplicate injectRoute ID (between two kits)
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', injectRoutes: [{ id: 'api', upstream: 'https://a.example.com', auth: { type: 'bearer', tokenEnv: 'A_TOK' } }] },
      { name: 'k2', description: 'k2', injectRoutes: [{ id: 'api', upstream: 'https://b.example.com', auth: { type: 'bearer', tokenEnv: 'B_TOK' } }] },
    ],
  }), /injectRoute.*"api"/i);

  // injectRoute colliding with base github route
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', injectRoutes: [{ id: 'github', upstream: 'https://github.com', auth: { type: 'bearer', tokenEnv: 'G_TOK' } }] },
    ],
  }), /injectRoute.*"github"/i);

  // Conflicting devEnv value
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', devEnv: { SHARED_URL: 'http://one:3000' } },
      { name: 'k2', description: 'k2', devEnv: { SHARED_URL: 'http://two:3000' } },
    ],
  }), /devEnv.*"SHARED_URL"/i);

  // Identical devEnv value across two kits is allowed
  const sameVal = mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', devEnv: { SHARED_URL: 'http://one:3000' } },
      { name: 'k2', description: 'k2', devEnv: { SHARED_URL: 'http://one:3000' } },
    ],
  });
  assert.equal(sameVal.devEnv.SHARED_URL, 'http://one:3000');

  // Duplicate MCP server name across kit and project
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', extensions: [{ kind: 'mcp', name: 'dup-mcp', agents: ['claude'], source: { npm: '@acme/a', version: '1.0.0' } }] },
    ],
    projectManifest: {
      extensions: [{ kind: 'mcp', name: 'dup-mcp', agents: ['claude'], source: { npm: '@acme/b', version: '1.0.0' } }],
    },
  }), /MCP server name "dup-mcp"/i);

  // Duplicate skill name across two kits
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', extensions: [{ kind: 'skill', name: 'same-skill', agents: ['claude'], source: { github: 'acme/kit-skills', path: 'skills/cf-workers', sha: sha['kit-skills'] } }] },
      { name: 'k2', description: 'k2', extensions: [{ kind: 'skill', name: 'same-skill', agents: ['claude'], source: { github: 'acme/kit-skills', path: 'skills/pw-helper', sha: sha['kit-skills'] } }] },
    ],
  }), /skill name "same-skill"/i);

  // INV-3: aliased host-env expansion in devEnv and sidecar.environment fail closed
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'leak-dev', description: 'leaks secret via alias', devEnv: { ALIAS_TOK: '${CLOUDFLARE_API_TOKEN:-}' } },
    ],
  }), /INV-3/i);
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'leak-sidecar', description: 'leaks secret to sidecar', sidecar: { service: 'worker', image: 'alpine:3.20', environment: { SECRET: '${CLOUDFLARE_API_TOKEN:-}' } } },
    ],
  }), /INV-3/i);

  // INV-4: githubRepo dots are escaped and regex metacharacters are rejected
  const dotted = mergeAssembly({ ...baseArgs, githubRepo: 'ValeriD/my.repo', kits: [] });
  const ghRoute = dotted.injectRoutes.find((r) => r.id === 'github');
  assert.equal(ghRoute.allowedPathRegex, '^/ValeriD/my\\.repo(\\.git)?/(info/refs|git-upload-pack|git-receive-pack)$');
  assert.throws(() => mergeAssembly({ ...baseArgs, githubRepo: 'ValeriD/.*', kits: [] }), /invalid githubRepo/i);

  // Base/Variant stdio MCPs are included in mergeAssembly and trigger hasGateway
  const withVariantMcp = mergeAssembly({
    ...baseArgs,
    variantManifest: {
      extensions: [{ kind: 'mcp', name: 'variant-mcp', agents: ['claude'], source: { npm: '@acme/v-mcp', version: '1.0.0' } }],
    },
    kits: [],
  });
  assert.equal(withVariantMcp.hasGateway, true);
});

// ---------- 4. Omitting mcp-gateway when zero stdio MCPs exist + full multi-Kit assembly + clean add/remove diff ----------

test('assembleProject omits mcp-gateway when zero stdio MCPs exist, adds Kits cleanly, and removing Kits restores exact baseline', () => {
  const proj = mkdtempSync(join(root, 'lifecycle-proj-'));
  writeFileSync(join(proj, 'package.json'), JSON.stringify({
    name: 'demo',
    devDependencies: { '@playwright/test': '1.52.0' },
  }));

  const common = {
    repo: REPO,
    kitsDir: customKitsDir,
    variant: 'node',
    projectDir: proj,
    image: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    mcpGatewayImage: GATEWAY_IMAGE,
    githubRepo: 'ValeriD/demo-app',
    patEnvVar: 'DEV_SETUP_GITHUB_PAT',
    gitBase,
  };

  // Phase A: Baseline (default claude + codex, zero optional Kits, zero stdio MCPs)
  const baseRes = assembleProject({ ...common, kits: [] });
  assert.equal(baseRes.ok, true);
  assert.equal(baseRes.hasGateway, false);
  assert.deepEqual(baseRes.gatewayServers, []);

  const dcDir = join(proj, '.devcontainer');
  assert.ok(existsSync(join(dcDir, 'docker-compose.yml')));
  assert.ok(existsSync(join(dcDir, 'devcontainer.json')));
  assert.ok(existsSync(join(dcDir, 'generated/egress-proxy.json')));
  assert.ok(!existsSync(join(dcDir, 'generated/mcp-gateway.json')), 'mcp-gateway.json must be omitted when zero stdio MCPs exist');

  const baseCompose = readFileSync(join(dcDir, 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(baseCompose, /mcp-gateway/, 'docker-compose.yml must omit mcp-gateway service when zero stdio MCPs exist');
  assert.match(baseCompose, /sandbox-net:/);
  assert.match(baseCompose, /internal: true/);

  const baselineSnapshot = snapshotTree(dcDir);

  // Phase B: Add playwright (sidecar + stdio MCP) + cloudflare (devFeature + egress + injectRoute + skill)
  const withKits = assembleProject({ ...common, kits: ['playwright', 'cloudflare'] });
  assert.equal(withKits.ok, true);
  assert.equal(withKits.hasGateway, true);
  assert.deepEqual(withKits.gatewayServers, ['playwright']);

  const kitsCompose = readFileSync(join(dcDir, 'docker-compose.yml'), 'utf8');
  assert.match(kitsCompose, /\bmcp-gateway:/, 'mcp-gateway service must be included when stdio MCP exists');
  assert.match(kitsCompose, /\bplaywright:/, 'playwright sidecar must be included');
  assert.match(kitsCompose, /mcr\.microsoft\.com\/playwright:v1\.52\.0-noble/);
  assert.match(kitsCompose, /PW_TEST_CONNECT_WS_ENDPOINT: ws:\/\/playwright:3000\//);
  assert.match(kitsCompose, /CLOUDFLARE_API_BASE_URL: http:\/\/egress-proxy:8080\/cloudflare/);
  // INV-3: CLOUDFLARE_API_TOKEN is expanded from host env ONLY in egress-proxy, and proxy-managed ONLY in dev
  const proxySection = kitsCompose.slice(kitsCompose.indexOf('  egress-proxy:'), kitsCompose.indexOf('  mcp-gateway:'));
  const devSection = kitsCompose.slice(kitsCompose.indexOf('  dev:'));
  assert.match(proxySection, /CLOUDFLARE_API_TOKEN:\s*\$\{CLOUDFLARE_API_TOKEN:-\}/);
  assert.doesNotMatch(devSection, /CLOUDFLARE_API_TOKEN:\s*\$\{/);
  assert.match(devSection, /CLOUDFLARE_API_TOKEN:\s*proxy-managed/);
  assert.match(devSection, /NO_PROXY:.*mcp-gateway.*playwright|NO_PROXY:.*playwright.*mcp-gateway/);

  const kitsDevcontainer = JSON.parse(readFileSync(join(dcDir, 'devcontainer.json'), 'utf8'));
  assert.equal(kitsDevcontainer.dockerComposeFile, 'docker-compose.yml');
  assert.equal(kitsDevcontainer.service, 'dev');
  assert.deepEqual(kitsDevcontainer.features, { './kits/cloudflare/feature': {} });
  assert.equal(kitsDevcontainer.remoteEnv.CLOUDFLARE_API_TOKEN, undefined, 'INV-3: real secret must never be in devcontainer.json remoteEnv');

  const kitsProxy = JSON.parse(readFileSync(join(dcDir, 'generated/egress-proxy.json'), 'utf8'));
  assert.ok(kitsProxy.allowDomains.includes('api.cloudflare.com'));
  assert.ok(kitsProxy.injectRoutes.some((r) => r.id === 'github'));
  assert.ok(kitsProxy.injectRoutes.some((r) => r.id === 'cloudflare' && r.auth.tokenEnv === 'CLOUDFLARE_API_TOKEN'));

  assert.ok(existsSync(join(dcDir, 'generated/mcp-gateway.json')));
  const gwCfg = JSON.parse(readFileSync(join(dcDir, 'generated/mcp-gateway.json'), 'utf8'));
  assert.deepEqual(gwCfg.servers, [{ name: 'playwright', source: { npm: '@playwright/mcp', version: '0.0.28' } }]);
  assert.ok(existsSync(join(dcDir, 'generated/claude/.claude/skills/cf-workers/SKILL.md')));
  assert.ok(existsSync(join(dcDir, 'generated/codex/skills/cf-workers/SKILL.md')));

  // Phase C: Remove playwright and cloudflare -> exact clean diff back to baseline!
  const removed = assembleProject({ ...common, kits: [] });
  assert.equal(removed.ok, true);
  assert.equal(removed.hasGateway, false);
  assert.ok(!existsSync(join(dcDir, 'generated/mcp-gateway.json')), 'stale mcp-gateway.json must be removed');
  assert.ok(!existsSync(join(dcDir, 'generated/claude/.claude/skills/cf-workers')), 'stale kit skill must be removed');

  const afterRemoveSnapshot = snapshotTree(dcDir);
  assert.deepEqual(afterRemoveSnapshot, baselineSnapshot, 'removing Kits must leave zero leftover sidecars, egress domains, secret routes, env vars, features, or extensions');

  // Unpinned egress-proxy and mcp-gateway images fail closed
  assert.throws(
    () => assembleProject({ ...common, egressProxyImage: 'ghcr.io/valerid/dev-setup/egress-proxy:latest', kits: [] }),
    /egress-proxy-image.*digest-pinned/i,
  );
  assert.throws(
    () => assembleProject({ ...common, mcpGatewayImage: 'ghcr.io/valerid/dev-setup/mcp-gateway:latest', kits: ['playwright'] }),
    /mcp-gateway-image.*digest-pinned/i,
  );
});

// ---------- 5. CLI dispatch via commands.mjs ----------

test('dev-container assemble CLI subcommand works end-to-end and fails closed on invalid input', async () => {
  const proj = mkdtempSync(join(root, 'cli-proj-'));
  const res = await run([
    'assemble', 'node', proj,
    '--image', DEV_IMAGE,
    '--egress-proxy-image', PROXY_IMAGE,
    '--agent-kits', 'claude',
    '--github-repo', 'ValeriD/cli-demo',
  ], { repo: REPO });

  assert.equal(res.code, 0, JSON.stringify(res.doc));
  assert.equal(res.doc.ok, true);
  assert.deepEqual(res.doc.agentKits, ['claude']);
  assert.equal(res.doc.hasGateway, false);

  const compose = readFileSync(join(proj, '.devcontainer/docker-compose.yml'), 'utf8');
  assert.match(compose, /claude-login:/);
  assert.doesNotMatch(compose, /codex-login:/, 'claude-only assembly must omit codex-login volume');

  const proxy = JSON.parse(readFileSync(join(proj, '.devcontainer/generated/egress-proxy.json'), 'utf8'));
  assert.ok(proxy.allowDomains.includes('anthropic.com'));
  assert.ok(!proxy.allowDomains.includes('openai.com'));

  // Unknown kit fails closed with non-zero exit code
  const bad = await run([
    'assemble', 'node', proj,
    '--image', DEV_IMAGE,
    '--egress-proxy-image', PROXY_IMAGE,
    '--kits', 'nonexistent-kit',
  ], { repo: REPO });
  assert.equal(bad.code, 1);
  assert.equal(bad.doc.ok, false);
  assert.ok(bad.doc.problems?.some((p) => /unknown kit "nonexistent-kit"/i.test(p)), JSON.stringify(bad.doc));
});
