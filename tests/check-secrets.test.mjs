// Tier 1 unit test for core/base/mcp/check-secrets.sh against a mock egress-proxy /status endpoint.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(REPO, 'core/base/mcp/check-secrets.sh');

function runScript(statusUrl) {
  return new Promise((resolve) => {
    execFile(
      'sh',
      [SCRIPT],
      {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, DEV_SETUP_PROXY_STATUS_URL: statusUrl },
      },
      (err, stdout, stderr) => {
        resolve({ status: err ? err.code : 0, stdout, stderr });
      },
    );
  });
}

async function withStatusServer(body, fn) {
  const srv = createServer((req, res) => {
    if (req.url === '/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  try {
    return await fn(`http://127.0.0.1:${port}/status`);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

test('core/base/mcp/check-secrets.sh passes POSIX sh syntax check', () => {
  const res = spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(res.status, 0, `syntax error: ${res.stderr}`);
});

test('core/base/mcp/check-secrets.sh warns for missing secrets from /status without recommending remoteEnv', async () => {
  await withStatusServer(
    JSON.stringify({ missingSecrets: ['CLOUDFLARE_API_TOKEN', 'DEV_SETUP_GITHUB_PAT'] }),
    async (statusUrl) => {
      const res = await runScript(statusUrl);
      assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, /WARNING:.*CLOUDFLARE_API_TOKEN/);
      assert.match(res.stderr, /WARNING:.*DEV_SETUP_GITHUB_PAT/);
      assert.match(res.stderr, /Export CLOUDFLARE_API_TOKEN on the host/i);
      assert.match(res.stderr, /recreate/i);
      assert.doesNotMatch(res.stderr, /remoteEnv/i, 'must never recommend remoteEnv injection into dev');
    },
  );
});

test('core/base/mcp/check-secrets.sh stays silent when all secrets are set or proxy is unreachable', async () => {
  await withStatusServer(JSON.stringify({ missingSecrets: [] }), async (statusUrl) => {
    const res = await runScript(statusUrl);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, '');
  });

  // Unreachable endpoint must fail-open (exit 0) so post-start.sh never blocks container boot.
  const unreachable = await runScript('http://127.0.0.1:1/status');
  assert.equal(unreachable.status, 0);
  assert.equal(unreachable.stderr, '');
});
