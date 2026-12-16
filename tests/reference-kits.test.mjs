// Tier 1 unit & contract tests for Ticket 07:
// Reference Kits kits/playwright and kits/cloudflare, local devFeature staging,
// @playwright/test auto-detection, proxy-managed CLOUDFLARE_API_TOKEN, and mcp-gateway wiring.
// Zero Docker, zero network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProject, loadKit } from '../skills/dev-container/scripts/assembler.mjs';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { validateConfig as validateGatewayConfig } from '../mcp-gateway/config.mjs';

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

test('kits/playwright/kit.json validates against kit.schema.json with exact pins and sandbox-net hardening', () => {
  const kit = loadKit(REPO, 'playwright');
  assert.equal(kit.name, 'playwright');
  assert.equal(kit.params?.version?.detectFrom, 'package.json:@playwright/test');
  assert.equal(kit.sidecar?.service, 'playwright');
  assert.equal(kit.sidecar?.image, 'mcr.microsoft.com/playwright:v${param:version}-noble');
  assert.deepEqual(kit.sidecar?.networks, ['sandbox-net']);
  assert.deepEqual(kit.sidecar?.cap_drop, ['ALL']);
  assert.equal(kit.sidecar?.init, true);
  assert.ok(kit.sidecar?.security_opt?.includes('no-new-privileges:true'));
  assert.equal(kit.devEnv?.PW_TEST_CONNECT_WS_ENDPOINT, 'ws://playwright:3000/');
  assert.deepEqual(kit.egress, []);
  assert.deepEqual(kit.injectRoutes, []);

  assert.equal(kit.extensions?.length, 1);
  const mcp = kit.extensions[0];
  assert.equal(mcp.kind, 'mcp');
  assert.equal(mcp.name, 'playwright');
  assert.deepEqual(mcp.agents, ['claude', 'codex']);
  assert.equal(mcp.source.npm, '@playwright/mcp');
  assert.match(mcp.source.version, EXACT_SEMVER, '@playwright/mcp version must be an exact pinned semver');
});

test('kits/cloudflare/kit.json and local feature validate with exact pinned wrangler and proxy-only secret injection', () => {
  const kit = loadKit(REPO, 'cloudflare');
  assert.equal(kit.name, 'cloudflare');
  assert.equal(kit.devFeature, './feature');
  assert.equal(kit.devEnv?.CLOUDFLARE_API_TOKEN, 'proxy-managed');
  assert.equal(kit.devEnv?.CLOUDFLARE_API_BASE_URL, 'http://egress-proxy:8080/cloudflare');
  assert.deepEqual(kit.egress, ['api.cloudflare.com']);
  assert.deepEqual(kit.injectRoutes, [
    {
      id: 'cloudflare',
      upstream: 'https://api.cloudflare.com',
      auth: { type: 'bearer', tokenEnv: 'CLOUDFLARE_API_TOKEN' },
    },
  ]);

  assert.equal(kit.extensions?.length, 1);
  const mcp = kit.extensions[0];
  assert.equal(mcp.kind, 'mcp');
  assert.equal(mcp.name, 'cloudflare');
  assert.deepEqual(mcp.agents, ['claude', 'codex']);
  assert.equal(mcp.source.npm, '@cloudflare/mcp-server-cloudflare');
  assert.match(mcp.source.version, EXACT_SEMVER, '@cloudflare/mcp-server-cloudflare version must be an exact pinned semver');

  // Local Dev Container Feature contract
  const featureDir = join(REPO, 'kits/cloudflare/feature');
  const featureJsonPath = join(featureDir, 'devcontainer-feature.json');
  const installShPath = join(featureDir, 'install.sh');
  assert.ok(existsSync(featureJsonPath), 'kits/cloudflare/feature/devcontainer-feature.json must exist');
  assert.ok(existsSync(installShPath), 'kits/cloudflare/feature/install.sh must exist');

  const featureMeta = JSON.parse(readFileSync(featureJsonPath, 'utf8'));
  assert.equal(featureMeta.id, 'cloudflare');
  const pinnedWrangler = featureMeta.options?.wranglerVersion?.default;
  assert.match(pinnedWrangler, EXACT_SEMVER, 'wrangler default version must be an exact pinned semver');

  assert.ok((statSync(installShPath).mode & 0o111) !== 0, 'kits/cloudflare/feature/install.sh must be executable');
  const shCheck = spawnSync('sh', ['-n', installShPath], { encoding: 'utf8' });
  assert.equal(shCheck.status, 0, `kits/cloudflare/feature/install.sh syntax error: ${shCheck.stderr}`);

  const installScript = readFileSync(installShPath, 'utf8');
  assert.ok(installScript.includes(pinnedWrangler), 'install.sh default wrangler version must match devcontainer-feature.json');
  assert.match(installScript, /pnpm_config_minimum_release_age=10080/, 'install.sh must enforce ADR-0001 pnpm policy');
});

test('assembleProject with real kits/playwright and kits/cloudflare auto-detects version, stages local feature, isolates secrets, wires mcp-gateway, and removes cleanly', () => {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-ref-kits-'));
  try {
    writeFileSync(
      join(proj, 'package.json'),
      JSON.stringify({ name: 'demo-app', devDependencies: { '@playwright/test': '^1.52.0' } }, null, 2),
    );

    const common = {
      repo: REPO,
      variant: 'node',
      projectDir: proj,
      image: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      mcpGatewayImage: GATEWAY_IMAGE,
      githubRepo: 'ValeriD/demo-app',
    };

    // Baseline (no optional kits)
    const baseline = assembleProject({ ...common, kits: [] });
    assert.equal(baseline.ok, true);
    assert.equal(baseline.hasGateway, false);
    const dcDir = join(proj, '.devcontainer');
    assert.ok(!existsSync(join(dcDir, 'features')), 'baseline must not have .devcontainer/features');
    const baselineSnapshot = snapshotTree(dcDir);

    // Enable playwright + cloudflare
    const assembled = assembleProject({ ...common, kits: ['playwright', 'cloudflare'] });
    assert.equal(assembled.ok, true);
    assert.equal(assembled.hasGateway, true);
    assert.deepEqual(assembled.params, { playwright: { version: '1.52.0' } });
    assert.deepEqual(assembled.sidecars, ['playwright']);
    assert.deepEqual(assembled.injectRoutes, ['github', 'cloudflare']);
    assert.deepEqual(assembled.devFeatures, ['./features/cloudflare']);
    assert.deepEqual(assembled.gatewayServers.sort(), ['cloudflare', 'playwright']);

    // Verify docker-compose.yml
    const compose = readFileSync(join(dcDir, 'docker-compose.yml'), 'utf8');
    const proxyIdx = compose.indexOf('  egress-proxy:');
    const gwIdx = compose.indexOf('  mcp-gateway:');
    const pwIdx = compose.indexOf('  playwright:');
    const devIdx = compose.indexOf('  dev:');
    assert.ok(proxyIdx >= 0 && gwIdx > proxyIdx && pwIdx > gwIdx && devIdx > pwIdx);

    const proxySection = compose.slice(proxyIdx, gwIdx);
    const gwSection = compose.slice(gwIdx, pwIdx);
    const pwSection = compose.slice(pwIdx, devIdx);
    const devSection = compose.slice(devIdx);

    // INV-3: CLOUDFLARE_API_TOKEN expanded from host env ONLY in egress-proxy; proxy-managed in dev and mcp-gateway
    assert.match(proxySection, /CLOUDFLARE_API_TOKEN:\s*\$\{CLOUDFLARE_API_TOKEN:-\}/);
    assert.match(gwSection, /CLOUDFLARE_API_TOKEN:\s*proxy-managed/);
    assert.doesNotMatch(gwSection, /CLOUDFLARE_API_TOKEN:\s*\$\{/);
    assert.match(gwSection, /CLOUDFLARE_API_BASE_URL:\s*http:\/\/egress-proxy:8080\/cloudflare/);
    assert.match(gwSection, /PW_TEST_CONNECT_WS_ENDPOINT:\s*ws:\/\/playwright:3000\//);
    assert.match(devSection, /CLOUDFLARE_API_TOKEN:\s*proxy-managed/);
    assert.doesNotMatch(devSection, /CLOUDFLARE_API_TOKEN:\s*\$\{/);
    assert.match(devSection, /CLOUDFLARE_API_BASE_URL:\s*http:\/\/egress-proxy:8080\/cloudflare/);
    assert.match(devSection, /PW_TEST_CONNECT_WS_ENDPOINT:\s*ws:\/\/playwright:3000\//);
    assert.match(devSection, /NO_PROXY:.*mcp-gateway.*playwright|NO_PROXY:.*playwright.*mcp-gateway/);

    // Playwright sidecar hardening (INV-1)
    assert.match(pwSection, /image:\s*mcr\.microsoft\.com\/playwright:v1\.52\.0-noble/);
    assert.match(pwSection, /playwright@1\.52\.0/);
    assert.match(pwSection, /- sandbox-net/);
    assert.doesNotMatch(pwSection, /egress-net/);
    assert.match(pwSection, /- ALL/);
    assert.match(pwSection, /init:\s*true/);
    assert.match(pwSection, /no-new-privileges:true/);

    // Local devFeature staged into .devcontainer/features/cloudflare/ and referenced in devcontainer.json
    const stagedFeatureJson = join(dcDir, 'features/cloudflare/devcontainer-feature.json');
    const stagedInstallSh = join(dcDir, 'features/cloudflare/install.sh');
    assert.ok(existsSync(stagedFeatureJson), 'cloudflare feature JSON must be staged into .devcontainer/features/cloudflare/');
    assert.ok(existsSync(stagedInstallSh), 'cloudflare feature install.sh must be staged into .devcontainer/features/cloudflare/');
    assert.ok((statSync(stagedInstallSh).mode & 0o111) !== 0, 'staged install.sh must remain executable');

    const devcontainer = JSON.parse(readFileSync(join(dcDir, 'devcontainer.json'), 'utf8'));
    assert.deepEqual(devcontainer.features, { './features/cloudflare': {} });
    assert.equal(devcontainer.remoteEnv.CLOUDFLARE_API_TOKEN, undefined);

    // egress-proxy.json
    const proxyCfg = JSON.parse(readFileSync(join(dcDir, 'generated/egress-proxy.json'), 'utf8'));
    assert.ok(proxyCfg.allowDomains.includes('api.cloudflare.com'));
    assert.ok(
      proxyCfg.injectRoutes.some(
        (r) => r.id === 'cloudflare' && r.upstream === 'https://api.cloudflare.com' && r.auth?.tokenEnv === 'CLOUDFLARE_API_TOKEN',
      ),
    );

    // mcp-gateway.json passes strict mcp-gateway config validator and forwards non-secret proxy/WS env vars
    const gwRaw = JSON.parse(readFileSync(join(dcDir, 'generated/mcp-gateway.json'), 'utf8'));
    const gwValidated = validateGatewayConfig(gwRaw);
    assert.equal(gwValidated.servers.length, 2);
    const pwGw = gwValidated.servers.find((s) => s.name === 'playwright');
    const cfGw = gwValidated.servers.find((s) => s.name === 'cloudflare');
    assert.equal(pwGw?.source.npm, '@playwright/mcp');
    assert.deepEqual(pwGw?.env, ['PW_TEST_CONNECT_WS_ENDPOINT']);
    assert.equal(cfGw?.source.npm, '@cloudflare/mcp-server-cloudflare');
    assert.deepEqual(cfGw?.env, ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_BASE_URL']);

    // Claude & Codex configs route both MCP servers via http://mcp-gateway:8090/mcp/<name>
    const claudeMcp = JSON.parse(readFileSync(join(dcDir, 'generated/claude/managed-mcp.json'), 'utf8'));
    assert.equal(claudeMcp.mcpServers.playwright?.url, 'http://mcp-gateway:8090/mcp/playwright');
    assert.equal(claudeMcp.mcpServers.cloudflare?.url, 'http://mcp-gateway:8090/mcp/cloudflare');
    const codexToml = readFileSync(join(dcDir, 'generated/codex/config.toml'), 'utf8');
    assert.match(codexToml, /http:\/\/mcp-gateway:8090\/mcp\/playwright/);
    assert.match(codexToml, /http:\/\/mcp-gateway:8090\/mcp\/cloudflare/);

    // Removing both kits restores exact baseline (zero leftover features, sidecar, routes, or mcp-gateway.json)
    const removed = assembleProject({ ...common, kits: [] });
    assert.equal(removed.ok, true);
    assert.equal(removed.hasGateway, false);
    assert.ok(!existsSync(join(dcDir, 'features')), 'removing cloudflare kit must remove .devcontainer/features');
    assert.deepEqual(snapshotTree(dcDir), baselineSnapshot);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test('kits/playwright fails closed when @playwright/test is floating or missing without --param', () => {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-pw-fail-'));
  try {
    const common = {
      repo: REPO,
      variant: 'node',
      projectDir: proj,
      image: DEV_IMAGE,
      egressProxyImage: PROXY_IMAGE,
      mcpGatewayImage: GATEWAY_IMAGE,
      kits: ['playwright'],
    };

    // Missing package.json and no --param -> fails closed
    assert.throws(() => assembleProject(common), /missing required parameter "version"/i);

    // Floating "latest" in package.json -> fails closed
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': 'latest' } }));
    assert.throws(() => assembleProject(common), /not a pinned semver/i);

    // Explicit --param override succeeds
    const res = assembleProject({ ...common, params: { 'playwright.version': '1.52.0' } });
    assert.equal(res.ok, true);
    assert.deepEqual(res.params, { playwright: { version: '1.52.0' } });
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});

test('dev-container assemble CLI wires real playwright + cloudflare Kits end-to-end', async () => {
  const proj = mkdtempSync(join(tmpdir(), 'dev-setup-ref-cli-'));
  try {
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ devDependencies: { '@playwright/test': '1.52.0' } }));
    const res = await runSkill(
      [
        'assemble', 'node', proj,
        '--image', DEV_IMAGE,
        '--egress-proxy-image', PROXY_IMAGE,
        '--mcp-gateway-image', GATEWAY_IMAGE,
        '--kits', 'playwright,cloudflare',
        '--github-repo', 'ValeriD/demo-app',
      ],
      { repo: REPO },
    );
    assert.equal(res.code, 0, JSON.stringify(res.doc));
    assert.equal(res.doc.ok, true);
    assert.deepEqual(res.doc.sidecars, ['playwright']);
    assert.deepEqual(res.doc.injectRoutes, ['github', 'cloudflare']);
    assert.deepEqual(res.doc.devFeatures, ['./features/cloudflare']);
    assert.equal(res.doc.hasGateway, true);
  } finally {
    rmSync(proj, { recursive: true, force: true });
  }
});
