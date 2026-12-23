// Tier 1 unit & contract tests for Ticket 07:
// Reference Kits catalog/kits/playwright and catalog/kits/cloudflare, local devFeature staging,
// @playwright/test auto-detection, the browser sidecars, proxy-managed CLOUDFLARE_API_TOKEN, and mcp-gateway wiring.
// Zero Docker, zero network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProject, loadKit, renderFromDisk } from '../skills/dev-container/scripts/assembler.mjs';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { validateConfig as validateGatewayConfig } from '../core/mcp-gateway/config.mjs';
import { addCloudflareMcpFixture, addMcpFixtureKit, makePinnedKitsDir } from './kit-fixtures.mjs';
import { useFakeNpx } from './fake-npx.mjs';

const fakeNpx = useFakeNpx();
after(() => fakeNpx.remove());

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const DEV_IMAGE = `ghcr.io/valerid/dev-setup/node@sha256:${'a'.repeat(64)}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@sha256:${'c'.repeat(64)}`;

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

const EXT_BUILDER_IMAGE = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;

const readKitFile = (name) => readFileSync(join(REPO, 'catalog/kits/playwright', name), 'utf8');
const majorMinor = (v) => v.split('.').slice(0, 2).join('.');

test('catalog/kits/playwright/kit.json validates as a Service Kit with an offline browser sidecar and no MCP server', () => {
  const kit = loadKit(REPO, 'playwright');
  assert.equal(kit.type, 'service');
  assert.deepEqual(kit.requiresToolchain, ['node']);
  assert.equal(kit.params.version.detectFrom, 'package.json:@playwright/test');
  assert.equal(kit.addons, undefined);
  assert.deepEqual(kit.egress, []);
  for (const sidecar of [kit.sidecar, kit.versionSidecar.sidecar]) {
    assert.equal(sidecar.network_mode, 'service:dev');
    assert.equal(sidecar.networks, undefined);
    assert.equal(sidecar.image, undefined);
    assert.match(sidecar.build.base, /^mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[0-9a-f]{64}$/);
    assert.equal(sidecar.build.user, 'pwuser');
    assert.deepEqual(sidecar.cap_drop, ['ALL']);
    assert.deepEqual(sidecar.security_opt, ['no-new-privileges:true']);
    assert.equal(sidecar.command[sidecar.command.indexOf('--host') + 1], '127.0.0.1');
  }
  assert.equal(kit.sidecar.command[kit.sidecar.command.indexOf('--port') + 1], '3333');
  assert.equal(kit.devEnv.PW_TEST_CONNECT_WS_ENDPOINT, 'ws://127.0.0.1:3333/');
});

test('catalog/kits/playwright: playwright-cli and the browser server share one Playwright major.minor', () => {
  const kit = loadKit(REPO, 'playwright');
  const pkg = JSON.parse(readKitFile('package.json'));
  const lock = readKitFile('pnpm-lock.yaml');
  assert.deepEqual(pkg.dependencies, { '@playwright/cli': kit.version });
  assert.match(readKitFile('Dockerfile'), new RegExp(`^ARG VERSION=${kit.version.replaceAll('.', '\\.')}$`, 'm'));

  // What this playwright-cli release bundles, as locked.
  const snapshot = lock.slice(lock.indexOf('\nsnapshots:'));
  const bundled = new RegExp(`'@playwright/cli@${kit.version}':\\s+dependencies:\\s+playwright: (\\S+)`).exec(snapshot)?.[1];
  assert.ok(bundled, `pnpm-lock.yaml must lock @playwright/cli@${kit.version} and its playwright dependency`);

  const server = kit.sidecar.build.npm.playwright;
  assert.equal(majorMinor(bundled), majorMinor(server), `playwright-cli ${kit.version} bundles ${bundled}, but the browser server is ${server}`);
  // Every other copy of the server version agrees with it.
  assert.equal(kit.params.version.default, server);
  assert.equal(kit.versionSidecar.unlessMinorOf, server);
  for (const sidecar of [kit.sidecar, kit.versionSidecar.sidecar]) {
    assert.ok(sidecar.build.base.includes(`:v${server}-noble@`), sidecar.build.base);
    assert.equal(sidecar.build.base, kit.sidecar.build.base);
  }

  const config = JSON.parse(readKitFile('cli.config.json'));
  assert.equal(config.browser.remoteEndpoint, 'ws://127.0.0.1:3333/?browser=chromium');
  assert.equal(kit.devEnv.PLAYWRIGHT_MCP_CONFIG, '/etc/dev-setup/kits/playwright/cli.config.json');
});

/** The top-level blocks under `services:` of a rendered Compose file, by service name. */
function composeServices(compose) {
  const body = compose.slice(compose.indexOf('\nservices:\n') + 11).split(/^(?=\S)/m)[0];
  return Object.fromEntries(body.split(/^(?=  \S)/m).map((block) => [block.match(/^  ([^:]+):/)[1], block]));
}

/** Assemble a project holding `files` (path to JSON value or text) with the playwright Kit. */
function withProject(files, fn) {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-pw-'));
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const write = (path, value) => {
      mkdirSync(dirname(join(proj, path)), { recursive: true });
      writeFileSync(join(proj, path), typeof value === 'string' ? value : JSON.stringify(value));
    };
    for (const [path, value] of Object.entries(files)) write(path, value);
    const assemble = (extra = {}) => assembleProject({
      repo: REPO,
      kitsDir: pinnedKits,
      toolchain: 'node',
      projectDir: proj,
      image: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      mcpGatewayImage: GATEWAY_IMAGE,
      addonBuilderImage: EXT_BUILDER_IMAGE,
      kits: ['playwright'],
      ...extra,
    });
    const read = (name) => readFileSync(join(proj, '.devcontainer', name), 'utf8');
    return fn({ proj, assemble, read, write });
  } finally {
    rmSync(proj, { recursive: true, force: true });
    rmSync(pinnedKits, { recursive: true, force: true });
  }
}

const usesPlaywright = (version) => ({ devDependencies: { '@playwright/test': version } });

test('playwright: a matching project gets one locally built sidecar in dev\'s network namespace', () => {
  const server = loadKit(REPO, 'playwright').sidecar.build.npm.playwright;
  // Another patch of the same major.minor still needs only one server.
  const samePatchLine = `${majorMinor(server)}.9`;
  withProject({ 'package.json': usesPlaywright(samePatchLine) }, ({ assemble, read }) => {
    const res = assemble();
    assert.deepEqual(res.sidecars, ['playwright']);
    assert.ok(res.files.includes('.devcontainer/sidecar-playwright.Dockerfile'));
    const compose = read('docker-compose.yml');
    const { playwright, dev } = composeServices(compose);
    assert.match(playwright, /network_mode: service:dev/);
    assert.doesNotMatch(playwright, /networks:|egress-net|image:/);
    assert.match(playwright, /dockerfile: sidecar-playwright\.Dockerfile/);
    assert.match(playwright, /pull_policy: build/);
    assert.match(playwright, /depends_on:\n      dev:\n        condition: service_started\n        restart: true/);
    assert.match(playwright, /networkInterfaces\(\)\.eth0/);
    assert.match(dev, /PW_TEST_CONNECT_WS_ENDPOINT: ws:\/\/127\.0\.0\.1:3333\//);
    assert.match(dev, /PLAYWRIGHT_MCP_CONFIG: \/etc\/dev-setup\/kits\/playwright\/cli\.config\.json/);
    assert.match(dev, /NO_PROXY: "?localhost,127\.0\.0\.1,egress-proxy"?\n/);
    assert.doesNotMatch(dev, /playwright:\n\s+condition/);

    const dockerfile = read('sidecar-playwright.Dockerfile');
    assert.match(dockerfile, /^FROM mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[0-9a-f]{64}$/m);
    assert.ok(dockerfile.includes(`printf '%s\\n' '{"private":true,"dependencies":{"playwright":"${server}"}}' > package.json`), dockerfile);
    assert.match(dockerfile, /^COPY sidecar-playwright\.pnpm-lock\.yaml pnpm-lock\.yaml$/m);
    assert.match(dockerfile, /pnpm install --frozen-lockfile --config\.node-linker=hoisted/);
    assert.equal(read('sidecar-playwright.pnpm-lock.yaml'), JSON.parse(read('addons.lock.json')).packages[`playwright@${server}`]);
    assert.match(dockerfile, /pnpm_config_trust_policy=no-downgrade/);
    assert.match(dockerfile, /^USER pwuser$/m);
    assert.doesNotMatch(dockerfile, /playwright install/);
  });
});

test('playwright: another major.minor adds a second server for project tests, and going back removes it', () => {
  withProject({ 'package.json': usesPlaywright('1.62.1') }, ({ proj, assemble, read, write }) => {
    const res = assemble();
    assert.deepEqual(res.sidecars, ['playwright', 'playwright-project']);
    assert.deepEqual(res.params, { playwright: { version: '1.62.1' } });
    const { playwright, 'playwright-project': second, dev } = composeServices(read('docker-compose.yml'));
    assert.match(playwright, /'?3333'?/);
    assert.match(second, /network_mode: service:dev/);
    assert.match(second, /"3334"/);
    assert.match(second, /127\.0\.0\.1:3334\//);
    assert.match(dev, /PW_TEST_CONNECT_WS_ENDPOINT: ws:\/\/127\.0\.0\.1:3334\//);
    assert.match(dev, /NO_PROXY: "?localhost,127\.0\.0\.1,egress-proxy"?\n/);
    const dockerfile = read('sidecar-playwright-project.Dockerfile');
    assert.match(dockerfile, /"playwright":"1\.62\.1"/);
    assert.match(read('sidecar-playwright-project.pnpm-lock.yaml'), /'playwright@1\.62\.1':/);
    assert.match(dockerfile, /\.\/node_modules\/\.bin\/playwright install/);
    // The server for playwright-cli stays on the Kit's version.
    assert.doesNotMatch(read('sidecar-playwright.Dockerfile'), /1\.62\.1/);

    write('package.json', {});
    const { files, differing, inputHash, lockedHash } = renderFromDisk(proj);
    assert.ok(differing.some((d) => d.file === '.devcontainer/sidecar-playwright-project.Dockerfile' && d.state === 'unexpected'));
    assert.equal(files['.devcontainer/sidecar-playwright-project.Dockerfile'], null, 'a leftover sidecar file is reported');
    assert.notEqual(inputHash, lockedHash);
    assert.deepEqual(assemble().sidecars, ['playwright']);
    assert.ok(!existsSync(join(proj, '.devcontainer/sidecar-playwright-project.Dockerfile')));
    assert.ok(!existsSync(join(proj, '.devcontainer/sidecar-playwright-project.pnpm-lock.yaml')));
    assemble({ kits: [] });
    assert.ok(!existsSync(join(proj, '.devcontainer/sidecar-playwright.Dockerfile')));
  });
});

test('playwright: the version comes from the root and pnpm workspace package.json files', () => {
  const workspace = "packages:\n  - 'apps/*'   # applications\n  - \"tools/**\"\n  - '!tools/legacy/**'\n\ncatalog:\n  - nothing\n";
  const files = {
    'pnpm-workspace.yaml': workspace,
    'package.json': { name: 'root' },
    'apps/web/package.json': usesPlaywright('^1.62.1'),
    'tools/e2e/nested/package.json': usesPlaywright('1.62.1'),
    'tools/legacy/old/package.json': usesPlaywright('1.40.0'),
    'apps/web/node_modules/x/package.json': usesPlaywright('1.41.0'),
    'elsewhere/package.json': usesPlaywright('1.42.0'),
  };
  withProject(files, ({ assemble, write }) => {
    assert.deepEqual(assemble().params, { playwright: { version: '1.62.1' } });

    write('package.json', usesPlaywright('1.63.0'));
    assert.throws(() => assemble(), /conflicting versions of "@playwright\/test": package\.json has 1\.63\.0, apps\/web\/package\.json has 1\.62\.1/);
    write('package.json', {});
    write('tools/e2e/nested/package.json', usesPlaywright('latest'));
    assert.throws(() => assemble(), /from tools\/e2e\/nested\/package\.json: "latest" is not a pinned semver/);

    // An explicit value settles it, and is saved for the next run.
    assert.deepEqual(assemble({ params: { 'playwright.version': '1.63.0' } }).params, { playwright: { version: '1.63.0' } });
    assert.deepEqual(assemble().params, { playwright: { version: '1.63.0' } });
  });
});

test('playwright: a pnpm catalog version is followed, and only folders the workspace can name are walked', () => {
  const workspace = 'packages: ["apps/*"]\ncatalog:\n  "@playwright/test": ^1.62.1 # shared\ncatalogs:\n  next:\n    \'@playwright/test\': 1.63.0\n';
  withProject({
    'pnpm-workspace.yaml': workspace,
    'package.json': {},
    'apps/web/package.json': usesPlaywright('catalog:'),
    'apps/web/deep/package.json': usesPlaywright('1.40.0'),
    'dist/apps/web/package.json': usesPlaywright('1.41.0'),
  }, ({ assemble, write }) => {
    assert.deepEqual(assemble().params, { playwright: { version: '1.62.1' } });
    write('apps/web/package.json', usesPlaywright('catalog:next'));
    assert.deepEqual(assemble().params, { playwright: { version: '1.63.0' } });
    write('apps/web/package.json', usesPlaywright('catalog:gone'));
    assert.throws(() => assemble(), /"catalog:gone" is not a pinned semver/);
  });
});

test('playwright: with no @playwright/test the Kit\'s pinned version is used', () => {
  const server = loadKit(REPO, 'playwright').sidecar.build.npm.playwright;
  for (const files of [{}, { 'package.json': { name: 'no-tests' } }]) {
    withProject(files, ({ assemble }) => {
      const res = assemble();
      assert.deepEqual(res.params, { playwright: { version: server } });
      assert.deepEqual(res.sidecars, ['playwright']);
    });
  }
});

test('catalog/kits/cloudflare/kit.json validates as a typed cli Kit with requiresToolchain and unified secrets[]', () => {
  const kit = loadKit(REPO, 'cloudflare');
  assert.equal(kit.name, 'cloudflare');
  assert.equal(kit.type, 'cli');
  assert.match(kit.version, EXACT_SEMVER);
  assert.equal(kit.image, `ghcr.io/valerid/dev-setup/kits/cloudflare:${kit.version}`);
  assert.deepEqual(kit.requiresToolchain, ['node']);
  assert.deepEqual(kit.egress, []);
  assert.deepEqual(kit.secrets, [
    {
      name: 'CLOUDFLARE_API_TOKEN',
      routeId: 'cloudflare',
      upstream: 'https://api.cloudflare.com',
      auth: { type: 'bearer' },
      baseUrlEnv: 'CLOUDFLARE_API_BASE_URL',
      allowedPathRegex: '^/client/v4/.*',
    },
  ]);

  assert.equal(kit.addons, undefined, 'no MCP server: the only one does not install under ADR-0001');

  assert.ok(!existsSync(join(REPO, 'catalog/kits/cloudflare/feature')), 'catalog/kits/cloudflare/feature/ must be removed');
  const cfDockerfile = readFileSync(join(REPO, 'catalog/kits/cloudflare/Dockerfile'), 'utf8');
  assert.ok(cfDockerfile.includes(`ARG VERSION=${kit.version}`), 'catalog/kits/cloudflare/Dockerfile ARG VERSION must match kit.json');
  assert.match(cfDockerfile, /pnpm install --frozen-lockfile --prod --config\.node-linker=hoisted/);
  const read = (name) => readFileSync(join(REPO, 'catalog/kits/cloudflare', name), 'utf8');
  assert.deepEqual(JSON.parse(read('package.json')).dependencies, { wrangler: kit.version });
  assert.match(read('pnpm-lock.yaml'), new RegExp(`specifier: ${kit.version.replaceAll('.', '\\.')}$`, 'm'));
  assert.match(read('pnpm-workspace.yaml'), /esbuild: false\n {2}workerd: false/);
  assert.match(cfDockerfile, /^FROM scratch$/m);
});

test('assembleProject with a fixture MCP Kit and catalog/kits/cloudflare (given a fixture MCP server) tracks overlays, isolates secrets without widening allowDomains, wires mcp-gateway, and removes cleanly', () => {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-ref-kits-'));
  const pinnedKits = addCloudflareMcpFixture(addMcpFixtureKit(makePinnedKitsDir(REPO)));
  try {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'demo-app', devDependencies: { '@playwright/test': '^1.63.0' } }, null, 2),
    );

    const common = {
      repo: REPO,
      kitsDir: pinnedKits,
      toolchain: 'node',
      projectDir: proj,
      image: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      mcpGatewayImage: GATEWAY_IMAGE,
      addonBuilderImage: EXT_BUILDER_IMAGE,
      githubRepo: 'ValeriD/demo-app',
    };

    // Baseline (no optional kits)
    const baseline = assembleProject({ ...common, kits: [] });
    assert.equal(baseline.ok, true);
    assert.equal(baseline.hasGateway, false);
    const dcDir = join(proj, '.devcontainer');
    assert.ok(!existsSync(join(dcDir, 'features')), 'baseline must not have .devcontainer/features');
    const baselineSnapshot = snapshotTree(dcDir);

    // Enable fixture-mcp + cloudflare
    const assembled = assembleProject({ ...common, kits: ['fixture-mcp', 'cloudflare'] });
    assert.equal(assembled.ok, true);
    assert.equal(assembled.hasGateway, true);
    assert.deepEqual(assembled.sidecars, ['fixture-mcp']);
    assert.deepEqual(assembled.injectRoutes, ['github', 'cloudflare']);
    assert.deepEqual(assembled.kitImages.map((o) => o.name), ['claude', 'codex', 'cloudflare']);
    assert.deepEqual(assembled.gatewayServers.sort(), ['cloudflare', 'fixture']);

    // Verify docker-compose.yml
    const compose = readFileSync(join(dcDir, 'docker-compose.yml'), 'utf8');
    const proxyIdx = compose.indexOf('  egress-proxy:');
    const gwIdx = compose.indexOf('  mcp-gateway:');
    const fxIdx = compose.indexOf('  fixture-mcp:');
    const devIdx = compose.indexOf('  dev:');
    assert.ok(proxyIdx >= 0 && gwIdx > proxyIdx && fxIdx > gwIdx && devIdx > fxIdx);

    const proxySection = compose.slice(proxyIdx, gwIdx);
    const gwSection = compose.slice(gwIdx, fxIdx);
    const fxSection = compose.slice(fxIdx, devIdx);
    const devSection = compose.slice(devIdx);

    // INV-3: CLOUDFLARE_API_TOKEN expanded from host env ONLY in egress-proxy; proxy-managed in dev and mcp-gateway
    assert.match(proxySection, /CLOUDFLARE_API_TOKEN:\s*\$\{CLOUDFLARE_API_TOKEN:-\}/);
    assert.match(gwSection, /CLOUDFLARE_API_TOKEN:\s*proxy-managed/);
    assert.doesNotMatch(gwSection, /CLOUDFLARE_API_TOKEN:\s*\$\{/);
    assert.match(gwSection, /CLOUDFLARE_API_BASE_URL:\s*http:\/\/egress-proxy:8080\/cloudflare/);
    assert.match(gwSection, /FIXTURE_URL:\s*http:\/\/fixture-mcp:8000/);
    assert.match(devSection, /CLOUDFLARE_API_TOKEN:\s*proxy-managed/);
    assert.doesNotMatch(devSection, /CLOUDFLARE_API_TOKEN:\s*\$\{/);
    assert.match(devSection, /CLOUDFLARE_API_BASE_URL:\s*http:\/\/egress-proxy:8080\/cloudflare/);
    assert.match(devSection, /FIXTURE_URL:\s*http:\/\/fixture-mcp:8000/);
    assert.match(devSection, /NO_PROXY:.*mcp-gateway.*fixture-mcp/);

    // A sidecar that declares no hardening gets it by default (INV-1)
    assert.match(fxSection, /- internal-net/);
    assert.doesNotMatch(fxSection, /egress-net/);
    assert.match(fxSection, /- ALL/);
    assert.match(fxSection, /no-new-privileges:true/);

    const devcontainer = JSON.parse(readFileSync(join(dcDir, 'devcontainer.json'), 'utf8'));
    assert.equal(devcontainer.features, undefined);
    assert.equal(devcontainer.remoteEnv.CLOUDFLARE_API_TOKEN, undefined);

    // egress-proxy.json: secrets[] adds injectRoute but does NOT auto-open allowDomains for upstream
    const proxyCfg = JSON.parse(readFileSync(join(dcDir, 'egress-proxy.json'), 'utf8'));
    assert.ok(!proxyCfg.allowDomains.includes('api.cloudflare.com'), 'secrets[].upstream must not be auto-added to allowDomains');
    assert.ok(
      proxyCfg.injectRoutes.some(
        (r) =>
          r.id === 'cloudflare' &&
          r.upstream === 'https://api.cloudflare.com' &&
          r.allowedPathRegex === '^/client/v4/.*' &&
          r.auth?.type === 'bearer' &&
          r.auth?.tokenEnv === 'CLOUDFLARE_API_TOKEN',
      ),
    );

    // mcp-gateway.json passes strict mcp-gateway config validator and forwards non-secret proxy/WS env vars
    const gwRaw = JSON.parse(readFileSync(join(dcDir, 'mcp-gateway.json'), 'utf8'));
    const gwValidated = validateGatewayConfig(gwRaw);
    assert.equal(gwValidated.servers.length, 2);
    const fxGw = gwValidated.servers.find((s) => s.name === 'fixture');
    const cfGw = gwValidated.servers.find((s) => s.name === 'cloudflare');
    assert.equal(fxGw?.source.npm, 'fixture-mcp-server');
    assert.deepEqual(fxGw?.env, ['FIXTURE_URL']);
    assert.deepEqual(cfGw?.env, ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_BASE_URL']);

    // addons.resolved.json carries both MCP servers for build-time rendering; zero ./generated/ directory
    assert.ok(!existsSync(join(dcDir, 'generated')), 'ADR-0009 assemble must not emit .devcontainer/generated/');
    const resolvedExt = JSON.parse(readFileSync(join(dcDir, 'addons.resolved.json'), 'utf8'));
    assert.deepEqual(resolvedExt.agents, ['claude', 'codex']);
    assert.equal(resolvedExt.gatewayUrl, 'http://mcp-gateway:8090');
    assert.deepEqual(
      resolvedExt.addons.filter((e) => e.kind === 'mcp').map((e) => e.name).sort(),
      ['cloudflare', 'fixture'],
    );
    const dockerfile = readFileSync(join(dcDir, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /COPY --from=ghcr\.io\/valerid\/dev-setup\/kits\/cloudflare:/);

    // Removing both kits restores exact baseline (zero leftover features, sidecar, routes, or mcp-gateway.json)
    const removed = assembleProject({ ...common, kits: [] });
    assert.equal(removed.ok, true);
    assert.equal(removed.hasGateway, false);
    assert.ok(!existsSync(join(dcDir, 'features')), 'removing cloudflare kit must remove .devcontainer/features');
    assert.deepEqual(snapshotTree(dcDir), baselineSnapshot);
  } finally {
    rmSync(proj, { recursive: true, force: true });
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});

test('catalog/kits/playwright fails closed on a floating @playwright/test unless --param settles it', () => {
  withProject({ 'package.json': usesPlaywright('latest') }, ({ assemble }) => {
    assert.throws(() => assemble(), /not a pinned semver/i);
    assert.deepEqual(assemble({ params: { 'playwright.version': '1.52.0' } }).params, { playwright: { version: '1.52.0' } });
  });
});

test('dev-container assemble CLI wires real playwright + cloudflare Kits end-to-end', async () => {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-ref-cli-'));
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.63.0' } }));
    const res = await runSkill(
      [
        'assemble', 'node', proj,
        '--image', DEV_IMAGE,
        '--egress-proxy-image', PROXY_IMAGE,
        '--mcp-gateway-image', GATEWAY_IMAGE,
        '--addon-builder-image', EXT_BUILDER_IMAGE,
        '--kits', 'playwright,cloudflare',
        '--github-repo', 'ValeriD/demo-app',
      ],
      { repo: REPO, kitsDir: pinnedKits },
    );
    assert.equal(res.code, 0, JSON.stringify(res.doc));
    assert.equal(res.doc.ok, true);
    assert.deepEqual(res.doc.sidecars, ['playwright']);
    assert.deepEqual(res.doc.injectRoutes, ['github', 'cloudflare']);
    assert.deepEqual(res.doc.kitImages.map((o) => o.name), ['claude', 'codex', 'playwright', 'cloudflare']);
    assert.equal(res.doc.hasGateway, false, 'neither Kit has a stdio MCP server');
  } finally {
    rmSync(proj, { recursive: true, force: true });
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});
