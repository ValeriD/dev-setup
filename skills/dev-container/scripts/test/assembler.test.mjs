// Tier 1 unit & contract tests for Ticket 06:
// Kit manifest schema validation, parameter substitution, multi-Kit merge,
// collision detection, omitting mcp-gateway when zero stdio MCPs exist,
// and clean add/remove diffs. Zero Docker, zero network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assembleProject,
  expandKitSecrets,
  getKitSchema,
  listKits,
  loadKit,
  mergeAssembly,
  renderComposeYaml,
  renderDevDockerfile,
  renderFromDisk,
  resolveKitParams,
  validateKit,
} from '../assembler.mjs';
import { run } from '../commands.mjs';
import {
  composeEnvExpressionsHash, composeEnvPassed, CONFIG_HASH_LABEL, CREATED_FROM_LABEL, createdFromHash, ENV_EXPRESSIONS_LABEL,
} from '../manifests.mjs';
import { makePinnedKitsDir } from '../../../../tests/kit-fixtures.mjs';
import { useFakeNpx } from '../../../../tests/fake-npx.mjs';

const fakeNpx = useFakeNpx();
after(() => fakeNpx.remove());

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@${'sha256:' + 'b'.repeat(64)}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@${'sha256:' + 'c'.repeat(64)}`;

const root = mkdtempSync(join(tmpdir(), 'dc-assembler-'));
const gitBase = join(root, 'git');
const customKitsDir = join(root, 'catalog/kits');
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
    const src = JSON.parse(readFileSync(join(REPO, 'catalog/kits', builtin, 'kit.json'), 'utf8'));
    src.image = `ghcr.io/valerid/dev-setup/kits/${builtin}:${src.version}@sha256:${'f'.repeat(64)}`;
    writeKit(builtin, src);
  }

  writeKit('playwright', {
    name: 'playwright',
    type: 'service',
    version: '1.0.0',
    description: 'Isolated Playwright browser sidecar + MCP server (no Chromium in dev container)',
    params: {
      version: { type: 'string', detectFrom: 'package.json:@playwright/test' },
    },
    sidecar: {
      service: 'playwright',
      image: 'mcr.microsoft.com/playwright:v${param:version}-noble',
      command: ['npx', '-y', 'playwright@${param:version}', 'run-server', '--port', '3000', '--host', '0.0.0.0'],
      networks: ['internal-net'],
      cap_drop: ['ALL'],
      init: true,
    },
    devEnv: {
      PW_TEST_CONNECT_WS_ENDPOINT: 'ws://playwright:3000/',
    },
    egress: [],
    addons: [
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
    type: 'cli',
    version: '4.14.0',
    description: 'Cloudflare wrangler CLI + proxy-injected API token + Cloudflare skill',
    image: `ghcr.io/valerid/dev-setup/kits/cloudflare:4.14.0@${DIGEST}`,
    requiresToolchain: ['node'],
    egress: [],
    secrets: [
      {
        name: 'CLOUDFLARE_API_TOKEN',
        routeId: 'cloudflare',
        upstream: 'https://api.cloudflare.com',
        auth: { type: 'bearer' },
        baseUrlEnv: 'CLOUDFLARE_API_BASE_URL',
        allowedPathRegex: '^/client/v4/.*',
      },
    ],
    addons: [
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

test('catalog/kits/kit.schema.json validates real kits and all catalog/kits/_template/* starters, and listKits ignores _-prefixed dirs', () => {
  assert.equal(getKitSchema().$schema, 'http://json-schema.org/draft-07/schema#');
  const discovered = listKits(REPO);
  for (const expected of ['claude', 'cloudflare', 'codex', 'playwright']) {
    assert.ok(discovered.includes(expected), `listKits must discover "${expected}"`);
  }
  assert.ok(!discovered.includes('_template'), 'listKits must ignore _-prefixed directories');
  assert.throws(() => loadKit(REPO, '_template'), /invalid kit name/i);

  for (const name of discovered) {
    const kit = loadKit(REPO, name);
    assert.equal(kit.name, name);
  }

  for (const kind of ['agent', 'cli', 'service']) {
    const tplPath = join(REPO, 'catalog/kits/_template', kind, 'kit.json');
    const tpl = JSON.parse(readFileSync(tplPath, 'utf8'));
    assert.equal(tpl.type, kind);
    assert.deepEqual(validateKit(tpl, tplPath), [], `catalog/kits/_template/${kind}/kit.json must be valid`);
  }
});

test('validateKit enforces discriminated agent/cli/service rules, overlay pinning, policyPath, and secret invariants', () => {
  const overlayFor = (name, version = '1.0.0') => `ghcr.io/valerid/dev-setup/kits/${name}:${version}@${DIGEST}`;

  // Missing required type-specific fields
  assert.ok(validateKit({ name: 'a', type: 'agent', version: '1.0.0', description: 'a' }).some((p) => /image|loginVolume|policyPath/.test(p)));
  assert.ok(validateKit({ name: 'c', type: 'cli', version: '1.0.0', description: 'c' }).some((p) => /image/.test(p)));
  assert.ok(validateKit({ name: 's', type: 'service', version: '1.0.0', description: 's' }).some((p) => /sidecar/.test(p)));

  // Forbidden legacy & cross-type fields
  for (const [label, kit, expected] of [
    ['legacy devFeature on cli', { name: 'c', type: 'cli', version: '1.0.0', description: 'c', image: overlayFor('c'), devFeature: './feature' }, /devFeature/],
    ['legacy installScript on agent', { name: 'a', type: 'agent', version: '1.0.0', description: 'a', image: overlayFor('a'), loginVolume: { name: 'a', target: '.a' }, policyPath: '/etc/dev-setup/kits/a/p.json', installScript: './install.sh' }, /installScript/],
    ['sidecar on agent', { name: 'a', type: 'agent', version: '1.0.0', description: 'a', image: overlayFor('a'), loginVolume: { name: 'a', target: '.a' }, policyPath: '/etc/dev-setup/kits/a/p.json', sidecar: { service: 'x', image: 'alpine:3.20' } }, /sidecar/],
    ['loginVolume on cli', { name: 'c', type: 'cli', version: '1.0.0', description: 'c', image: overlayFor('c'), loginVolume: { name: 'c', target: '.c' } }, /loginVolume/],
    ['policyPath on service', { name: 's', type: 'service', version: '1.0.0', description: 's', sidecar: { service: 'x', image: 'alpine:3.20' }, policyPath: '/etc/dev-setup/kits/s/p.json' }, /policyPath/],
  ]) {
    const errs = validateKit(kit);
    assert.ok(errs.some((p) => expected.test(p)), `${label}: expected ${expected}, got ${errs.join('\n')}`);
  }

  // Foreign/unscoped overlay rejected by default, allowed with allowLocalImage; mismatched overlay name/version rejected
  const localCli = { name: 'local-cli', type: 'cli', version: '1.0.0', description: 'local', image: 'local/my-cli:dev' };
  assert.ok(validateKit(localCli).some((p) => /ghcr\.io\/valerid\/dev-setup\/kits/i.test(p)));
  assert.deepEqual(validateKit(localCli, '', { allowLocalImage: true }), []);
  const mismatchedOverlay = validateKit({ name: 'c', type: 'cli', version: '2.0.0', description: 'c', image: overlayFor('c', '1.0.0') });
  assert.ok(mismatchedOverlay.some((p) => /must match kit name and version/i.test(p)), mismatchedOverlay.join('\n'));

  // policyPath must stay under /etc/dev-setup/kits/<name>/
  const badPolicy = validateKit({
    name: 'a',
    type: 'agent',
    version: '1.0.0',
    description: 'a',
    image: overlayFor('a'),
    loginVolume: { name: 'a-login', target: '.a' },
    policyPath: '/etc/dev-setup/kits/other/p.json',
  });
  assert.ok(badPolicy.some((p) => /policyPath/i.test(p)), badPolicy.join('\n'));

  // Host-env expansion in devEnv rejected directly by validateKit (INV-3)
  const badDevEnv = validateKit({
    name: 'c',
    type: 'cli',
    version: '1.0.0',
    description: 'c',
    image: overlayFor('c'),
    devEnv: { SECRET: '${HOST_SECRET:-}' },
  });
  assert.ok(badDevEnv.some((p) => /INV-3/i.test(p)), badDevEnv.join('\n'));

  // Sidecar attached to egress-net (INV-1)
  const netProblems = validateKit({
    name: 'bad-net',
    type: 'service',
    version: '1.0.0',
    description: 'violates INV-1',
    sidecar: { service: 'db', image: 'postgres:16.4', networks: ['internal-net', 'egress-net'] },
  });
  assert.ok(netProblems.some((p) => /internal-net|egress-net|networks/i.test(p)), netProblems.join('\n'));

  // Sidecar mounting docker.sock (INV-6)
  const sockProblems = validateKit({
    name: 'bad-sock',
    type: 'service',
    version: '1.0.0',
    description: 'violates INV-6',
    sidecar: { service: 'dind', image: 'docker:27.1', volumes: ['/var/run/docker.sock:/var/run/docker.sock'] },
  });
  assert.ok(sockProblems.some((p) => /docker\.sock/i.test(p)), sockProblems.join('\n'));

  // Reserved sidecar service name
  for (const reserved of ['dev', 'egress-proxy', 'mcp-gateway']) {
    const resProblems = validateKit({
      name: `bad-${reserved}`,
      type: 'service',
      version: '1.0.0',
      description: 'reserved service',
      sidecar: { service: reserved, image: 'alpine:3.20' },
    });
    assert.ok(resProblems.some((p) => /reserved/i.test(p)), resProblems.join('\n'));
  }

  // Unpinned ref in extensions (floating semver range)
  const pinProblems = validateKit({
    name: 'bad-pin',
    type: 'cli',
    version: '1.0.0',
    description: 'floating mcp version',
    image: overlayFor('bad-pin'),
    addons: [
      { kind: 'mcp', name: 'bad', agents: ['claude'], source: { npm: '@acme/mcp', version: '^1.2.3' } },
    ],
  });
  assert.ok(pinProblems.some((p) => /exact version|range/i.test(p)), pinProblems.join('\n'));

  // Invalid secrets[] (reserved healthz/status routeId, non-https upstream, forbidden auth header, intra-kit devEnv collision)
  const secretProblems = validateKit({
    name: 'bad-secret',
    type: 'cli',
    version: '1.0.0',
    description: 'bad secrets',
    image: overlayFor('bad-secret'),
    secrets: [
      { name: 'TOK_A', routeId: 'healthz', upstream: 'https://api.example.com', auth: { type: 'bearer' }, baseUrlEnv: 'DUP_URL' },
      { name: 'TOK_B', routeId: 'status', upstream: 'http://api.example.com', auth: { type: 'header', header: 'Host' }, baseUrlEnv: 'DUP_URL' },
    ],
  });
  assert.ok(secretProblems.some((p) => /healthz/i.test(p)), secretProblems.join('\n'));
  assert.ok(secretProblems.some((p) => /status/i.test(p)), secretProblems.join('\n'));
  assert.ok(secretProblems.some((p) => /https/i.test(p)), secretProblems.join('\n'));
  assert.ok(secretProblems.some((p) => /forbidden auth header/i.test(p)), secretProblems.join('\n'));
  assert.ok(secretProblems.some((p) => /conflicting devEnv "DUP_URL"/i.test(p)), secretProblems.join('\n'));

  // Undeclared ${param:foo}
  const paramProblems = validateKit({
    name: 'bad-param',
    type: 'service',
    version: '1.0.0',
    description: 'undeclared param',
    sidecar: { service: 'svc', image: 'alpine:3.20' },
    devEnv: { FOO: 'v${param:missing}' },
  });
  assert.ok(paramProblems.some((p) => /missing/i.test(p)), paramProblems.join('\n'));
});

test('expandKitSecrets and mergeAssembly handle bearer/basic/header auth, optional baseUrlEnv, requiresToolchain, overlays, loginVolume.target, and hasPrivateAddons without widening allowDomains', () => {
  const secretKit = {
    name: 'multi-api',
    type: 'cli',
    version: '1.2.3',
    description: 'Exercises all 3 auth types and optional baseUrlEnv',
    image: `ghcr.io/valerid/dev-setup/kits/multi-api:1.2.3@${DIGEST}`,
    requiresToolchain: ['node'],
    secrets: [
      {
        name: 'BEARER_TOK',
        routeId: 'svc-bearer',
        upstream: 'https://bearer.example.com',
        auth: { type: 'bearer' },
        baseUrlEnv: 'BEARER_BASE_URL',
        allowedPathRegex: '^/v1/.*',
      },
      {
        name: 'BASIC_PASS',
        routeId: 'svc-basic',
        upstream: 'https://basic.example.com',
        auth: { type: 'basic', username: 'svc-user' },
      },
      {
        name: 'API_KEY',
        routeId: 'svc-header',
        upstream: 'https://header.example.com',
        auth: { type: 'header', header: 'X-Api-Key' },
        baseUrlEnv: 'HEADER_BASE_URL',
      },
    ],
    addons: [
      {
        kind: 'mcp',
        name: 'multi-mcp',
        agents: ['claude'],
        source: { npm: '@acme/multi-mcp', version: '1.0.0' },
        env: ['BEARER_TOK', 'BEARER_BASE_URL', 'API_KEY'],
      },
    ],
  };

  assert.deepEqual(validateKit(secretKit), []);
  const expanded = expandKitSecrets(secretKit);
  assert.deepEqual(expanded.injectRoutes, [
    {
      id: 'svc-bearer',
      upstream: 'https://bearer.example.com',
      allowedPathRegex: '^/v1/.*',
      auth: { type: 'bearer', tokenEnv: 'BEARER_TOK' },
    },
    {
      id: 'svc-basic',
      upstream: 'https://basic.example.com',
      auth: { type: 'basic', username: 'svc-user', passwordEnv: 'BASIC_PASS' },
    },
    {
      id: 'svc-header',
      upstream: 'https://header.example.com',
      auth: { type: 'header', header: 'X-Api-Key', tokenEnv: 'API_KEY' },
    },
  ]);
  assert.deepEqual(expanded.egressProxyEnv, {
    BEARER_TOK: '${BEARER_TOK:-}',
    BASIC_PASS: '${BASIC_PASS:-}',
    API_KEY: '${API_KEY:-}',
  });
  assert.deepEqual(expanded.devEnv, {
    BEARER_TOK: 'proxy-managed',
    BEARER_BASE_URL: 'http://egress-proxy:8080/svc-bearer',
    BASIC_PASS: 'proxy-managed',
    API_KEY: 'proxy-managed',
    HEADER_BASE_URL: 'http://egress-proxy:8080/svc-header',
  });
  assert.deepEqual(expanded.gatewayEnv, {
    BEARER_TOK: 'proxy-managed',
    BEARER_BASE_URL: 'http://egress-proxy:8080/svc-bearer',
    API_KEY: 'proxy-managed',
  });

  const agentKit = loadKit(REPO, 'claude');
  const plan = mergeAssembly({
    toolchain: 'node',
    toolchainUser: 'devuser',
    devImage: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    mcpGatewayImage: GATEWAY_IMAGE,
    baseEgress: ['registry.npmjs.org'],
    kits: [agentKit, secretKit],
    projectManifest: {
      addons: [
        {
          kind: 'skill',
          name: 'priv-skill',
          agents: ['claude'],
          private: true,
          source: { github: 'acme/kit-skills', path: 'skills/cf-workers', sha: sha['kit-skills'] },
        },
      ],
    },
    activeAgents: ['claude'],
  });

  // secrets[].upstream hosts must NOT be added to allowDomains
  for (const host of ['bearer.example.com', 'basic.example.com', 'header.example.com']) {
    assert.ok(!plan.allowDomains.includes(host), `upstream ${host} must not be auto-added to allowDomains`);
  }
  assert.deepEqual(plan.kitImages, [
    { name: 'claude', type: 'agent', image: agentKit.image, policyPath: agentKit.policyPath },
    { name: 'multi-api', type: 'cli', image: secretKit.image },
  ]);
  assert.deepEqual(plan.loginVolumes, [{ name: 'claude-login', containerPath: '/home/devuser/.claude' }]);
  assert.equal(plan.hasPrivateAddons, true);
  assert.deepEqual(plan.gatewayEnv, {
    API_KEY: 'proxy-managed',
    BEARER_BASE_URL: 'http://egress-proxy:8080/svc-bearer',
    BEARER_TOK: 'proxy-managed',
  });

  // requiresToolchain fails closed on mismatch
  assert.throws(
    () => mergeAssembly({
      toolchain: 'python',
      devImage: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      mcpGatewayImage: GATEWAY_IMAGE,
      kits: [secretKit],
    }),
    /requires toolchain node.*got "python"/i,
  );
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
    addons: [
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
    toolchain: 'node',
    devImage: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    mcpGatewayImage: GATEWAY_IMAGE,
    githubRepo: 'ValeriD/demo',
    patEnvVar: 'DEV_SETUP_GITHUB_PAT',
    baseEgress: ['registry.npmjs.org', 'github.com'],
    projectManifest: { addons: [] },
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

  // Duplicate injectRoute ID (between two kits via secrets[])
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', secrets: [{ name: 'A_TOK', routeId: 'api', upstream: 'https://a.example.com', auth: { type: 'bearer' } }] },
      { name: 'k2', description: 'k2', secrets: [{ name: 'B_TOK', routeId: 'api', upstream: 'https://b.example.com', auth: { type: 'bearer' } }] },
    ],
  }), /injectRoute.*"api"/i);

  // injectRoute colliding with base github route
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', secrets: [{ name: 'G_TOK', routeId: 'github', upstream: 'https://github.com', auth: { type: 'bearer' } }] },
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
      { name: 'k1', description: 'k1', addons: [{ kind: 'mcp', name: 'dup-mcp', agents: ['claude'], source: { npm: '@acme/a', version: '1.0.0' } }] },
    ],
    projectManifest: {
      addons: [{ kind: 'mcp', name: 'dup-mcp', agents: ['claude'], source: { npm: '@acme/b', version: '1.0.0' } }],
    },
  }), /MCP server name "dup-mcp"/i);

  // Duplicate skill name across two kits
  assert.throws(() => mergeAssembly({
    ...baseArgs,
    kits: [
      { name: 'k1', description: 'k1', addons: [{ kind: 'skill', name: 'same-skill', agents: ['claude'], source: { github: 'acme/kit-skills', path: 'skills/cf-workers', sha: sha['kit-skills'] } }] },
      { name: 'k2', description: 'k2', addons: [{ kind: 'skill', name: 'same-skill', agents: ['claude'], source: { github: 'acme/kit-skills', path: 'skills/pw-helper', sha: sha['kit-skills'] } }] },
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
    toolchainManifest: {
      addons: [{ kind: 'mcp', name: 'variant-mcp', agents: ['claude'], source: { npm: '@acme/v-mcp', version: '1.0.0' } }],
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
    toolchain: 'node',
    projectDir: proj,
    image: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    mcpGatewayImage: GATEWAY_IMAGE,
    addonBuilderImage: `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`,
    githubRepo: 'ValeriD/demo-app',
    patEnvVar: 'DEV_SETUP_GITHUB_PAT',
  };

  // Phase A: Baseline (default claude + codex, zero optional Kits, zero stdio MCPs)
  const baseRes = assembleProject({ ...common, kits: [] });
  assert.equal(baseRes.ok, true);
  assert.equal(baseRes.hasGateway, false);
  assert.deepEqual(baseRes.gatewayServers, []);

  const dcDir = join(proj, '.devcontainer');
  assert.ok(existsSync(join(dcDir, 'Dockerfile')));
  assert.ok(existsSync(join(dcDir, 'docker-compose.yml')));
  assert.ok(existsSync(join(dcDir, 'devcontainer.json')));
  assert.ok(existsSync(join(dcDir, 'addons.resolved.json')));
  assert.ok(existsSync(join(dcDir, 'egress-proxy.json')));
  assert.ok(!existsSync(join(dcDir, 'mcp-gateway.json')), 'mcp-gateway.json must be omitted when zero stdio MCPs exist');
  assert.ok(!existsSync(join(dcDir, 'generated')), 'ADR-0009 assemble must not emit .devcontainer/generated/');
  assert.ok(!existsSync(join(dcDir, 'features')), 'ADR-0009 assemble must not emit .devcontainer/features/');

  const baseCompose = readFileSync(join(dcDir, 'docker-compose.yml'), 'utf8');
  assert.doesNotMatch(baseCompose, /mcp-gateway/, 'docker-compose.yml must omit mcp-gateway service when zero stdio MCPs exist');
  assert.doesNotMatch(baseCompose, /\.\/generated\//, 'docker-compose.yml must not reference ./generated/');
  assert.doesNotMatch(baseCompose, /git_pat/, 'public-only assembly must omit build.secrets and top-level secrets');
  assert.match(baseCompose, /internal-net:/);
  assert.match(baseCompose, /internal: true/);

  const baseDockerfile = readFileSync(join(dcDir, 'Dockerfile'), 'utf8');
  assert.match(baseDockerfile, /^# syntax=docker\/dockerfile:1\.7\n/);
  assert.doesNotMatch(baseDockerfile, /git_pat/, 'public-only Dockerfile must omit --mount=type=secret,id=git_pat');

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
  assert.equal(kitsDevcontainer.features, undefined);
  assert.equal(kitsDevcontainer.remoteEnv.CLOUDFLARE_API_TOKEN, undefined, 'INV-3: real secret must never be in devcontainer.json remoteEnv');
  // Git identity comes from the dev service's compose environment (fixed when the wrapped `H up` creates the container), not remoteEnv.
  assert.deepEqual(kitsDevcontainer.remoteEnv, {}, 'no git identity (or anything else) in devcontainer.json remoteEnv');
  for (const [k, v] of [['GIT_AUTHOR_NAME', 'GIT_AUTHOR_NAME'], ['GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_EMAIL'], ['GIT_COMMITTER_NAME', 'GIT_AUTHOR_NAME'], ['GIT_COMMITTER_EMAIL', 'GIT_AUTHOR_EMAIL']]) {
    assert.match(devSection, new RegExp(`${k}: \\$\\{${v}:-\\}`), `dev environment passes ${k}`);
    assert.doesNotMatch(proxySection, new RegExp(k), `${k} stays out of egress-proxy`);
  }
  assert.match(devSection, /dev-setups\.env-expressions: [0-9a-f]{64}/, 'dev records a hash of the environment expressions, no values');
  assert.doesNotMatch(kitsCompose.slice(kitsCompose.indexOf('  mcp-gateway:'), kitsCompose.indexOf('  playwright:') > 0 ? kitsCompose.indexOf('  playwright:') : undefined), /\$\{/, 'mcp-gateway holds no host expansions');

  const kitsProxy = JSON.parse(readFileSync(join(dcDir, 'egress-proxy.json'), 'utf8'));
  assert.ok(!kitsProxy.allowDomains.includes('api.cloudflare.com'), 'secrets[].upstream must not be auto-added to allowDomains');
  assert.ok(kitsProxy.injectRoutes.some((r) => r.id === 'github'));
  assert.ok(kitsProxy.injectRoutes.some((r) => r.id === 'cloudflare' && r.auth.tokenEnv === 'CLOUDFLARE_API_TOKEN'));

  assert.ok(existsSync(join(dcDir, 'mcp-gateway.json')));
  const gwCfg = JSON.parse(readFileSync(join(dcDir, 'mcp-gateway.json'), 'utf8'));
  const { packages } = JSON.parse(readFileSync(join(dcDir, 'addons.lock.json'), 'utf8'));
  assert.deepEqual(gwCfg.servers, [{ name: 'playwright', source: { npm: '@playwright/mcp', version: '0.0.28' }, lockfile: packages['@playwright/mcp@0.0.28'] }]);
  const resolvedExt = JSON.parse(readFileSync(join(dcDir, 'addons.resolved.json'), 'utf8'));
  assert.ok(resolvedExt.addons.some((e) => e.kind === 'skill' && e.name === 'cf-workers'));

  // Phase C: Remove playwright and cloudflare -> exact clean diff back to baseline!
  const removed = assembleProject({ ...common, kits: [] });
  assert.equal(removed.ok, true);
  assert.equal(removed.hasGateway, false);
  assert.ok(!existsSync(join(dcDir, 'mcp-gateway.json')), 'stale mcp-gateway.json must be removed');
  const resolvedAfterRemove = JSON.parse(readFileSync(join(dcDir, 'addons.resolved.json'), 'utf8'));
  assert.ok(!resolvedAfterRemove.addons.some((e) => e.name === 'cf-workers'), 'stale kit skill must be removed');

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
  assert.throws(
    () => assembleProject({ ...common, addonBuilderImage: 'ghcr.io/valerid/dev-setup/addon-builder:latest', kits: [] }),
    /addon-builder-image.*digest-pinned/i,
  );
  assert.throws(
    () => assembleProject({ ...common, addonBuilderImage: `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'0'.repeat(64)}`, kits: [] }),
    /addon-builder-image.*digest-pinned/i,
  );

  // Tagged core/images.json and catalog/kits/*/kit.json refs resolve via resolveImage and fail closed on resolver error
  const resolveProj = mkdtempSync(join(root, 'resolve-proj-'));
  const resolvedCalls = [];
  const resolvedRes = assembleProject({
    repo: REPO,
    toolchain: 'node',
    projectDir: resolveProj,
    image: DEV_IMAGE,
    githubRepo: 'ValeriD/demo-app',
    kits: ['claude'],
    resolveImage: (ref) => {
      resolvedCalls.push(ref);
      const base = ref.replace(/:latest$/, '');
      return { ok: true, image: `${base}@sha256:${'e'.repeat(64)}` };
    },
  });
  assert.equal(resolvedRes.ok, true);
  assert.ok(resolvedCalls.some((r) => r.includes('egress-proxy:latest')));
  assert.ok(resolvedCalls.some((r) => r.includes('addon-builder:latest')));
  assert.ok(resolvedCalls.some((r) => r.includes('kits/claude:')));
  assert.match(readFileSync(join(resolveProj, '.devcontainer/Dockerfile'), 'utf8'), /kits\/claude:[^@\s]+@sha256:e{64}/);

  const unresolved = mkdtempSync(join(root, 'unresolved-proj-'));
  assert.throws(
    () =>
      assembleProject({
        repo: REPO,
        toolchain: 'node',
        projectDir: unresolved,
        image: DEV_IMAGE,
        githubRepo: 'ValeriD/demo-app',
        kits: ['claude'],
        resolveImage: () => ({ ok: false, error: 'cosign signature missing' }),
      }),
    /cosign signature missing/,
  );
  assert.deepEqual(readdirSync(unresolved), [], 'a failed resolution writes nothing');
});

// ---------- 5. CLI dispatch via commands.mjs ----------

test('dev-container assemble CLI subcommand works end-to-end and fails closed on invalid input', async () => {
  const proj = mkdtempSync(join(root, 'cli-proj-'));
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const res = await run([
      'assemble', 'node', proj,
      '--image', DEV_IMAGE,
      '--egress-proxy-image', PROXY_IMAGE,
      '--addon-builder-image', `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`,
      '--kits', 'claude',
      '--github-repo', 'ValeriD/cli-demo',
    ], { repo: REPO, kitsDir: pinnedKits });

    assert.equal(res.code, 0, JSON.stringify(res.doc));
    assert.equal(res.doc.ok, true);
    assert.deepEqual(res.doc.agents, ['claude']);
    assert.equal(res.doc.hasGateway, false);

    const compose = readFileSync(join(proj, '.devcontainer/docker-compose.yml'), 'utf8');
    assert.match(compose, /claude-login:/);
    assert.doesNotMatch(compose, /codex-login:/, 'claude-only assembly must omit codex-login volume');

    const proxy = JSON.parse(readFileSync(join(proj, '.devcontainer/egress-proxy.json'), 'utf8'));
    assert.ok(proxy.allowDomains.includes('anthropic.com'));
    assert.ok(!proxy.allowDomains.includes('openai.com'));

    const dockerfile = readFileSync(join(proj, '.devcontainer/Dockerfile'), 'utf8');
    assert.match(dockerfile, /kits\/claude:/);
    assert.doesNotMatch(dockerfile, /kits\/codex:/, 'claude-only Dockerfile must omit codex overlay');

    // Unknown kit fails closed with non-zero exit code
    const bad = await run([
      'assemble', 'node', proj,
      '--image', DEV_IMAGE,
      '--egress-proxy-image', PROXY_IMAGE,
      '--addon-builder-image', `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`,
      '--kits', 'nonexistent-kit',
    ], { repo: REPO, kitsDir: pinnedKits });
    assert.equal(bad.code, 1);
    assert.equal(bad.doc.ok, false);
    assert.ok(bad.doc.problems?.some((p) => /unknown kit "nonexistent-kit"/i.test(p)), JSON.stringify(bad.doc));
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});

// ---------- 6. ADR-0009 Dockerfile rendering, conditional git_pat, legacy cleanup, zero host git ----------

test('renderDevDockerfile and compose-render emit conditional git_pat secrets and assembleProject runs with zero host git', () => {
  const extBuilderImg = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
  const claudeOverlay = `ghcr.io/valerid/dev-setup/kits/claude:2.1.310@sha256:${'e'.repeat(64)}`;
  const cfOverlay = `ghcr.io/valerid/dev-setup/kits/cloudflare:4.171.0@sha256:${'f'.repeat(64)}`;

  const basePlan = {
    toolchain: 'node',
    toolchainUser: 'node',
    devImage: DEV_IMAGE,
    egressProxyImage: PROXY_IMAGE,
    addonBuilderImage: extBuilderImg,
    patEnvVar: 'CUSTOM_PAT',
    addonsPatEnvVar: 'CUSTOM_ADDONS_PAT',
    activeAgents: ['claude'],
    kitImages: [
      { name: 'claude', type: 'agent', image: claudeOverlay, policyPath: '/etc/dev-setup/kits/claude/managed-settings.json' },
      { name: 'cloudflare', type: 'cli', image: cfOverlay },
    ],
    sidecars: [],
    injectRoutes: [],
    egressProxyEnv: {},
    devEnv: { HTTPS_PROXY: 'http://egress-proxy:3128' },
    loginVolumes: [{ name: 'claude-login', containerPath: '/home/node/.claude' }],
    allowDomains: [],
    hasGateway: false,
    hasPrivateAddons: false,
  };

  const publicDf = renderDevDockerfile(basePlan);
  const publicCompose = renderComposeYaml(basePlan);
  assert.match(publicDf, /^# syntax=docker\/dockerfile:1\.7\n/);
  assert.ok(publicDf.indexOf(`FROM ${extBuilderImg} AS addon-builder`) < publicDf.indexOf(`FROM ${DEV_IMAGE}`));
  assert.ok(publicDf.includes(`COPY --from=${claudeOverlay} /etc/dev-setup/kits/ /etc/dev-setup/kits/`));
  assert.ok(!publicDf.includes(`COPY --from=${cfOverlay} /etc/dev-setup/kits/`), 'only agent overlays copy /etc/dev-setup/kits/');
  assert.ok(publicDf.includes(`COPY --from=${claudeOverlay} / /`));
  assert.ok(publicDf.includes(`COPY --from=${cfOverlay} / /`));
  assert.ok(publicDf.includes('COPY --from=addon-builder /out/ /'));
  assert.ok(publicDf.includes('RUN mkdir -p /home/node/.claude && chown node:node /home/node/.claude'));
  assert.doesNotMatch(publicDf, /git_pat/);
  assert.doesNotMatch(publicCompose, /git_pat/);

  const privatePlan = { ...basePlan, hasPrivateAddons: true, loginVolumes: [] };
  const privateDf = renderDevDockerfile(privatePlan);
  const privateCompose = renderComposeYaml(privatePlan);
  assert.match(privateDf, /--mount=type=secret,id=git_pat,required=false/);
  assert.match(privateDf, /--git-pat-file \/run\/secrets\/git_pat/);
  assert.match(privateDf, /test -s \/run\/secrets\/git_pat \|\| echo '[^'\n]*CUSTOM_ADDONS_PAT[^'\n]*' >&2/, 'an empty token names its variable in the build log');
  assert.doesNotMatch(privateDf, /mkdir -p/, 'empty loginVolumes omits mkdir/chown RUN line');
  assert.match(privateCompose, /secrets:\s*\n\s+- git_pat/);
  assert.match(privateCompose, /\nsecrets:\s*\n\s+git_pat:\s*\n\s+environment: CUSTOM_ADDONS_PAT/);

  // assembleProject cleans legacy generated/ and features/ and never invokes host git even for unreachable repos
  const proj = mkdtempSync(join(root, 'private-nogit-'));
  mkdirSync(join(proj, '.devcontainer/generated/claude'), { recursive: true });
  mkdirSync(join(proj, '.devcontainer/features/cloudflare'), { recursive: true });
  writeFileSync(join(proj, '.devcontainer/generated/claude/stale.txt'), 'stale');
  writeFileSync(join(proj, '.devcontainer/features/cloudflare/stale.txt'), 'stale');
  writeFileSync(
    join(proj, '.devcontainer/addons.json'),
    JSON.stringify({
      addons: [
        {
          kind: 'skill',
          name: 'corp-skill',
          agents: ['claude'],
          private: true,
          source: { github: 'unreachable-org/private-skills', path: 'skills/corp', sha: 'a'.repeat(40) },
        },
      ],
    }),
  );

  // Zero-digest Kit overlay always fails closed
  const zeroKits = mkdtempSync(join(root, 'zero-kits-'));
  mkdirSync(join(zeroKits, 'claude'), { recursive: true });
  const claudeKitRaw = readFileSync(join(REPO, 'catalog/kits/claude/kit.json'), 'utf8');
  writeFileSync(
    join(zeroKits, 'claude/kit.json'),
    claudeKitRaw.replace(/@sha256:[0-9a-f]{64}/, `@sha256:${'0'.repeat(64)}`),
  );
  assert.throws(
    () =>
      assembleProject({
        repo: REPO,
        kitsDir: zeroKits,
        toolchain: 'node',
        projectDir: proj,
        image: DEV_IMAGE,
        egressProxyImage: PROXY_IMAGE,
        addonBuilderImage: extBuilderImg,
        kits: ['claude'],
        patEnvVar: 'MY_GH_PAT',
      }),
    /kit "claude" image.*digest-pinned/i,
  );

  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const assembled = assembleProject({
      repo: REPO,
      kitsDir: pinnedKits,
      toolchain: 'node',
      projectDir: proj,
      image: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      addonBuilderImage: extBuilderImg,
      kits: ['claude'],
      patEnvVar: 'MY_GH_PAT',
    });
    assert.equal(assembled.ok, true);
    assert.equal(assembled.hasPrivateAddons, true);
    assert.ok(!existsSync(join(proj, '.devcontainer/generated')), 'legacy generated/ must be removed');
    assert.ok(!existsSync(join(proj, '.devcontainer/features')), 'legacy features/ must be removed');
    assert.match(readFileSync(join(proj, '.devcontainer/Dockerfile'), 'utf8'), /--mount=type=secret,id=git_pat,required=false/);
    const compose = readFileSync(join(proj, '.devcontainer/docker-compose.yml'), 'utf8');
    assert.match(compose, /git_pat:\s*\n\s+environment: DEV_SETUP_ADDONS_GITHUB_PAT\n/);
    assert.doesNotMatch(compose, /environment: MY_GH_PAT/, 'the image build never receives the repository PAT');
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});

const BUILD = { base: `example.com/browser:1.0.0@sha256:${'e'.repeat(64)}`, npm: { server: '1.0.0' }, user: 'app' };
const serviceKit = (sidecar) => ({ name: 'svc', type: 'service', version: '1.0.0', description: 'd', sidecar: { service: 'svc', ...sidecar } });

test('validateKit allows a sidecar in dev\'s network namespace, built from a digest-pinned base', () => {
  assert.deepEqual(validateKit(serviceKit({ build: BUILD, network_mode: 'service:dev' })), []);
});

test('validateKit keeps INV-1: no other network_mode, no unpinned or arbitrary build', () => {
  const shared = { build: BUILD, network_mode: 'service:dev' };
  const rejected = {
    'host network': { build: BUILD, network_mode: 'host' },
    'proxy namespace': { build: BUILD, network_mode: 'service:egress-proxy' },
    'container namespace': { build: BUILD, network_mode: 'container:other' },
    'bridge': { build: BUILD, network_mode: 'bridge' },
    'network_mode with networks': { ...shared, networks: ['internal-net'] },
    'egress-net': { build: BUILD, networks: ['egress-net'] },
    'ports': { ...shared, ports: ['3333:3333'] },
    'privileged': { ...shared, privileged: true },
    'cap_add': { ...shared, cap_add: ['NET_ADMIN'] },
    'no cap_drop': { ...shared, cap_drop: [] },
    'no no-new-privileges': { ...shared, security_opt: ['seccomp=unconfined'] },
    'image and build': { ...shared, image: 'example.com/x:1.0.0' },
    'neither image nor build': { network_mode: 'service:dev' },
    'tag-only base': { build: { ...BUILD, base: 'example.com/browser:1.0.0' } },
    'base with a second line': { build: { ...BUILD, base: `x\nRUN true\nFROM y@sha256:${'e'.repeat(64)}` } },
    'build context': { build: { ...BUILD, context: '..' } },
    'build dockerfile': { build: { ...BUILD, dockerfile: 'Dockerfile' } },
    'floating package': { build: { ...BUILD, npm: { server: '^1.0.0' } } },
    'package with shell syntax': { build: { ...BUILD, npm: { 'server;id': '1.0.0' } } },
    'setup with shell syntax': { build: { ...BUILD, setup: [['server', '&&', 'id']] } },
    'setup with a path': { build: { ...BUILD, setup: [['../../bin/sh']] } },
    'root user': { build: { ...BUILD, user: 'root' } },
    'numeric user': { build: { ...BUILD, user: '0' } },
    'user override': { build: BUILD, user: 'root' },
  };
  for (const [name, sidecar] of Object.entries(rejected)) {
    assert.notDeepEqual(validateKit(serviceKit(sidecar)), [], name);
    // A further sidecar is held to the same rules.
    const further = {
      ...serviceKit({ build: BUILD }),
      params: { v: { type: 'string', default: '2.0.0' } },
      versionSidecar: { param: 'v', unlessMinorOf: '1.0.0', sidecar: { service: 'svc-2', ...sidecar } },
    };
    assert.notDeepEqual(validateKit(further), [], `versionSidecar: ${name}`);
  }
});

test('validateKit refuses requiresKit on a Kit\'s own Add-ons: Kits do not depend on each other', () => {
  const kit = {
    ...loadKit(REPO, 'cloudflare', { kitsDir: customKitsDir }),
    addons: [{ kind: 'skill', agents: ['claude'], source: { github: 'acme/skills', path: 's', sha: 'a'.repeat(40) }, requiresKit: 'playwright' }],
  };
  assert.match(validateKit(kit).join(), /"requiresKit" is not allowed in a Kit/);
});

// ---------- 7. Manifest + lockfile: regeneration without flags ----------

const GITHUB_ORIGIN = 'https://github.com/acme/web-app.git';

/** A resolver that pins every tag to one digest and records what it was asked for. */
function recordingResolver(calls, digit = 'e') {
  return (ref) => {
    calls.push(ref);
    return { ok: true, image: `${ref.replace(/:latest$/, '')}@sha256:${digit.repeat(64)}` };
  };
}
const noResolve = (ref) => assert.fail(`unexpected registry/cosign call for ${ref}`);

function makeProject(files = {}) {
  const dir = mkdtempSync(join(root, 'locked-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}
const originConfig = (url) => `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`;
const readDc = (proj, file) => readFileSync(join(proj, '.devcontainer', file), 'utf8');
const readJsonDc = (proj, file) => JSON.parse(readDc(proj, file));
const writeManifest = (proj, manifest) => {
  mkdirSync(join(proj, '.devcontainer'), { recursive: true });
  writeFileSync(join(proj, '.devcontainer/addons.json'), `${JSON.stringify(manifest, null, 2)}\n`);
};
const editManifest = (proj, edit) => {
  const manifest = readJsonDc(proj, 'addons.json');
  edit(manifest);
  writeManifest(proj, manifest);
};
/** A first run that resolves every tag (core images, and Kit images when unpinned). */
const firstRun = (proj, extra = {}) => assembleProject({
  repo: REPO, kitsDir: customKitsDir, toolchain: 'node', projectDir: proj, image: DEV_IMAGE,
  resolveImage: recordingResolver([]), ...extra,
});
const regenerate = (proj, extra = {}) => assembleProject({ repo: REPO, kitsDir: customKitsDir, projectDir: proj, resolveImage: noResolve, ...extra });

test('a first assemble with Kits, params, repository and PAT variable, then `assemble DIR`, leaves every file byte-identical with no registry call', async () => {
  const proj = makeProject({ 'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.52.0' } }) });
  const first = await run([
    'assemble', 'node', proj, '--image', DEV_IMAGE, '--egress-proxy-image', PROXY_IMAGE,
    '--mcp-gateway-image', GATEWAY_IMAGE, '--addon-builder-image', `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`,
    '--kits', 'playwright,cloudflare', '--param', 'playwright.version=1.55.1',
    '--github-repo', 'acme/web-app', '--pat-env-var', 'MY_REPO_PAT', '--gateway-url', 'http://mcp-gateway:9000',
  ], { repo: REPO, kitsDir: customKitsDir });
  assert.equal(first.code, 0, JSON.stringify(first.doc));
  const before = snapshotTree(join(proj, '.devcontainer'));

  const manifest = JSON.parse(before['addons.json']);
  assert.deepEqual(Object.keys(manifest), ['$schema', 'toolchain', 'kits', 'addons', 'githubRepo', 'patEnvVar']);
  assert.deepEqual(manifest.kits, [{ name: 'playwright', params: { version: '1.55.1' } }, { name: 'cloudflare' }]);
  assert.equal(manifest.githubRepo, 'acme/web-app');
  assert.equal(manifest.patEnvVar, 'MY_REPO_PAT');

  const lock = JSON.parse(before['addons.lock.json']);
  assert.equal(lock.version, 1);
  assert.match(lock.inputHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(lock.images), ['toolchain', 'egressProxy', 'addonBuilder', 'mcpGateway']);
  assert.equal(lock.toolchain.remoteUser, 'node');
  assert.deepEqual(Object.keys(lock.kits), ['claude', 'codex', 'playwright', 'cloudflare']);
  assert.equal(lock.gatewayUrl, 'http://mcp-gateway:9000');

  assert.equal(regenerate(proj).ok, true);
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
  const cli = await run(['assemble', proj], { repo: REPO, kitsDir: customKitsDir });
  assert.equal(cli.code, 0, JSON.stringify(cli.doc));
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
});

test('tagged images are resolved once, and a hand-formatted manifest is not rewritten', () => {
  const proj = makeProject();
  const manifestText = '{ "kits": ["claude"],   "addons": [] }\n';
  mkdirSync(join(proj, '.devcontainer'));
  writeFileSync(join(proj, '.devcontainer/addons.json'), manifestText);
  const calls = [];
  firstRun(proj, { resolveImage: recordingResolver(calls) });
  assert.deepEqual(calls, ['ghcr.io/valerid/dev-setup/egress-proxy:latest', 'ghcr.io/valerid/dev-setup/addon-builder:latest']);
  assert.deepEqual(readJsonDc(proj, 'addons.json'), { kits: ['claude'], addons: [], toolchain: 'node' });

  const recorded = readDc(proj, 'addons.json').replace('"claude"\n  ]', '"claude" ]');
  writeFileSync(join(proj, '.devcontainer/addons.json'), recorded);
  regenerate(proj);
  assert.equal(readDc(proj, 'addons.json'), recorded);
});

test('with a lockfile, changing Kit, Base, Toolchain or core/images.json in the checkout changes nothing', () => {
  const checkout = mkdtempSync(join(root, 'checkout-'));
  for (const dir of ['core', 'catalog/toolchains']) cpSync(join(REPO, dir), join(checkout, dir), { recursive: true });
  cpSync(customKitsDir, join(checkout, 'catalog/kits'), { recursive: true });
  const proj = makeProject();
  assembleProject({ repo: checkout, toolchain: 'node', projectDir: proj, image: DEV_IMAGE, kits: ['cloudflare'], resolveImage: recordingResolver([]) });
  const before = snapshotTree(join(proj, '.devcontainer'));

  const edit = (file, change) => {
    const doc = JSON.parse(readFileSync(join(checkout, file), 'utf8'));
    change(doc);
    writeFileSync(join(checkout, file), JSON.stringify(doc));
  };
  edit('catalog/kits/cloudflare/kit.json', (kit) => { kit.egress = ['changed.example.com']; });
  edit('catalog/kits/claude/kit.json', (kit) => { kit.devEnv = { CHANGED: '1' }; });
  edit('core/base/addons.json', (m) => { m.egress = [...(m.egress ?? []), 'base.example.com']; });
  edit('catalog/toolchains/node/addons.json', (m) => { m.egress = [...(m.egress ?? []), 'toolchain.example.com']; });
  edit('core/images.json', (images) => { images.egressProxy = 'ghcr.io/valerid/dev-setup/egress-proxy:next'; });
  writeFileSync(join(checkout, 'catalog/toolchains/node/devcontainer.json'), '{ "remoteUser": "other" }');

  assert.equal(assembleProject({ repo: checkout, projectDir: proj, resolveImage: noResolve }).ok, true);
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
  rmSync(join(checkout, 'catalog'), { recursive: true, force: true });
  rmSync(join(checkout, 'core'), { recursive: true, force: true });
  assert.equal(assembleProject({ repo: checkout, projectDir: proj, resolveImage: noResolve }).ok, true, 'nothing is read from the checkout');
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
});

test('adding a Kit resolves only what it needs, keeps every pin, and a failed resolution writes nothing', () => {
  const kitsDir = mkdtempSync(join(root, 'tagged-kits-'));
  cpSync(customKitsDir, kitsDir, { recursive: true });
  const cf = JSON.parse(readFileSync(join(kitsDir, 'cloudflare/kit.json'), 'utf8'));
  cf.image = 'ghcr.io/valerid/dev-setup/kits/cloudflare:4.14.0';
  writeFileSync(join(kitsDir, 'cloudflare/kit.json'), JSON.stringify(cf));

  const proj = makeProject();
  firstRun(proj, { kitsDir });
  const pins = readJsonDc(proj, 'addons.lock.json').images;
  editManifest(proj, (m) => { m.kits = [{ name: 'cloudflare' }]; });
  const before = snapshotTree(join(proj, '.devcontainer'));

  assert.throws(() => regenerate(proj, { kitsDir, resolveImage: () => ({ ok: false, error: 'cosign signature missing' }) }), /cosign signature missing/);
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);

  const calls = [];
  regenerate(proj, { kitsDir, resolveImage: recordingResolver(calls, '9') });
  assert.deepEqual(calls, ['ghcr.io/valerid/dev-setup/kits/cloudflare:4.14.0']);
  const lock = readJsonDc(proj, 'addons.lock.json');
  assert.deepEqual(lock.images, pins);
  assert.equal(lock.kits.cloudflare.image, `ghcr.io/valerid/dev-setup/kits/cloudflare:4.14.0@sha256:${'9'.repeat(64)}`);

  // The first stdio MCP server needs the gateway image, and only that.
  editManifest(proj, (m) => { m.addons = [{ kind: 'mcp', name: 'docs', agents: ['claude'], source: { npm: 'docs-mcp', version: '1.0.0' } }]; });
  const gatewayCalls = [];
  regenerate(proj, { kitsDir, resolveImage: recordingResolver(gatewayCalls, '8') });
  assert.deepEqual(gatewayCalls, ['ghcr.io/valerid/dev-setup/mcp-gateway:latest']);
});

test('remoteEnv is generated from every declared Secret and hostEnv, and Secrets the Egress Proxy holds stay out of dev', () => {
  const proj = makeProject();
  writeManifest(proj, {
    toolchain: 'node',
    kits: ['cloudflare'],
    secrets: ['BUILD_KEY', 'CLOUDFLARE_API_TOKEN'],
    hostEnv: { API_TOKEN: 'MY_HOST_API_TOKEN', CLOUDFLARE_API_TOKEN: 'MY_CF_TOKEN' },
    addons: [
      { kind: 'mcp', name: 'docs', agents: ['claude'], source: { npm: 'docs-mcp', version: '1.0.0' }, env: ['API_TOKEN'] },
      { kind: 'mcp-remote', name: 'search', agents: ['claude'], url: 'https://search.example.com/mcp', bearerTokenEnv: 'SEARCH_TOKEN', egress: ['search.example.com'] },
    ],
  });
  const res = firstRun(proj);
  const expected = {
    API_TOKEN: '${localEnv:MY_HOST_API_TOKEN}',
    BUILD_KEY: '${localEnv:BUILD_KEY}',
    SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}',
  };
  assert.deepEqual(readJsonDc(proj, 'devcontainer.json').remoteEnv, expected);
  assert.deepEqual(res.secrets.sort(), ['API_TOKEN', 'BUILD_KEY', 'CLOUDFLARE_API_TOKEN', 'SEARCH_TOKEN']);
  assert.match(readDc(proj, 'docker-compose.yml'), /CLOUDFLARE_API_TOKEN: \$\{MY_CF_TOKEN:-\}/);
  regenerate(proj);
  assert.deepEqual(readJsonDc(proj, 'devcontainer.json').remoteEnv, expected);

  const before = snapshotTree(join(proj, '.devcontainer'));
  for (const host of ['MY_CF_TOKEN', 'DEV_SETUP_GITHUB_PAT']) {
    editManifest(proj, (m) => { m.hostEnv.API_TOKEN = host; });
    assert.throws(() => regenerate(proj), /INV-3 violation: Secret API_TOKEN/);
  }
  editManifest(proj, (m) => { m.hostEnv.API_TOKEN = 'MY_HOST_API_TOKEN'; });
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
});

test('the GitHub route follows the origin in .git/config (HTTPS or SSH), githubRepo wins, and without either no route is written', () => {
  const route = (proj) => readJsonDc(proj, 'egress-proxy.json').injectRoutes.find((r) => r.id === 'github');
  for (const url of [
    GITHUB_ORIGIN,
    'https://x-access-token:s3cret@github.com/acme/web-app',
    'git@github.com:acme/web-app.git',
    'ssh://git@github.com/acme/web-app.git',
    'ssh://git@ssh.github.com:443/acme/web-app.git',
  ]) {
    const proj = makeProject({ '.git/config': originConfig(url) });
    const res = firstRun(proj);
    assert.equal(res.githubRepo, 'acme/web-app', url);
    assert.match(route(proj).allowedPathRegex, /^\^\/acme\/web-app\(/, url);
    assert.equal(res.warnings, undefined);
    assert.equal(readJsonDc(proj, 'addons.json').githubRepo, undefined, 'the default is not written');
  }

  const override = makeProject({ '.git/config': originConfig(GITHUB_ORIGIN) });
  firstRun(override, { githubRepo: 'acme/other' });
  assert.equal(readJsonDc(override, 'addons.json').githubRepo, 'acme/other');
  regenerate(override);
  assert.match(route(override).allowedPathRegex, /acme\/other/);
  firstRun(override, { githubRepo: 'acme/web-app' });
  assert.equal(readJsonDc(override, 'addons.json').githubRepo, undefined, 'back to the detected repository: the override goes');

  for (const files of [{}, { '.git/config': originConfig('git@gitlab.com:acme/web-app.git') }, { '.git/config': '[core]\n' }]) {
    const proj = makeProject(files);
    const res = firstRun(proj);
    assert.equal(res.githubRepo, null);
    assert.equal(route(proj), undefined);
    assert.doesNotMatch(readDc(proj, 'docker-compose.yml'), /DEV_SETUP_GITHUB_PAT: \$\{|owner\/repo/);
    assert.match(res.warnings.join(), /no GitHub route was written.*"githubRepo": "<owner>\/<repo>"/);
  }
});

test('a .git file (worktree or submodule) is followed to its config, or reported, never misread', () => {
  const main = makeProject({ '.git/config': originConfig(GITHUB_ORIGIN), '.git/worktrees/wt/commondir': '../..\n' });
  const worktree = makeProject({ '.git': `gitdir: ${join(main, '.git/worktrees/wt')}\n` });
  assert.equal(firstRun(worktree).githubRepo, 'acme/web-app');

  const parent = makeProject({ '.git/config': originConfig('git@github.com:acme/parent.git'), '.git/modules/sub/config': originConfig('git@github.com:acme/sub.git'), 'sub/.git': 'gitdir: ../.git/modules/sub\n' });
  assert.equal(firstRun(join(parent, 'sub')).githubRepo, 'acme/sub');

  for (const pointer of ['gitdir: /nonexistent/gitdir\n', 'garbage\n']) {
    const res = firstRun(makeProject({ '.git': pointer }));
    assert.equal(res.githubRepo, null);
    assert.match(res.warnings.join(), /\.git is a file.*githubRepo/);
  }
});

test('kits[] entries of one Kit collapse, conflicting params are an error, and --param settles them', () => {
  const proj = makeProject();
  const kits = [{ name: 'playwright', preset: 'frontend', params: { version: '1.52.0' } }, { name: 'playwright' }];
  writeManifest(proj, { toolchain: 'node', kits, addons: [] });
  const res = firstRun(proj);
  assert.deepEqual(res.kits, ['claude', 'codex', 'playwright']);
  assert.deepEqual(res.params, { playwright: { version: '1.52.0' } });

  editManifest(proj, (m) => { m.kits[1].params = { version: '1.53.0' }; });
  const before = snapshotTree(join(proj, '.devcontainer'));
  assert.throws(() => regenerate(proj), /kit "playwright": conflicting params "version"/);
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
  assert.deepEqual(firstRun(proj, { params: { version: '1.54.0' } }).params, { playwright: { version: '1.54.0' } });
  assert.deepEqual(readJsonDc(proj, 'addons.json').kits.map((k) => k.params.version), ['1.54.0', '1.54.0']);

  editManifest(proj, (m) => { m.kits = [{ name: 'playwright', params: { version: '1.54.0', nope: 'x' } }]; });
  assert.throws(() => regenerate(proj), /kit "playwright" has no parameter "nope"/);
});

test('renderFromDisk renders without writing and shows stale files and changed inputs', () => {
  const proj = makeProject({ 'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.52.0' } }) });
  firstRun(proj, { kits: ['playwright'] });
  const before = snapshotTree(join(proj, '.devcontainer'));
  const fresh = renderFromDisk(proj);
  assert.equal(fresh.inputHash, fresh.lockedHash);
  for (const [file, text] of Object.entries(fresh.files)) {
    assert.equal(text, before[file.replace('.devcontainer/', '')] ?? null, file);
  }

  writeFileSync(join(proj, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.53.0' } }));
  const stale = renderFromDisk(proj);
  assert.notEqual(stale.inputHash, stale.lockedHash);
  assert.match(stale.files['.devcontainer/docker-compose.yml'], /playwright:v1\.53\.0-noble/);
  assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before);
  regenerate(proj);
  assert.equal(readJsonDc(proj, 'addons.lock.json').inputHash, stale.inputHash);
});

test('without a lockfile `assemble DIR` fails clearly; it takes no options; a bad lockfile or failing --replace changes nothing', async () => {
  const proj = makeProject({ '.devcontainer/devcontainer.json': '{ "image": "x" }\n', '.devcontainer/addons.json': '{"addons":[]}\n' });
  const before = snapshotTree(proj);
  const res = await run(['assemble', proj], { repo: REPO, kitsDir: customKitsDir });
  assert.equal(res.code, 1);
  assert.match(res.doc.problems.join(), /addons\.lock\.json is missing.*assemble <toolchain>.*--image <ref>/);
  assert.deepEqual(snapshotTree(proj), before);
  await assert.rejects(run(['assemble', proj, '--kits', 'claude'], { repo: REPO }), /takes no options \(got --kits\)/);

  assert.throws(() => firstRun(proj, { kits: ['bogus'], replace: true }), /unknown kit "bogus"/);
  assert.deepEqual(snapshotTree(proj), before);

  // Without --replace, the dev container that is there would be lost silently.
  assert.throws(() => firstRun(proj), /has a dev container without .*assemble <toolchain>.*--image <ref> --replace"/);
  assert.deepEqual(snapshotTree(proj), before);

  firstRun(proj, { kits: ['playwright'], params: { version: '1.52.0' }, replace: true });
  const lock = readJsonDc(proj, 'addons.lock.json');
  lock.kits.playwright.sidecar.volumes = ['/var/run/docker.sock:/var/run/docker.sock'];
  writeFileSync(join(proj, '.devcontainer/addons.lock.json'), JSON.stringify(lock));
  const tampered = snapshotTree(proj);
  assert.throws(() => regenerate(proj), /kits\.playwright: sidecar\.volumes must never mount docker\.sock \(INV-6\)/);
  assert.deepEqual(snapshotTree(proj), tampered);
});

// ---------- The separate add-ons PAT (one-command-setup 03) ----------

const PRIVATE_SKILL = { kind: 'skill', agents: ['claude'], private: true, source: { github: 'acme/private-skills', path: 'skills/corp', sha: 'a'.repeat(40) } };
/** An assembled project with a GitHub route, one private add-on and `edit` applied on top. */
function privateProject(edit = () => {}) {
  const proj = makeProject({ '.git/config': originConfig(GITHUB_ORIGIN) });
  firstRun(proj);
  editManifest(proj, (m) => { m.addons = [PRIVATE_SKILL]; edit(m); });
  return proj;
}

test('with private add-ons only the image build gets the add-ons variable and only the Egress Proxy the repository one', () => {
  const proj = privateProject();
  regenerate(proj);
  const compose = readDc(proj, 'docker-compose.yml');
  assert.match(compose, /\nsecrets:\n  git_pat:\n    environment: DEV_SETUP_ADDONS_GITHUB_PAT\n/);
  assert.match(compose, /DEV_SETUP_GITHUB_PAT: \$\{DEV_SETUP_GITHUB_PAT:-\}/);
  assert.equal(compose.match(/DEV_SETUP_ADDONS_GITHUB_PAT/g).length, 1, 'no service environment names the add-ons token');
  assert.doesNotMatch(readDc(proj, 'devcontainer.json') + readDc(proj, 'egress-proxy.json'), /ADDONS/);
});

test('--addons-pat-env-var is saved like --pat-env-var, and the default is not written', async () => {
  const proj = makeProject();
  const assembleWith = (name) => run([
    'assemble', 'node', proj, '--image', DEV_IMAGE, '--egress-proxy-image', PROXY_IMAGE,
    '--addon-builder-image', `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`, '--addons-pat-env-var', name,
  ], { repo: REPO, kitsDir: customKitsDir });
  assert.equal((await assembleWith('MY_ADDONS_PAT')).code, 0);
  assert.equal(readJsonDc(proj, 'addons.json').addonsPatEnvVar, 'MY_ADDONS_PAT');
  editManifest(proj, (m) => { m.addons = [PRIVATE_SKILL]; });
  regenerate(proj);
  assert.match(readDc(proj, 'docker-compose.yml'), /git_pat:\n    environment: MY_ADDONS_PAT\n/);
  assert.equal((await assembleWith('DEV_SETUP_ADDONS_GITHUB_PAT')).code, 0);
  assert.equal(readJsonDc(proj, 'addons.json').addonsPatEnvVar, undefined);

  const bad = await assembleWith('ghp_0123456789abcdefghij');
  assert.equal(bad.code, 1);
  assert.match(bad.doc.problems.join(), /addonsPatEnvVar/);
});

test('a manifest that would hand the add-ons token to dev or the Egress Proxy, or use one variable for both, is refused', () => {
  const ADDONS = 'DEV_SETUP_ADDONS_GITHUB_PAT';
  const cases = {
    'one variable for both': [(m) => { m.addonsPatEnvVar = 'DEV_SETUP_GITHUB_PAT'; }, /must differ/],
    'repository PAT renamed onto the add-ons one': [(m) => { m.patEnvVar = ADDONS; }, /must differ/],
    'hostEnv into dev': [(m) => { m.secrets = ['API_TOKEN']; m.hostEnv = { API_TOKEN: ADDONS }; }, /INV-3.*dev/],
    'a Secret of that name into dev': [(m) => { m.secrets = [ADDONS]; }, /INV-3.*dev/],
    'a renamed add-ons variable into dev': [(m) => { m.addonsPatEnvVar = 'MY_ADDONS'; m.secrets = ['API_TOKEN']; m.hostEnv = { API_TOKEN: 'MY_ADDONS' }; }, /INV-3.*MY_ADDONS/],
    'hostEnv into the Egress Proxy': [(m) => { m.kits = ['cloudflare']; m.hostEnv = { CLOUDFLARE_API_TOKEN: ADDONS }; }, /INV-3.*egress-proxy/],
    'git identity variable': [(m) => { m.addonsPatEnvVar = 'GIT_AUTHOR_NAME'; }, /INV-3.*dev/],
  };
  for (const [name, [edit, message]] of Object.entries(cases)) {
    const proj = privateProject();
    editManifest(proj, edit);
    const before = snapshotTree(join(proj, '.devcontainer'));
    assert.throws(() => regenerate(proj), message, name);
    assert.deepEqual(snapshotTree(join(proj, '.devcontainer')), before, name);
  }
});

test('the compose file records what its containers are created from, and reads dev\'s environment past a sidecar that depends on dev', () => {
  const proj = makeProject();
  const kitsDir = makePinnedKitsDir(REPO);
  try {
    assembleProject({ repo: REPO, kitsDir, toolchain: 'node', projectDir: proj, image: DEV_IMAGE, egressProxyImage: PROXY_IMAGE, addonBuilderImage: DEV_IMAGE, kits: ['claude', 'playwright'] });
  } finally {
    rmSync(kitsDir, { recursive: true, force: true });
  }
  const compose = () => readDc(proj, 'docker-compose.yml');
  const label = (name) => compose().match(new RegExp(`${name}: (\\S+)`))[1];
  const sha = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

  // The browser sidecar's `depends_on: dev` comes before the `dev` service.
  assert.ok(composeEnvPassed(proj, 'dev').some((e) => e.name === 'GIT_AUTHOR_NAME' && e.hostEnv === 'GIT_AUTHOR_NAME'));
  assert.equal(composeEnvExpressionsHash(proj), label(ENV_EXPRESSIONS_LABEL));

  // Read back from disk, the files hash to the label `dev` carries.
  const onDisk = () => Object.fromEntries(readdirSync(join(proj, '.devcontainer')).map((f) => [`.devcontainer/${f}`, readDc(proj, f)]));
  assert.equal(createdFromHash(readJsonDc(proj, 'addons.json'), onDisk()), label(CREATED_FROM_LABEL));
  assert.equal(label(CONFIG_HASH_LABEL), sha(readDc(proj, 'egress-proxy.json')));

  // A new egress domain changes only a mounted file, so the label is what makes Compose recreate the proxy.
  const before = { proxy: label(CONFIG_HASH_LABEL), dev: label(CREATED_FROM_LABEL) };
  editManifest(proj, (m) => { m.egress = ['new.example.com']; });
  assert.notEqual(createdFromHash(readJsonDc(proj, 'addons.json'), onDisk()), before.dev, 'an edit nothing was generated from yet counts');
  assembleProject({ repo: REPO, projectDir: proj, resolveImage: noResolve });
  assert.notEqual(label(CONFIG_HASH_LABEL), before.proxy);
  assert.notEqual(label(CREATED_FROM_LABEL), before.dev);
});
