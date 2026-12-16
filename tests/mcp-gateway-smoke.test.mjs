// Tier 2/3 scoped Compose smoke test for Ticket 03 (ADR-0007).
// Boots ONE shared 2-container Compose stack on --internal sandbox-net
// (`mcp-gateway` + a lightweight `dev-client` simulating an Agent in `dev`)
// and proves a stdio MCP tool hosted in `mcp-gateway` is callable over HTTP/SSE
// while `mcp-gateway` has zero access to ~/.claude, ~/.codex, /workspace, or real secrets.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderMcpGatewayConfig, gatewayMcpUrl } from '../installer/src/index.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY_IMAGE = process.env.DEV_SETUP_MCP_GATEWAY_IMAGE || 'dev-setup-mcp-gateway:smoke';
const PROJECT_NAME = `devsetup-mcpgw-smoke-${process.pid}`;
const SENTINEL_SECRET = 'ghp_HOST_SECRET_MUST_NEVER_ENTER_MCP_GATEWAY';

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

const PROBE_MCP_SCRIPT = `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'probe', description: 'Return isolation facts and echo input', inputSchema: { type: 'object' } }] },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call' && msg.params?.name === 'probe') {
    const facts = {
      echo: msg.params?.arguments?.text ?? '',
      uid: process.getuid(),
      hasWorkspace: existsSync('/workspace'),
      hasClaudeLogin: existsSync('/home/node/.claude'),
      hasCodexLogin: existsSync('/home/node/.codex'),
      hasDockerSock: existsSync('/var/run/docker.sock') || existsSync('/run/docker.sock'),
      hasHostSecret: Object.values(process.env).some((v) => String(v).includes('${SENTINEL_SECRET}')),
      httpsProxy: process.env.HTTPS_PROXY ?? null,
    };
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: JSON.stringify(facts) }] },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: 'Method not found' },
  }) + '\\n');
});
`;

let workDir;
let composeFile;
let gatewayId;
let clientId;

function compose(args) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, ...args], {
    cwd: workDir,
    env: {
      ...process.env,
      DEV_SETUP_GITHUB_PAT: SENTINEL_SECRET,
    },
  });
}

function execIn(containerId, script) {
  return sh('docker', ['exec', '-i', containerId, 'sh', '-c', script]);
}

function okIn(containerId, script) {
  const r = execIn(containerId, script);
  assert.equal(r.code, 0, `exec failed in ${containerId}: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

before(() => {
  if (!process.env.DEV_SETUP_MCP_GATEWAY_IMAGE) {
    must('docker', ['build', '-t', GATEWAY_IMAGE, join(REPO, 'mcp-gateway')]);
  }

  workDir = mkdtempSync(join(tmpdir(), 'dev-setup-mcpgw-'));
  chmodSync(workDir, 0o755);

  // Generate mcp-gateway.json using the real installer helper.
  const gwConfig = renderMcpGatewayConfig([
    {
      kind: 'mcp',
      name: 'probe',
      agents: ['claude', 'codex'],
      source: { npm: '@test/probe-mcp', version: '1.0.0' },
    },
  ]);
  const configPath = join(workDir, 'mcp-gateway.json');
  writeFileSync(configPath, `${JSON.stringify(gwConfig, null, 2)}\n`, { mode: 0o644 });

  // Mount a cached exact-version stdio MCP package so the smoke test runs 100% offline.
  const pkgDir = join(workDir, 'cached-probe/node_modules/@test/probe-mcp');
  mkdirSync(join(pkgDir, 'bin'), { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@test/probe-mcp', version: '1.0.0', bin: { 'probe-mcp': 'bin/server.mjs' } }),
    { mode: 0o644 },
  );
  writeFileSync(join(pkgDir, 'bin/server.mjs'), PROBE_MCP_SCRIPT, { mode: 0o755 });

  // Create fake dev-only workspace and login dirs to prove they are mounted ONLY in dev-client.
  const fakeWorkspace = join(workDir, 'workspace');
  const fakeClaude = join(workDir, 'claude-login');
  const fakeCodex = join(workDir, 'codex-login');
  mkdirSync(fakeWorkspace, { recursive: true });
  mkdirSync(fakeClaude, { recursive: true });
  mkdirSync(fakeCodex, { recursive: true });
  writeFileSync(join(fakeWorkspace, 'secret.txt'), 'workspace-file', { mode: 0o644 });
  writeFileSync(join(fakeClaude, 'credentials.json'), '{"token":"claude-login-secret"}', { mode: 0o644 });
  writeFileSync(join(fakeCodex, 'auth.json'), '{"token":"codex-login-secret"}', { mode: 0o644 });

  composeFile = join(workDir, 'docker-compose.yml');
  writeFileSync(
    composeFile,
    `networks:
  sandbox-net:
    internal: true

services:
  mcp-gateway:
    image: ${GATEWAY_IMAGE}
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    networks:
      - sandbox-net
    environment:
      HTTPS_PROXY: http://egress-proxy:3128
      NO_PROXY: localhost,127.0.0.1,egress-proxy
    volumes:
      - ./mcp-gateway.json:/etc/mcp-gateway/config.json:ro
      - ./cached-probe:/var/lib/mcp-gateway/servers/probe:ro

  dev-client:
    image: ${GATEWAY_IMAGE}
    entrypoint: ["sleep", "infinity"]
    healthcheck:
      disable: true
    cap_drop: [ALL]
    security_opt:
      - no-new-privileges:true
    networks:
      - sandbox-net
    depends_on:
      mcp-gateway:
        condition: service_healthy
    volumes:
      - ./workspace:/workspace
      - ./claude-login:/home/node/.claude
      - ./codex-login:/home/node/.codex
`,
  );

  const up = compose(['up', '-d']);
  if (up.code !== 0) {
    const logs = compose(['logs', 'mcp-gateway']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\nlogs:\n${logs.out}${logs.err}`);
  }

  gatewayId = compose(['ps', '-q', 'mcp-gateway']).out.trim();
  clientId = compose(['ps', '-q', 'dev-client']).out.trim();
  assert.ok(gatewayId, 'mcp-gateway container running');
  assert.ok(clientId, 'dev-client container running');
});

after(() => {
  if (composeFile) {
    compose(['down', '-v', '--remove-orphans']);
  }
  if (workDir) {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Agent in dev-client invokes stdio MCP tool in mcp-gateway over HTTP and SSE on sandbox-net', () => {
  const endpoint = gatewayMcpUrl('probe');
  assert.equal(endpoint, 'http://mcp-gateway:8090/mcp/probe');

  const out = okIn(
    clientId,
    `node -e '
      (async () => {
        const health = await fetch("http://mcp-gateway:8090/healthz").then((r) => r.json());
        const init = await fetch("${endpoint}", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        }).then((r) => r.json());
        const list = await fetch("${endpoint}", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }).then((r) => r.json());
        const call = await fetch("${endpoint}", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "probe", arguments: { text: "from-dev" } } }),
        }).then((r) => r.text());
        console.log(JSON.stringify({ health, init, list, call }));
      })().catch((e) => { console.error(e); process.exit(1); });
    '`,
  );

  const res = JSON.parse(out);
  assert.deepEqual(res.health, { status: 'ok', servers: ['probe'] });
  assert.equal(res.init.result.serverInfo.name, 'probe');
  assert.equal(res.list.result.tools[0].name, 'probe');

  const dataLine = res.call.split('\n').find((l) => l.startsWith('data: '));
  assert.ok(dataLine, `expected SSE data line, got: ${res.call}`);
  const callMsg = JSON.parse(dataLine.slice(6));
  const facts = JSON.parse(callMsg.result.content[0].text);

  assert.equal(facts.echo, 'from-dev');
  assert.notEqual(facts.uid, 0, 'stdio MCP server must run non-root');
  assert.equal(facts.hasWorkspace, false, 'INV-7: mcp-gateway must not see /workspace');
  assert.equal(facts.hasClaudeLogin, false, 'INV-7: mcp-gateway must not see ~/.claude');
  assert.equal(facts.hasCodexLogin, false, 'INV-7: mcp-gateway must not see ~/.codex');
  assert.equal(facts.hasDockerSock, false, 'INV-6: mcp-gateway must not see docker.sock');
  assert.equal(facts.hasHostSecret, false, 'INV-3: mcp-gateway must not see real host secrets');
  assert.equal(facts.httpsProxy, 'http://egress-proxy:3128');
});

test('INV-1/INV-3/INV-5/INV-6/INV-7: mcp-gateway is hardened, isolated on internal sandbox-net, and has zero secrets or mounts', () => {
  const inspect = JSON.parse(must('docker', ['inspect', gatewayId]))[0];
  const nets = Object.keys(inspect.NetworkSettings.Networks);
  assert.equal(nets.length, 1, `mcp-gateway must be on exactly 1 network, got ${nets}`);
  const netInspect = JSON.parse(must('docker', ['network', 'inspect', nets[0]]))[0];
  assert.equal(netInspect.Internal, true, 'sandbox-net must be internal: true');

  assert.equal(inspect.HostConfig.Privileged, false);
  assert.deepEqual(inspect.HostConfig.CapDrop, ['ALL']);
  assert.equal(inspect.HostConfig.CapAdd ?? null, null);
  assert.ok(!inspect.Config.Env.some((e) => e.includes(SENTINEL_SECRET)), 'sentinel secret must never enter mcp-gateway env');

  assert.equal(okIn(gatewayId, 'whoami').trim(), 'node');
  const status = okIn(gatewayId, 'cat /proc/self/status');
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^CapBnd:\s+0+$/m);
  assert.match(status, /^CapPrm:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.equal(okIn(gatewayId, 'find / -xdev -type f \\( -perm -4000 -o -perm -2000 \\) 2>/dev/null; true').trim(), '');

  // Direct internet must fail from mcp-gateway (internal sandbox-net).
  const direct = execIn(
    gatewayId,
    `node -e "const s=require('net').connect({host:'1.1.1.1',port:443,timeout:2000});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));s.on('timeout',()=>process.exit(1));"`,
  );
  assert.notEqual(direct.code, 0, 'direct internet from mcp-gateway must fail');
});
