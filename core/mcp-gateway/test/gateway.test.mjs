// Tier 1 unit & in-process integration tests for mcp-gateway (ADR-0007).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, validateConfig, resolveBinPath } from '../config.mjs';
import { installGatewayServers } from '../install.mjs';
import { createGatewayServer } from '../bridge.mjs';

function makeFakeMcpPackage(mcpRoot, serverName, pkgName, version, scriptBody) {
  const pkgDir = join(mcpRoot, serverName, 'node_modules', pkgName);
  mkdirSync(join(pkgDir, 'bin'), { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: pkgName, version, bin: { [pkgName.split('/').pop()]: 'bin/server.mjs' } }),
  );
  writeFileSync(join(pkgDir, 'bin/server.mjs'), scriptBody);
  return join(pkgDir, 'bin/server.mjs');
}

const ECHO_SERVER_SCRIPT = `
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) {
    if (msg.method === 'notifications/ping') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/pong', params: { ok: true } }) + '\\n');
    }
    return;
  }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: [{ name: 'echo', description: 'Echo input', inputSchema: { type: 'object' } }] },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    if (name === 'crash') {
      process.exit(1);
    }
    if (name === 'delay') {
      const ms = Number(msg.params?.arguments?.ms ?? 10);
      const tag = msg.params?.arguments?.tag ?? '';
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'tag:' + tag }] },
        }) + '\\n');
      }, ms);
      return;
    }
    if (name === 'env') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({
              allowed: process.env.ALLOWED_VAR ?? null,
              secret: process.env.UNDECLARED_HOST_SECRET ?? null,
              proxy: process.env.HTTPS_PROXY ?? null,
            }),
          }],
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: String(msg.params?.arguments?.text ?? '') }] },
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

test('validateConfig accepts valid pinned config and rejects invalid or unpinned configs (INV-8)', () => {
  const lockfile = "lockfileVersion: '9.0'\n";
  const valid = validateConfig({
    servers: [
      { name: 'playwright', source: { npm: '@playwright/mcp', version: '0.0.42' }, env: ['PW_TEST_CONNECT_WS_ENDPOINT'], lockfile },
    ],
  });
  assert.equal(valid.servers.length, 1);
  assert.equal(valid.servers[0].name, 'playwright');
  assert.equal(valid.servers[0].lockfile, lockfile);
  for (const bad of [{}, { lockfile: '' }, { lockfile: {} }]) {
    assert.throws(() => validateConfig({ servers: [{ name: 'a', source: { npm: 'foo', version: '1.0.0' }, ...bad }] }), /must declare "lockfile"/);
  }

  assert.throws(() => validateConfig(null), /object/);
  assert.throws(() => validateConfig({}), /servers/);
  assert.throws(() => validateConfig({ servers: [{ name: '../evil', source: { npm: 'foo', version: '1.0.0' } }] }), /invalid server name/);
  assert.throws(() => validateConfig({ servers: [{ name: 'a', source: { npm: 'foo', version: '^1.0.0' } }] }), /exact semver/);
  assert.throws(() => validateConfig({ servers: [{ name: 'a', source: { npm: 'foo', version: 'latest' } }] }), /exact semver/);
  assert.throws(() => validateConfig({ servers: [{ name: 'a', source: { npm: 'foo', version: '1.0.0' }, env: ['bad-name'], lockfile }] }), /invalid env var/);
  assert.throws(() => validateConfig({
    servers: [
      { name: 'dup', source: { npm: 'a', version: '1.0.0' }, lockfile },
      { name: 'dup', source: { npm: 'b', version: '1.0.0' }, lockfile },
    ],
  }), /duplicate server name/);
  assert.throws(() => validateConfig({ servers: [{ name: 'a', source: { npm: 'foo', version: '1.0.0' }, command: '/bin/sh' }] }), /unexpected property/);

  const dir = mkdtempSync(join(tmpdir(), 'mcp-gw-cfg-'));
  try {
    const badFile = join(dir, 'bad.json');
    writeFileSync(badFile, '{not-json');
    assert.throws(() => loadConfig(badFile), /JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveBinPath blocks path traversal escaping the package directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-gw-bin-'));
  try {
    const pkgDir = join(dir, 'pkg');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'evil', bin: '../../etc/passwd' }));
    assert.throws(() => resolveBinPath(pkgDir, 'evil'), /escapes package directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installGatewayServers installs frozen from the lock under the ADR-0001 policy, and reuses only the same version and lock', () => {
  const mcpRoot = mkdtempSync(join(tmpdir(), 'mcp-gw-install-'));
  try {
    const calls = [];
    let fail = false;
    const fakeExec = (cmd, args, opts) => {
      const read = (name) => readFileSync(join(opts.cwd, name), 'utf8');
      calls.push({ cmd, args, env: opts.env, pkg: JSON.parse(read('package.json')), lockfile: read('pnpm-lock.yaml') });
      // Simulate pnpm installing the requested package, also when it then fails.
      const [[npm, version]] = Object.entries(calls.at(-1).pkg.dependencies);
      makeFakeMcpPackage(mcpRoot, 'demo', npm, version, ECHO_SERVER_SCRIPT);
      if (fail) throw new Error('ERR_PNPM_IGNORED_BUILDS');
    };

    const server = (version, lockfile) => [{ name: 'demo', source: { npm: '@acme/demo', version }, env: [], lockfile }];
    const install = (servers) => installGatewayServers(servers, { mcpRoot, execFile: fakeExec })[0].cached;

    assert.equal(install(server('1.2.3', 'lock-a')), false);
    assert.equal(calls[0].cmd, 'pnpm');
    assert.deepEqual(calls[0].args, ['install', '--frozen-lockfile', '--ignore-workspace']);
    assert.deepEqual(calls[0].pkg.dependencies, { '@acme/demo': '1.2.3' });
    assert.equal(calls[0].lockfile, 'lock-a');
    // Assert ADR-0001 supply-chain policy literals directly (independent of production constant).
    assert.equal(calls[0].env.pnpm_config_minimum_release_age, '10080');
    assert.equal(calls[0].env.pnpm_config_minimum_release_age_strict, 'true');
    assert.equal(calls[0].env.pnpm_config_trust_policy, 'no-downgrade');
    assert.equal(calls[0].env.pnpm_config_strict_dep_builds, 'true');
    assert.equal(calls[0].env.pnpm_config_block_exotic_subdeps, 'true');

    assert.equal(install(server('1.2.3', 'lock-a')), true);
    assert.equal(calls.length, 1);
    // Another lock for the same version, or another version with the same lock, installs again.
    assert.equal(install(server('1.2.3', 'lock-b')), false);
    assert.equal(install(server('1.2.4', 'lock-b')), false);
    assert.equal(calls.length, 3);

    fail = true;
    assert.throws(() => install(server('1.2.4', 'lock-c')), /IGNORED_BUILDS/);
    assert.ok(!existsSync(join(mcpRoot, 'demo')), 'a failed install is not reused');
  } finally {
    rmSync(mcpRoot, { recursive: true, force: true });
  }
});

test('HTTP/SSE bridge proxies JSON-RPC calls, notifications, concurrency, SSE, env isolation, and crash recovery', async () => {
  const mcpRoot = mkdtempSync(join(tmpdir(), 'mcp-gw-bridge-'));
  const binPath = makeFakeMcpPackage(mcpRoot, 'echo', '@test/echo', '1.0.0', ECHO_SERVER_SCRIPT);

  const gw = createGatewayServer(
    [{ name: 'echo', binPath, env: ['ALLOWED_VAR'] }],
    {
      baseEnv: {
        PATH: process.env.PATH,
        HTTPS_PROXY: 'http://egress-proxy:3128',
        ALLOWED_VAR: 'visible-value',
        UNDECLARED_HOST_SECRET: 'super-secret-must-not-leak',
      },
      requestTimeoutMs: 5000,
      maxBodyBytes: 4096,
    },
  );

  await gw.listen(0, '127.0.0.1');
  const { port } = gw.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. /healthz
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok', servers: ['echo'] });

    // 2. initialize + tools/list + tools/call over JSON
    const initResp = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(initResp.status, 200);
    assert.match(initResp.headers.get('content-type'), /^application\/json/);
    const initJson = await initResp.json();
    assert.equal(initJson.id, 1);
    assert.equal(initJson.result.serverInfo.name, 'echo');

    // 3. Notification returns 202 Accepted
    const notifResp = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifResp.status, 202);

    // 4. text/event-stream response when client accepts only SSE
    const sseCall = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'sse-1', method: 'tools/call', params: { name: 'echo', arguments: { text: 'hello-sse' } } }),
    });
    assert.equal(sseCall.status, 200);
    assert.match(sseCall.headers.get('content-type'), /^text\/event-stream/);
    const sseText = await sseCall.text();
    assert.match(sseText, /event: message\ndata: /);
    const dataLine = sseText.split('\n').find((l) => l.startsWith('data: '));
    const parsedSse = JSON.parse(dataLine.slice(6));
    assert.equal(parsedSse.id, 'sse-1');
    assert.equal(parsedSse.result.content[0].text, 'hello-sse');

    // 5. Concurrent requests with colliding client id=1 are correlated independently
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/mcp/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delay', arguments: { ms: 40, tag: 'slow' } } }),
      }).then((r) => r.json()),
      fetch(`${baseUrl}/mcp/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'delay', arguments: { ms: 5, tag: 'fast' } } }),
      }).then((r) => r.json()),
    ]);
    assert.equal(r1.id, 1);
    assert.equal(r1.result.content[0].text, 'tag:slow');
    assert.equal(r2.id, 1);
    assert.equal(r2.result.content[0].text, 'tag:fast');

    // 6. Env isolation: child sees proxy + ALLOWED_VAR, never UNDECLARED_HOST_SECRET
    const envResp = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'env', arguments: {} } }),
    }).then((r) => r.json());
    const envData = JSON.parse(envResp.result.content[0].text);
    assert.equal(envData.allowed, 'visible-value');
    assert.equal(envData.proxy, 'http://egress-proxy:3128');
    assert.equal(envData.secret, null);

    // 7. GET /mcp/echo SSE stream delivers server-initiated notifications
    const ac = new AbortController();
    const streamResp = await fetch(`${baseUrl}/mcp/echo`, {
      headers: { accept: 'text/event-stream' },
      signal: ac.signal,
    });
    assert.equal(streamResp.status, 200);
    const reader = streamResp.body.getReader();
    const dec = new TextDecoder();
    await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/ping' }),
    });
    let received = '';
    while (!received.includes('notifications/pong')) {
      const { value, done } = await reader.read();
      if (done) break;
      received += dec.decode(value, { stream: true });
    }
    ac.abort();
    assert.match(received, /notifications\/pong/);

    // 8. Unknown server -> 404, malformed JSON -> 400, oversized body -> 413, DELETE -> 204
    assert.equal((await fetch(`${baseUrl}/mcp/unknown`, { method: 'POST', body: '{}' })).status, 404);
    assert.equal((await fetch(`${baseUrl}/mcp/echo`, { method: 'POST', body: '{bad' })).status, 400);
    assert.equal(
      (await fetch(`${baseUrl}/mcp/echo`, { method: 'POST', body: 'x'.repeat(5000) })).status,
      413,
    );
    assert.equal((await fetch(`${baseUrl}/mcp/echo`, { method: 'DELETE' })).status, 204);

    // 9. Crash recovery: child exit returns 502, next request respawns cleanly
    const crashResp = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'crash', arguments: {} } }),
    });
    assert.equal(crashResp.status, 502);
    const afterCrash = await fetch(`${baseUrl}/mcp/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'echo', arguments: { text: 'back-up' } } }),
    }).then((r) => r.json());
    assert.equal(afterCrash.result.content[0].text, 'back-up');
  } finally {
    await gw.close();
    rmSync(mcpRoot, { recursive: true, force: true });
  }
});
