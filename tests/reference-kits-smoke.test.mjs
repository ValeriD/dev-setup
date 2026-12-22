// Tier 2 scoped smoke test for the reference Kits (catalog/kits/playwright + catalog/kits/cloudflare).
// Boots ONE shared Compose stack assembled from the real Kits, through `H up`:
// - cloudflare: dev holds CLOUDFLARE_API_TOKEN=proxy-managed while egress-proxy injects the real
//   token exclusively onto the upstream HTTPS route.
// - playwright: the locally built browser sidecar in dev's network namespace serves playwright-cli
//   and unchanged @playwright/test tests from dev's localhost, has no internet route, is closed to
//   the rest of internal-net, and survives `H up --recreate`.
//
// The first run pulls the ~2.5 GB official Playwright image that the sidecar is built from.
// DEV_SETUP_SMOKE_PLAYWRIGHT_VERSION sets the project's @playwright/test version; another
// major.minor than the Kit's also builds and tests the second server (much slower: it
// downloads that version's browsers).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProject } from '../skills/dev-container/scripts/assembler.mjs';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_CF_TOKEN = 'cf_REAL_SECRET_TEST_TOKEN_9876543210';
const FAKE_PAT = 'ghp_REAL_GITHUB_PAT_TEST_0123456789';
const DUMMY_DEV_DIGEST = `ghcr.io/valerid/dev-setup/node@sha256:${'a'.repeat(64)}`;
const DUMMY_PROXY_DIGEST = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
const DUMMY_GW_DIGEST = `ghcr.io/valerid/dev-setup/mcp-gateway@sha256:${'c'.repeat(64)}`;
const DEV_IMAGE = process.env.DEV_SETUP_TEST_IMAGE || 'dev-setup-node:smoke';
const PROXY_IMAGE = process.env.DEV_SETUP_EGRESS_PROXY_IMAGE || 'dev-setup-egress-proxy:smoke';
const PROJECT_NAME = `devsetup-refkits-${process.pid}`;
const PW_KIT = JSON.parse(readFileSync(join(REPO, 'catalog/kits/playwright/kit.json'), 'utf8'));
const SERVER_VERSION = PW_KIT.sidecar.build.npm.playwright;
const PROJECT_VERSION = process.env.DEV_SETUP_SMOKE_PLAYWRIGHT_VERSION || SERVER_VERSION;
const majorMinor = (v) => v.split('.').slice(0, 2).join('.');
const SECOND_SERVER = majorMinor(PROJECT_VERSION) !== majorMinor(SERVER_VERSION);
const TEST_PORT = SECOND_SERVER ? 3334 : 3333;
const SIDECARS = SECOND_SERVER ? ['playwright', 'playwright-project'] : ['playwright'];
const PAGE_TITLE = 'served-on-dev-localhost';

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

let projectDir;
let composeFile;
let overrideFile;
let devId;

/** The host environment both `H up` and plain compose calls run with. */
const HOST_ENV = {
  COMPOSE_PROJECT_NAME: PROJECT_NAME,
  DEV_SETUP_GITHUB_PAT: FAKE_PAT,
  CLOUDFLARE_API_TOKEN: FAKE_CF_TOKEN,
  GIT_AUTHOR_NAME: 'Smoke Tester',
  GIT_AUTHOR_EMAIL: 'smoke@example.com',
};

function compose(args) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, '-f', overrideFile, ...args], {
    cwd: projectDir,
    env: { ...process.env, ...HOST_ENV },
  });
}

const containerId = (service) => compose(['ps', '-q', service]).out.trim();
const inspect = (id) => JSON.parse(must('docker', ['inspect', id]))[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy(service) {
  let state;
  for (let i = 0; i < 60; i++) {
    const id = containerId(service);
    state = id ? inspect(id).State : undefined;
    if (state?.Health?.Status === 'healthy') return id;
    await sleep(1000);
  }
  assert.fail(`${service} did not become healthy: ${JSON.stringify(state)}\n${compose(['logs', service]).out}`);
}

/** `H up`, then wait for the sidecars and start the page the browser opens, on dev's loopback only. */
async function hostUp(flags = []) {
  const saved = { ...process.env };
  Object.assign(process.env, HOST_ENV);
  let res;
  try {
    res = await runSkill(['up', projectDir, ...flags], { repo: REPO });
  } finally {
    for (const key of Object.keys(HOST_ENV)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
  assert.equal(res.doc.ok, true, JSON.stringify(res.doc));
  devId = containerId('dev');
  for (const service of SIDECARS) await waitHealthy(service);
  must('docker', ['exec', '-d', devId, 'node', '/workspace/smoke/page.mjs']);
  devOk('for i in $(seq 50); do curl -fsS --noproxy "*" http://127.0.0.1:5173/ >/dev/null 2>&1 && exit 0; sleep 0.2; done; exit 1');
}

/** Open the page with no endpoint arguments, read its title, and close the browser. */
function cliTitle() {
  const out = devOk("cd /workspace && playwright-cli open http://127.0.0.1:5173/ && playwright-cli eval 'document.title'");
  devExec('cd /workspace && playwright-cli close');
  return out;
}

function devExec(script) {
  return sh('docker', ['exec', '-i', devId, 'sh', '-c', script]);
}

function devOk(script) {
  const r = devExec(script);
  assert.equal(r.code, 0, `dev exec failed: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

before(async () => {
  if (!process.env.DEV_SETUP_EGRESS_PROXY_IMAGE) {
    must('docker', ['build', '-t', PROXY_IMAGE, join(REPO, 'core/egress-proxy')]);
  }
  if (!process.env.DEV_SETUP_TEST_IMAGE) {
    must('docker', ['build', '-t', DEV_IMAGE, '-f', join(REPO, 'catalog/toolchains/node/Dockerfile'), REPO]);
  }

  projectDir = mkdtempSync(join(tmpdir(), 'dev-setup-refkits-smoke-'));
  chmodSync(projectDir, 0o777); // CI runner is UID 1001 while container `node` is UID 1000
  must('git', ['init', '-q'], { cwd: projectDir });
  mkdirSync(join(projectDir, '.git/hooks'), { recursive: true });
  mkdirSync(join(projectDir, '.vscode'), { recursive: true });
  writeFileSync(
    join(projectDir, 'package.json'),
    JSON.stringify({ name: 'refkits-smoke', devDependencies: { '@playwright/test': PROJECT_VERSION } }, null, 2),
  );

  // A page server, and an ordinary @playwright/test test with no mention of the sidecar.
  const smokeDir = join(projectDir, 'smoke');
  mkdirSync(smokeDir);
  writeFileSync(
    join(smokeDir, 'page.mjs'),
    `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>${PAGE_TITLE}</title>'); })
  .listen(5173, '127.0.0.1');
`,
  );
  writeFileSync(join(smokeDir, 'playwright.config.mjs'), "export default { testDir: '.', reporter: 'line', outputDir: '/tmp/pw-results' };\n");
  writeFileSync(
    join(smokeDir, 'page.spec.mjs'),
    `import { test, expect } from '@playwright/test';
test('a page on localhost', async ({ page }) => {
  await page.goto('http://127.0.0.1:5173/');
  await expect(page).toHaveTitle('${PAGE_TITLE}');
});
`,
  );
  // The project's own dependencies, installed as this host user so cleanup can remove them.
  must('docker', [
    'run', '--rm', '--user', `${process.getuid()}:${process.getgid()}`, '-e', 'HOME=/tmp',
    '-v', `${projectDir}:/workspace`, DEV_IMAGE,
    'npm', 'install', '--no-save', '--no-package-lock', '--no-audit', '--no-fund', `@playwright/test@${PROJECT_VERSION}`,
  ]);

  // Generate a temporary self-signed CA + leaf cert for mock-cf.test so egress-proxy validates real TLS.
  const certsDir = join(projectDir, '.smoke-certs');
  mkdirSync(certsDir, { recursive: true });
  must('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(certsDir, 'ca.key'),
    '-out', join(certsDir, 'ca.crt'),
    '-days', '1', '-subj', '/CN=SmokeTestCA',
  ]);
  must('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', join(certsDir, 'server.key'),
    '-out', join(certsDir, 'server.csr'),
    '-subj', '/CN=mock-cf.test',
  ]);
  writeFileSync(join(certsDir, 'ext.cnf'), 'subjectAltName=DNS:mock-cf.test\n');
  must('openssl', [
    'x509', '-req', '-in', join(certsDir, 'server.csr'),
    '-CA', join(certsDir, 'ca.crt'), '-CAkey', join(certsDir, 'ca.key'), '-CAcreateserial',
    '-out', join(certsDir, 'server.crt'), '-days', '1',
    '-extfile', join(certsDir, 'ext.cnf'),
  ]);
  must('chmod', ['-R', 'a+rX', certsDir]);

  // Mock HTTPS Cloudflare API upstream (echoes path + Authorization header received from egress-proxy).
  const mockCfScript = join(certsDir, 'mock-cf.mjs');
  writeFileSync(
    mockCfScript,
    `import https from 'node:https';
import { readFileSync } from 'node:fs';
const srv = https.createServer({
  key: readFileSync('/certs/server.key'),
  cert: readFileSync('/certs/server.crt'),
}, (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ path: req.url, authorization: req.headers.authorization || null }));
});
srv.listen(8443, '0.0.0.0', () => console.log('mock-cf ready'));
`,
  );

  must('chmod', ['a+r', mockCfScript]);

  // Assemble the real .devcontainer/ using catalog/kits/playwright and catalog/kits/cloudflare.
  const DUMMY_BUILDER_DIGEST = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const assembled = assembleProject({
      repo: REPO,
      kitsDir: pinnedKits,
      toolchain: 'node',
      projectDir,
      image: DUMMY_DEV_DIGEST,
      egressProxyImage: DUMMY_PROXY_DIGEST,
      mcpGatewayImage: DUMMY_GW_DIGEST,
      addonBuilderImage: DUMMY_BUILDER_DIGEST,
      githubRepo: 'ValeriD/refkits-smoke',
      kits: ['playwright', 'cloudflare'],
    });
    assert.equal(assembled.ok, true);
    assert.deepEqual(assembled.sidecars, SIDECARS);

    // Redirect the assembled cloudflare injectRoute upstream to our local TLS mock-cf.test:8443.
    const proxyCfgPath = join(projectDir, '.devcontainer/egress-proxy.json');
    const proxyCfg = JSON.parse(readFileSync(proxyCfgPath, 'utf8'));
    const cfRoute = proxyCfg.injectRoutes.find((r) => r.id === 'cloudflare');
    assert.ok(cfRoute, 'assembled egress-proxy.json must contain cloudflare injectRoute');
    cfRoute.upstream = 'https://mock-cf.test:8443';
    writeFileSync(proxyCfgPath, `${JSON.stringify(proxyCfg, null, 2)}\n`);

    // Build local Kit overlays and addon-builder and point Dockerfile at local smoke tags.
    const extBuilderImg = process.env.DEV_SETUP_EXT_BUILDER_IMAGE || 'dev-setup-addon-builder:smoke';
    const claudeKitImg = process.env.DEV_SETUP_CLAUDE_KIT_IMAGE || 'dev-setup-kit-claude:smoke';
    const codexKitImg = process.env.DEV_SETUP_CODEX_KIT_IMAGE || 'dev-setup-kit-codex:smoke';
    const cfKitImg = process.env.DEV_SETUP_CF_KIT_IMAGE || 'dev-setup-kit-cloudflare:smoke';
    const pwKitImg = process.env.DEV_SETUP_PLAYWRIGHT_KIT_IMAGE || 'dev-setup-kit-playwright:smoke';
    if (!process.env.DEV_SETUP_EXT_BUILDER_IMAGE) must('docker', ['build', '-t', extBuilderImg, '-f', join(REPO, 'core/addon-builder/Dockerfile'), REPO]);
    if (!process.env.DEV_SETUP_CLAUDE_KIT_IMAGE) must('docker', ['build', '-t', claudeKitImg, join(REPO, 'catalog/kits/claude')]);
    if (!process.env.DEV_SETUP_CODEX_KIT_IMAGE) must('docker', ['build', '-t', codexKitImg, join(REPO, 'catalog/kits/codex')]);
    if (!process.env.DEV_SETUP_CF_KIT_IMAGE) must('docker', ['build', '-t', cfKitImg, join(REPO, 'catalog/kits/cloudflare')]);
    if (!process.env.DEV_SETUP_PLAYWRIGHT_KIT_IMAGE) must('docker', ['build', '-t', pwKitImg, join(REPO, 'catalog/kits/playwright')]);

    const claudeOverlay = JSON.parse(readFileSync(join(pinnedKits, 'claude/kit.json'), 'utf8')).image;
    const codexOverlay = JSON.parse(readFileSync(join(pinnedKits, 'codex/kit.json'), 'utf8')).image;
    const cfOverlay = JSON.parse(readFileSync(join(pinnedKits, 'cloudflare/kit.json'), 'utf8')).image;
    const pwOverlay = JSON.parse(readFileSync(join(pinnedKits, 'playwright/kit.json'), 'utf8')).image;
    const dfPath = join(projectDir, '.devcontainer/Dockerfile');
    writeFileSync(
      dfPath,
      readFileSync(dfPath, 'utf8')
        .replaceAll(DUMMY_DEV_DIGEST, DEV_IMAGE)
        .replaceAll(DUMMY_BUILDER_DIGEST, extBuilderImg)
        .replaceAll(claudeOverlay, claudeKitImg)
        .replaceAll(codexOverlay, codexKitImg)
        .replaceAll(cfOverlay, cfKitImg)
        .replaceAll(pwOverlay, pwKitImg),
    );
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }

  // Point assembled compose images at local smoke tags and remove mcp-gateway (tested in mcp-gateway-smoke.test.mjs).
  composeFile = join(projectDir, '.devcontainer/docker-compose.yml');
  const composeText = readFileSync(composeFile, 'utf8')
    .replaceAll(DUMMY_PROXY_DIGEST, PROXY_IMAGE)
    .replaceAll(DUMMY_GW_DIGEST, DEV_IMAGE);
  writeFileSync(composeFile, composeText);

  overrideFile = join(projectDir, '.devcontainer/docker-compose.smoke.yml');
  writeFileSync(
    overrideFile,
    `services:
  mock-cf:
    image: ${DEV_IMAGE}
    user: node
    command: ["node", "/certs/mock-cf.mjs"]
    networks:
      egress-net:
        aliases:
          - mock-cf.test
    volumes:
      - ../.smoke-certs:/certs:ro
  egress-proxy:
    depends_on:
      - mock-cf
    volumes:
      - ../.smoke-certs/ca.crt:/etc/ssl/certs/ca-certificates.crt:ro
  mcp-gateway:
    command: ["sleep", "infinity"]
`,
  );
  const dcJsonPath = join(projectDir, '.devcontainer/devcontainer.json');
  const dcJson = JSON.parse(readFileSync(dcJsonPath, 'utf8'));
  dcJson.dockerComposeFile = ['docker-compose.yml', 'docker-compose.smoke.yml'];
  writeFileSync(dcJsonPath, `${JSON.stringify(dcJson, null, 2)}\n`);

  await hostUp();
});

after(() => {
  if (composeFile && overrideFile) {
    // --rmi local: only the images this project's compose built (dev and the sidecars).
    compose(['down', '-v', '--remove-orphans', '--rmi', 'local']);
  }
  // Images an earlier build of this run left untagged (dev is rebuilt by --recreate).
  const leftovers = sh('docker', ['images', '-q', '--filter', `label=com.docker.compose.project=${PROJECT_NAME}`]).out.split('\n').filter(Boolean);
  if (leftovers.length > 0) sh('docker', ['rmi', ...new Set(leftovers)]);
  if (projectDir) {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('catalog/kits/cloudflare: dev sees CLOUDFLARE_API_TOKEN=proxy-managed, wrangler works, and egress-proxy injects the real Bearer token on /cloudflare/*', () => {
  const cfKit = JSON.parse(readFileSync(join(REPO, 'catalog/kits/cloudflare/kit.json'), 'utf8'));
  const wranglerVer = devOk('wrangler --version');
  assert.ok(wranglerVer.includes(cfKit.version), `expected wrangler ${cfKit.version}, got: ${wranglerVer}`);
  const devEnv = devOk('env');
  assert.match(devEnv, /^CLOUDFLARE_API_TOKEN=proxy-managed$/m);
  assert.match(devEnv, /^CLOUDFLARE_API_BASE_URL=http:\/\/egress-proxy:8080\/cloudflare$/m);
  assert.ok(!devEnv.includes(FAKE_CF_TOKEN), 'INV-3: real CLOUDFLARE_API_TOKEN must never appear in dev env');

  // Send a request through egress-proxy with the dummy token; verify upstream receives the real token.
  const body = devOk(
    `curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$CLOUDFLARE_API_BASE_URL/client/v4/user/tokens/verify"`,
  );
  const parsed = JSON.parse(body);
  assert.equal(parsed.path, '/client/v4/user/tokens/verify');
  assert.equal(parsed.authorization, `Bearer ${FAKE_CF_TOKEN}`);
});

test('catalog/kits/playwright: the sidecars share dev\'s namespace, run unprivileged, and download nothing at start', () => {
  const dev = inspect(devId);
  for (const service of SIDECARS) {
    const id = containerId(service);
    const sidecar = inspect(id);
    assert.equal(sidecar.HostConfig.NetworkMode, `container:${devId}`, service);
    assert.deepEqual(sidecar.HostConfig.CapDrop, ['ALL'], service);
    assert.ok(sidecar.HostConfig.SecurityOpt?.includes('no-new-privileges:true'), service);
    assert.notEqual(must('docker', ['exec', id, 'id', '-u']).trim(), '0', service);
    assert.match(must('docker', ['exec', id, 'cat', '/proc/1/status']), /^CapEff:\s+0+$/m, service);
  }
  const nets = Object.keys(dev.NetworkSettings.Networks);
  assert.equal(nets.length, 1);
  assert.equal(JSON.parse(must('docker', ['network', 'inspect', nets[0]]))[0].Internal, true, 'INV-1');

  const hasBrowser = devExec('command -v chromium || command -v chromium-browser || command -v google-chrome || test -d /ms-playwright');
  assert.notEqual(hasBrowser.code, 0, 'dev must contain no browser');
});

test('catalog/kits/playwright: playwright-cli opens a page bound to 127.0.0.1 in dev', () => {
  const env = devOk('env');
  assert.match(env, new RegExp(`^PW_TEST_CONNECT_WS_ENDPOINT=ws://127\\.0\\.0\\.1:${TEST_PORT}/$`, 'm'));
  assert.doesNotMatch(env, /^NO_PROXY=.*playwright/m);
  assert.notEqual(devOk('id -u').trim(), '0');
  assert.match(cliTitle(), new RegExp(PAGE_TITLE));
});

test('catalog/kits/playwright: an unchanged @playwright/test test passes against the sidecar', () => {
  for (const browser of ['chromium', 'firefox', 'webkit']) {
    const out = devOk(`cd /workspace && ./node_modules/.bin/playwright test --config=smoke/playwright.config.mjs --browser=${browser}`);
    assert.match(out, /1 passed/, browser);
  }
});

test('catalog/kits/playwright: the browser has no internet route', () => {
  devOk('cd /workspace && playwright-cli open http://127.0.0.1:5173/');
  try {
    for (const url of ['https://example.com/', 'https://1.1.1.1/']) {
      const r = devExec(`cd /workspace && timeout 90 playwright-cli goto ${url}`);
      assert.match(r.out + r.err, /net::ERR_|Timeout .*exceeded/, `${url} must fail to load: ${r.out}${r.err}`);
    }
  } finally {
    devExec('cd /workspace && playwright-cli close');
  }
});

test('catalog/kits/playwright: nothing else on internal-net can connect to the browser server', () => {
  const [network] = Object.keys(inspect(devId).NetworkSettings.Networks);
  const address = inspect(devId).NetworkSettings.Networks[network].IPAddress;
  for (const port of SECOND_SERVER ? [3333, 3334] : [3333]) {
    const probe = `require('net').connect(${port},'${address}').on('connect',()=>{console.log('CONNECTED');process.exit(0)}).on('error',(e)=>{console.log(e.code);process.exit(0)})`;
    const out = must('docker', ['run', '--rm', '--network', network, DEV_IMAGE, 'node', '-e', probe]);
    assert.equal(out.trim(), 'ECONNREFUSED', `port ${port}`);
  }
});

// Last: it replaces dev, which is what would strand a sidecar in the old namespace.
test('catalog/kits/playwright: the browser still works after H up --recreate', async () => {
  const before = devId;
  await hostUp(['--recreate']);
  assert.notEqual(devId, before, 'dev must have been recreated');
  for (const service of SIDECARS) {
    assert.equal(inspect(containerId(service)).HostConfig.NetworkMode, `container:${devId}`, service);
  }
  assert.match(cliTitle(), new RegExp(PAGE_TITLE));
});
