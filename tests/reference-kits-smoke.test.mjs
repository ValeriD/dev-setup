// Tier 2 scoped smoke test for Ticket 07: Reference Kits (catalog/kits/playwright + catalog/kits/cloudflare).
// Boots ONE shared Compose stack assembled from real catalog/kits/playwright and catalog/kits/cloudflare:
// - Verifies CLOUDFLARE_API_TOKEN=proxy-managed in dev while egress-proxy injects the real token
//   exclusively onto the cloudflare upstream HTTPS route (stripping any dummy header from dev).
// - Verifies zero Chromium binaries inside dev, PW_TEST_CONNECT_WS_ENDPOINT=ws://playwright:3000/,
//   playwright sidecar isolation on internal internal-net (cap_drop: ALL, init: true, zero egress),
//   and real WebSocket connectivity from dev to the playwright sidecar.
//
// Uses local DEV_IMAGE for the mock HTTPS upstream and (unless DEV_SETUP_PLAYWRIGHT_IMAGE is set)
// a lightweight Node WS server for the playwright sidecar so local Tier 2 runs never pull a ~2GB
// Playwright browser image.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProject } from '../skills/dev-container/scripts/assembler.mjs';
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
let proxyId;
let pwId;

function compose(args, extraEnv = {}) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, '-f', overrideFile, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      DEV_SETUP_GITHUB_PAT: FAKE_PAT,
      CLOUDFLARE_API_TOKEN: FAKE_CF_TOKEN,
      GIT_AUTHOR_NAME: 'Smoke Tester',
      GIT_AUTHOR_EMAIL: 'smoke@example.com',
      ...extraEnv,
    },
  });
}

function devExec(script) {
  return sh('docker', ['exec', '-i', devId, 'sh', '-c', script]);
}

function devOk(script) {
  const r = devExec(script);
  assert.equal(r.code, 0, `dev exec failed: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

before(() => {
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
    JSON.stringify({ name: 'refkits-smoke', devDependencies: { '@playwright/test': '1.52.0' } }, null, 2),
  );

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

  // Lightweight RFC 6455 WebSocket echo server standing in for mcr.microsoft.com/playwright unless overridden.
  const mockPwScript = join(certsDir, 'mock-pw-ws.mjs');
  writeFileSync(
    mockPwScript,
    `import http from 'node:http';
import crypto from 'node:crypto';
const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
srv.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  socket.end();
});
srv.listen(3000, '0.0.0.0', () => console.log('mock-pw-ws ready'));
`,
  );
  must('chmod', ['a+r', mockCfScript, mockPwScript]);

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
    if (!process.env.DEV_SETUP_EXT_BUILDER_IMAGE) must('docker', ['build', '-t', extBuilderImg, '-f', join(REPO, 'core/addon-builder/Dockerfile'), REPO]);
    if (!process.env.DEV_SETUP_CLAUDE_KIT_IMAGE) must('docker', ['build', '-t', claudeKitImg, join(REPO, 'catalog/kits/claude')]);
    if (!process.env.DEV_SETUP_CODEX_KIT_IMAGE) must('docker', ['build', '-t', codexKitImg, join(REPO, 'catalog/kits/codex')]);
    if (!process.env.DEV_SETUP_CF_KIT_IMAGE) must('docker', ['build', '-t', cfKitImg, join(REPO, 'catalog/kits/cloudflare')]);

    const claudeOverlay = JSON.parse(readFileSync(join(pinnedKits, 'claude/kit.json'), 'utf8')).image;
    const codexOverlay = JSON.parse(readFileSync(join(pinnedKits, 'codex/kit.json'), 'utf8')).image;
    const cfOverlay = JSON.parse(readFileSync(join(pinnedKits, 'cloudflare/kit.json'), 'utf8')).image;
    const dfPath = join(projectDir, '.devcontainer/Dockerfile');
    writeFileSync(
      dfPath,
      readFileSync(dfPath, 'utf8')
        .replaceAll(DUMMY_DEV_DIGEST, DEV_IMAGE)
        .replaceAll(DUMMY_BUILDER_DIGEST, extBuilderImg)
        .replaceAll(claudeOverlay, claudeKitImg)
        .replaceAll(codexOverlay, codexKitImg)
        .replaceAll(cfOverlay, cfKitImg),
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

  const playwrightOverride = process.env.DEV_SETUP_PLAYWRIGHT_IMAGE
    ? `  playwright:
    image: ${process.env.DEV_SETUP_PLAYWRIGHT_IMAGE}`
    : `  playwright:
    image: ${DEV_IMAGE}
    command: ["node", "/certs/mock-pw-ws.mjs"]
    volumes:
      - ../.smoke-certs:/certs:ro`;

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
${playwrightOverride}
`,
  );

  const up = compose(['up', '-d', '--build', '--wait', 'mock-cf', 'egress-proxy', 'playwright', 'dev']);
  if (up.code !== 0) {
    const logs = compose(['logs']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\nlogs:\n${logs.out}${logs.err}`);
  }

  devId = compose(['ps', '-q', 'dev']).out.trim();
  proxyId = compose(['ps', '-q', 'egress-proxy']).out.trim();
  pwId = compose(['ps', '-q', 'playwright']).out.trim();
  assert.ok(devId && proxyId && pwId, 'dev, egress-proxy, and playwright containers must be running');
});

after(() => {
  if (composeFile && overrideFile) {
    compose(['down', '-v', '--remove-orphans']);
  }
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

test('catalog/kits/playwright: zero Chromium in dev, PW_TEST_CONNECT_WS_ENDPOINT set, playwright sidecar isolated on internal-net and reachable over WS', () => {
  const devEnv = devOk('env');
  assert.match(devEnv, /^PW_TEST_CONNECT_WS_ENDPOINT=ws:\/\/playwright:3000\/$/m);

  // Zero Chromium binaries in dev
  const hasBrowser = devExec('command -v chromium || command -v chromium-browser || command -v google-chrome || test -d /ms-playwright');
  assert.notEqual(hasBrowser.code, 0, 'dev container must contain zero Chromium binaries or /ms-playwright');

  // Inspect playwright sidecar hardening (INV-1, cap_drop: ALL, init: true, no-new-privileges)
  const pwInspect = JSON.parse(must('docker', ['inspect', pwId]))[0];
  const pwNets = Object.keys(pwInspect.NetworkSettings.Networks);
  assert.equal(pwNets.length, 1, `playwright sidecar must sit on exactly 1 network, got ${pwNets}`);
  const netInspect = JSON.parse(must('docker', ['network', 'inspect', pwNets[0]]))[0];
  assert.equal(netInspect.Internal, true, 'playwright sidecar network must be internal: true (INV-1)');
  assert.deepEqual(pwInspect.HostConfig.CapDrop, ['ALL']);
  assert.equal(pwInspect.HostConfig.Init, true);
  assert.ok(pwInspect.HostConfig.SecurityOpt?.includes('no-new-privileges:true'));

  // Real WebSocket handshake from dev to ws://playwright:3000/ over internal-net
  const wsStatus = devOk(
    `node -e "const net=require('net');const s=net.connect(3000,'playwright',()=>{s.write('GET / HTTP/1.1\\r\\nHost: playwright:3000\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n');});let d='';s.on('data',c=>{d+=c;if(d.includes('\\r\\n\\r\\n')){process.stdout.write(d.split('\\r\\n')[0]);s.end();}});s.on('error',e=>{console.error(e);process.exit(1);});"`,
  );
  assert.match(wsStatus, /^HTTP\/1\.1 101 Switching Protocols/, `expected WS 101 handshake, got: ${wsStatus}`);
});
