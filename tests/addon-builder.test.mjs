// Tier 1 unit tests for core/addon-builder/cli.mjs and build-time extension rendering.
// Uses local bare-git fixtures and an in-process HTTP server; zero Docker, zero internet.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireFromSkill = createRequire(new URL('../skills/dev-container/scripts/package.json', import.meta.url));
const { parse: parseToml } = requireFromSkill('smol-toml');

const REPO = fileURLToPath(new URL('..', import.meta.url));
const CLI = join(REPO, 'core/addon-builder/cli.mjs');
const CLAUDE_POLICY = join(REPO, 'catalog/kits/claude/managed-settings.json');
const CODEX_BASE = join(REPO, 'catalog/kits/codex/config.toml');

const root = mkdtempSync(join(tmpdir(), 'addon-builder-test-'));
const gitBase = join(root, 'git');
const kitsEtc = join(root, 'kits-etc');
const sha = {};

const git = (cwd, ...a) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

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
  const bare = join(gitBase, `acme/${name}.git`);
  git(root, 'clone', '-q', '--bare', work, bare);
  git(bare, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  return { work, bare };
}

function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

before(() => {
  mkdirSync(join(kitsEtc, 'claude'), { recursive: true });
  mkdirSync(join(kitsEtc, 'codex'), { recursive: true });
  writeFileSync(join(kitsEtc, 'claude/managed-settings.json'), readFileSync(CLAUDE_POLICY));
  writeFileSync(join(kitsEtc, 'codex/config.toml'), readFileSync(CODEX_BASE));

  makeRepo('ext', {
    'skills/greet/SKILL.md': '---\nname: greet\ndescription: greet skill\n---\nHello from build!\n',
    'plugins/helper/.claude-plugin/plugin.json': JSON.stringify({ name: 'helper', version: '1.0.0' }),
    'plugins/helper/skills/helper/SKILL.md': '---\nname: helper\ndescription: helper\n---\n',
    'hooks/on-start.sh': '#!/bin/sh\necho hook-ran\n',
  });
});

after(() => rmSync(root, { recursive: true, force: true }));

test('addon-builder CLI renders /out/ tree with skills, plugins, hooks, MCPs, 0755/0644 perms, and zero sidecar configs', () => {
  const inputPath = join(root, 'resolved-full.json');
  const outDir = join(root, 'out-full');
  writeFileSync(
    inputPath,
    JSON.stringify({
      agents: ['claude', 'codex'],
      gatewayUrl: 'http://mcp-gateway:8090/mcp',
      addons: [
        { kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/ext', path: 'skills/greet', sha: sha.ext } },
        { kind: 'plugin', agents: ['claude'], source: { github: 'acme/ext', path: 'plugins/helper', sha: sha.ext } },
        { kind: 'hook', agents: ['claude'], event: 'SessionStart', matcher: 'startup', source: { github: 'acme/ext', path: 'hooks/on-start.sh', sha: sha.ext } },
        { kind: 'mcp', name: 'my-stdio', agents: ['claude', 'codex'], source: { npm: '@acme/mcp-srv', version: '1.2.3' }, env: ['ACME_KEY'] },
        { kind: 'mcp-remote', name: 'my-remote', agents: ['claude'], url: 'https://mcp.remote.example/sse', bearerTokenEnv: 'REMOTE_TOKEN', egress: ['mcp.remote.example'] },
      ],
    }, null, 2),
  );

  runCli(['--input', inputPath, '--kits-etc', kitsEtc, '--out', outDir, '--git-base', gitBase]);

  // Skills landed in both active Agent trees.
  assert.match(readFileSync(join(outDir, 'etc/claude-code/.claude/skills/greet/SKILL.md'), 'utf8'), /Hello from build!/);
  assert.match(readFileSync(join(outDir, 'etc/codex/skills/greet/SKILL.md'), 'utf8'), /Hello from build!/);

  // Claude managed-settings.json merges kit policy + container-side marketplace/hook paths.
  const settings = JSON.parse(readFileSync(join(outDir, 'etc/claude-code/managed-settings.json'), 'utf8'));
  assert.equal(settings.allowManagedHooksOnly, true);
  assert.deepEqual(settings.strictKnownMarketplaces, [{ source: 'directory', path: '/opt/dev-setup/marketplaces/build' }]);
  assert.equal(settings.enabledPlugins['helper@dev-setup-build'], true);
  const hookCmd = settings.hooks.SessionStart[0].hooks[0].command;
  assert.match(hookCmd, /^\/opt\/dev-setup\/hooks\/build\/\d+-on-start\.sh$/);
  const renderedHook = join(outDir, 'opt/dev-setup/hooks/build', hookCmd.split('/').pop());
  assert.ok(existsSync(renderedHook));
  assert.equal(statSync(renderedHook).mode & 0o777, 0o755);

  // Marketplace files exist under opt/dev-setup/marketplaces/.
  const mkt = JSON.parse(readFileSync(join(outDir, 'opt/dev-setup/marketplaces/build/.claude-plugin/marketplace.json'), 'utf8'));
  assert.deepEqual(mkt.plugins, [{ name: 'helper', source: './plugins/helper' }]);

  // MCP configs normalize gatewayUrl (no /mcp/mcp duplication).
  const claudeMcp = JSON.parse(readFileSync(join(outDir, 'etc/claude-code/managed-mcp.json'), 'utf8'));
  assert.deepEqual(claudeMcp.mcpServers['my-stdio'], { type: 'http', url: 'http://mcp-gateway:8090/mcp/my-stdio' });
  assert.deepEqual(claudeMcp.mcpServers['my-remote'], {
    type: 'http',
    url: 'https://mcp.remote.example/sse',
    headers: { Authorization: 'Bearer ${REMOTE_TOKEN}' },
  });
  const codexToml = parseToml(readFileSync(join(outDir, 'etc/codex/config.toml'), 'utf8'));
  assert.equal(codexToml.sandbox_mode, 'danger-full-access');
  assert.deepEqual({ ...codexToml.mcp_servers['my-stdio'] }, { url: 'http://mcp-gateway:8090/mcp/my-stdio' });

  // Permissions are normalized to 0755/0644.
  assert.equal(statSync(outDir).mode & 0o777, 0o755);
  assert.equal(statSync(join(outDir, 'etc/claude-code')).mode & 0o777, 0o755);
  assert.equal(statSync(join(outDir, 'etc/claude-code/managed-settings.json')).mode & 0o777, 0o644);
  assert.equal(statSync(join(outDir, 'etc/codex/config.toml')).mode & 0o777, 0o644);

  // Never writes sidecar configs or /etc/dev-setup/secrets.
  assert.ok(!existsSync(join(outDir, 'egress-proxy.json')));
  assert.ok(!existsSync(join(outDir, 'mcp-gateway.json')));
  assert.ok(!existsSync(join(outDir, 'etc/dev-setup/secrets')));
  assert.ok(!existsSync(join(outDir, 'secrets')));

  // Single-agent build omits inactive agent completely.
  const claudeOnlyInput = join(root, 'resolved-claude-only.json');
  const claudeOnlyOut = join(root, 'out-claude-only');
  writeFileSync(
    claudeOnlyInput,
    JSON.stringify({
      agents: ['claude'],
      addons: [
        { kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/ext', path: 'skills/greet', sha: sha.ext } },
      ],
    }, null, 2),
  );
  runCli(['--input', claudeOnlyInput, '--kits-etc', kitsEtc, '--out', claudeOnlyOut, '--git-base', gitBase]);
  assert.ok(existsSync(join(claudeOnlyOut, 'etc/claude-code/.claude/skills/greet/SKILL.md')));
  assert.ok(!existsSync(join(claudeOnlyOut, 'etc/codex')), 'inactive codex agent must not be rendered');
  assert.ok(!existsSync(join(claudeOnlyOut, 'etc/claude-code/managed-mcp.json')), 'managed-mcp.json must be omitted when no MCPs exist');
});

test('addon-builder reuses bare-mirror --git-cache across builds without re-cloning unchanged SHAs', () => {
  const { work, bare } = makeRepo('cacheable', {
    'skills/s1/SKILL.md': '---\nname: s1\ndescription: v1\n---\nv1\n',
    'plugins/p1/.claude-plugin/plugin.json': JSON.stringify({ name: 'p1', version: '1.0.0' }),
    'hooks/h1.sh': '#!/bin/sh\necho v1\n',
  });
  const sha1 = sha.cacheable;

  // Add a second commit to the same repo and push to bare mirror.
  writeFileSync(join(work, 'skills/s1/SKILL.md'), '---\nname: s1\ndescription: v2\n---\nv2\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'v2');
  const sha2 = git(work, 'rev-parse', 'HEAD');
  git(work, 'push', '-q', bare, 'main');

  const cacheDir = join(root, 'git-cache');
  const input1 = join(root, 'resolved-cache-1.json');
  const out1 = join(root, 'out-cache-1');
  writeFileSync(
    input1,
    JSON.stringify({
      agents: ['claude'],
      addons: [
        { kind: 'skill', agents: ['claude'], source: { github: 'acme/cacheable', path: 'skills/s1', sha: sha1 } },
        { kind: 'plugin', agents: ['claude'], source: { github: 'acme/cacheable', path: 'plugins/p1', sha: sha1 } },
        { kind: 'hook', agents: ['claude'], event: 'SessionStart', source: { github: 'acme/cacheable', path: 'hooks/h1.sh', sha: sha1 } },
      ],
    }),
  );
  runCli(['--input', input1, '--kits-etc', kitsEtc, '--out', out1, '--git-base', gitBase, '--git-cache', cacheDir]);
  assert.match(readFileSync(join(out1, 'etc/claude-code/.claude/skills/s1/SKILL.md'), 'utf8'), /v1/);

  // Fetch sha2 into the same bare mirror (proves multiple SHAs coexist in one mirror).
  const input2 = join(root, 'resolved-cache-2.json');
  const out2 = join(root, 'out-cache-2');
  writeFileSync(
    input2,
    JSON.stringify({
      agents: ['claude'],
      addons: [
        { kind: 'skill', agents: ['claude'], source: { github: 'acme/cacheable', path: 'skills/s1', sha: sha2 } },
      ],
    }),
  );
  runCli(['--input', input2, '--kits-etc', kitsEtc, '--out', out2, '--git-base', gitBase, '--git-cache', cacheDir]);
  assert.match(readFileSync(join(out2, 'etc/claude-code/.claude/skills/s1/SKILL.md'), 'utf8'), /v2/);

  // Remove the upstream bare repo completely: re-running for sha1 must succeed purely from --git-cache!
  rmSync(bare, { recursive: true, force: true });
  const out3 = join(root, 'out-cache-3');
  runCli(['--input', input1, '--kits-etc', kitsEtc, '--out', out3, '--git-base', gitBase, '--git-cache', cacheDir]);
  assert.match(readFileSync(join(out3, 'etc/claude-code/.claude/skills/s1/SKILL.md'), 'utf8'), /v1/);
  assert.ok(existsSync(join(out3, 'opt/dev-setup/marketplaces/build/plugins/p1/.claude-plugin/plugin.json')));
});

function startAuthedGitHttpServer(projectRoot, expectedToken) {
  const expectedHeader = `Basic ${Buffer.from(`x-access-token:${expectedToken}`).toString('base64')}`;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== expectedHeader) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized\n');
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const child = spawn('git', ['http-backend'], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    req.pipe(child.stdin);
    const chunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stdout.on('end', () => {
      const buf = Buffer.concat(chunks);
      const sep = buf.indexOf('\r\n\r\n');
      const headerLen = sep !== -1 ? 4 : 2;
      const splitAt = sep !== -1 ? sep : buf.indexOf('\n\n');
      const rawHeaders = buf.subarray(0, splitAt).toString('utf8');
      const body = buf.subarray(splitAt + headerLen);
      let status = 200;
      const headers = {};
      for (const line of rawHeaders.split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 200;
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.end(body);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}/` });
    });
  });
}

function collectFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) out.push(...collectFiles(full));
    else if (st.isFile()) out.push(full);
  }
  return out;
}

function runCliAsync(args) {
  return execFileAsync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

test('addon-builder authenticates private git fetches via --git-pat-file without persisting token bytes', async () => {
  const fakePat = 'ghp_TestSecretTokenNeverPersist1234567890';
  const fakePatB64 = Buffer.from(`x-access-token:${fakePat}`).toString('base64');
  const patFile = join(root, 'git_pat');
  writeFileSync(patFile, `${fakePat}\n`, { mode: 0o600 });

  const { server, baseUrl } = await startAuthedGitHttpServer(gitBase, fakePat);
  try {
    const inputPath = join(root, 'resolved-private.json');
    const outDir = join(root, 'out-private');
    const cacheDir = join(root, 'git-cache-private');
    writeFileSync(
      inputPath,
      JSON.stringify({
        agents: ['claude'],
        addons: [
          { kind: 'skill', agents: ['claude'], private: true, source: { github: 'acme/ext', path: 'skills/greet', sha: sha.ext } },
        ],
      }),
    );

    // Without --git-pat-file, private repo fetch must fail (401).
    await assert.rejects(
      runCliAsync(['--input', inputPath, '--kits-etc', kitsEtc, '--out', outDir, '--git-base', baseUrl]),
      /401|Authentication failed|cannot fetch/i,
    );

    // With --git-pat-file, fetch succeeds and zero token bytes (raw or base64) persist in cache or /out.
    await runCliAsync(['--input', inputPath, '--kits-etc', kitsEtc, '--out', outDir, '--git-base', baseUrl, '--git-cache', cacheDir, '--git-pat-file', patFile]);
    assert.match(readFileSync(join(outDir, 'etc/claude-code/.claude/skills/greet/SKILL.md'), 'utf8'), /Hello from build!/);

    for (const file of [...collectFiles(cacheDir), ...collectFiles(outDir)]) {
      const content = readFileSync(file, 'latin1');
      assert.ok(!content.includes(fakePat), `raw PAT leaked into ${file}`);
      assert.ok(!content.includes(fakePatB64), `base64 PAT leaked into ${file}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('addon-builder fails closed on invalid manifest without mutating existing --out', () => {
  const outDir = join(root, 'out-failclosed');
  const goodInput = join(root, 'resolved-good.json');
  writeFileSync(goodInput, JSON.stringify({ agents: ['claude'], addons: [] }));
  runCli(['--input', goodInput, '--kits-etc', kitsEtc, '--out', outDir, '--git-base', gitBase]);
  const beforeSettings = readFileSync(join(outDir, 'etc/claude-code/managed-settings.json'), 'utf8');

  const badInput = join(root, 'resolved-bad.json');
  writeFileSync(
    badInput,
    JSON.stringify({
      agents: ['claude'],
      addons: [{ kind: 'skill', agents: ['claude'], source: { github: 'acme/ext', path: 'skills/greet', sha: 'main' } }],
    }),
  );
  assert.throws(() => runCli(['--input', badInput, '--kits-etc', kitsEtc, '--out', outDir, '--git-base', gitBase]));
  assert.equal(readFileSync(join(outDir, 'etc/claude-code/managed-settings.json'), 'utf8'), beforeSettings);
});

test('addon-builder CLI executes when invoked through a symlink (as in the container image)', () => {
  const link = join(root, 'cli-symlink.mjs');
  symlinkSync(CLI, link);
  assert.throws(
    () => execFileSync(process.execPath, [link], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    (err) => err.status === 1 && /missing required flag/.test(err.stderr),
  );
});
