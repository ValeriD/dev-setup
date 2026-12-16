// Tier 2 scoped Compose smoke test for Ticket 04 (host-rendered extensions +
// zero /opt/dev-setup/installer in the dev container image).
// Boots ONE shared 2-container Compose stack (`egress-proxy` + `dev`) using
// host-rendered `.devcontainer/generated/` mounted read-only into `dev`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = process.env.DEV_SETUP_TEST_IMAGE || 'dev-setup-node:host-ext-smoke';
const PROXY_IMAGE = process.env.DEV_SETUP_EGRESS_PROXY_IMAGE || 'dev-setup-egress-proxy:smoke';
const PROJECT_NAME = `devsetup-hostext-${process.pid}`;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

let rootDir;
let projectDir;
let composeFile;
let devId;

function compose(args) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      DEV_SETUP_GITHUB_PAT: 'ghp_SMOKE_TEST_PAT',
      GIT_AUTHOR_NAME: 'Smoke Tester',
      GIT_AUTHOR_EMAIL: 'smoke@example.com',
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

before(async () => {
  if (!process.env.DEV_SETUP_EGRESS_PROXY_IMAGE) {
    must('docker', ['build', '-t', PROXY_IMAGE, join(REPO, 'egress-proxy')]);
  }
  if (!process.env.DEV_SETUP_TEST_IMAGE) {
    must('docker', ['build', '-t', DEV_IMAGE, '-f', join(REPO, 'variants/node/Dockerfile'), REPO]);
  }

  rootDir = mkdtempSync(join(tmpdir(), 'dev-setup-hostext-'));
  const gitBase = join(rootDir, 'git');
  const work = join(rootDir, 'work/ext');
  for (const [rel, body] of Object.entries({
    'skills/greet/SKILL.md': '---\nname: greet\ndescription: host rendered skill\n---\nHello from host-rendered skill!\n',
    'plugins/helper/.claude-plugin/plugin.json': JSON.stringify({ name: 'helper', version: '1.0.0' }),
    'plugins/helper/skills/helper/SKILL.md': '---\nname: helper\ndescription: helper plugin skill\n---\n',
    'hooks/on-start.sh': '#!/bin/sh\necho HOST_RENDERED_HOOK_OK\n',
  })) {
    mkdirSync(join(work, rel, '..'), { recursive: true });
    writeFileSync(join(work, rel), body);
  }
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
  git(rootDir, 'init', '-q', '-b', 'main', work);
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  const sha = git(work, 'rev-parse', 'HEAD');
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  git(rootDir, 'clone', '-q', '--bare', work, join(gitBase, 'acme/ext.git'));

  projectDir = join(rootDir, 'project');
  mkdirSync(join(projectDir, '.git/hooks'), { recursive: true });
  mkdirSync(join(projectDir, '.vscode'), { recursive: true });
  must('git', ['init', '-q'], { cwd: projectDir });

  const tpl = await runSkill(
    [
      'render-template', 'node', projectDir,
      '--image', `ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`,
      '--option', `egressProxyImage=${PROXY_IMAGE}`,
      '--option', 'githubRepo=ValeriD/demo-repo',
    ],
    { repo: REPO },
  );
  assert.equal(tpl.code, 0, JSON.stringify(tpl.doc));

  writeFileSync(
    join(projectDir, '.devcontainer/extensions.json'),
    JSON.stringify({
      extensions: [
        { kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/ext', path: 'skills/greet', sha }, egress: ['skills.example.com'] },
        { kind: 'plugin', agents: ['claude'], source: { github: 'acme/ext', path: 'plugins/helper', sha } },
        { kind: 'hook', agents: ['claude'], event: 'SessionStart', matcher: 'startup', source: { github: 'acme/ext', path: 'hooks/on-start.sh', sha } },
        { kind: 'mcp', name: 'demo-stdio', agents: ['claude', 'codex'], source: { npm: '@acme/demo-stdio', version: '1.0.0' }, env: ['DEMO_STDIO_KEY'], egress: ['api.demo.example'] },
        { kind: 'mcp-remote', name: 'demo-remote', agents: ['claude'], url: 'https://mcp.remote.example/sse', bearerTokenEnv: 'REMOTE_KEY', egress: ['mcp.remote.example'] },
      ],
      secrets: ['EXTRA_HOST_SECRET'],
    }, null, 2),
  );

  // Render extensions on the host before swapping in the local test image tag.
  const rendered = await runSkill(['render-extensions', projectDir, '--git-base', gitBase], { repo: REPO });
  assert.equal(rendered.code, 0, JSON.stringify(rendered.doc));

  composeFile = join(projectDir, '.devcontainer/docker-compose.yml');
  const composeText = readFileSync(composeFile, 'utf8')
    .replace(`ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`, DEV_IMAGE);
  writeFileSync(composeFile, composeText);

  const up = compose(['up', '-d', '--wait']);
  if (up.code !== 0) {
    const logs = compose(['logs', 'egress-proxy']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\nlogs:\n${logs.out}${logs.err}`);
  }
  devId = compose(['ps', '-q', 'dev']).out.trim();
  assert.ok(devId, 'dev container running');
});

after(() => {
  if (composeFile) compose(['down', '-v', '--remove-orphans']);
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

test('dev image has zero /opt/dev-setup/installer and keeps Base/Variant manifests', () => {
  assert.notEqual(devExec('test -e /opt/dev-setup/installer').code, 0, '/opt/dev-setup/installer must not exist in dev');
  assert.equal(devExec('test -r /opt/dev-setup/manifests/base.json').code, 0);
  assert.equal(devExec('test -r /opt/dev-setup/manifests/node.json').code, 0);
});

test('host-rendered skills, Claude plugins, hooks, MCP configs, and secrets work read-only inside dev', () => {
  // Skills are readable in both Agent paths and mounted read-only.
  assert.match(devOk('cat /etc/claude-code/.claude/skills/greet/SKILL.md'), /Hello from host-rendered skill!/);
  assert.match(devOk('cat /etc/codex/skills/greet/SKILL.md'), /Hello from host-rendered skill!/);
  assert.notEqual(devExec('touch /etc/claude-code/.claude/skills/evil').code, 0);
  assert.notEqual(devExec('touch /etc/codex/skills/evil').code, 0);

  // Claude managed-settings.json, marketplace plugin, and executable hook script work and are read-only.
  const settings = JSON.parse(devOk('cat /etc/claude-code/managed-settings.json'));
  assert.equal(settings.allowManagedHooksOnly, true);
  assert.equal(settings.enabledPlugins['helper@dev-setup-host'], true);
  const mktPath = settings.strictKnownMarketplaces[0].path;
  assert.equal(mktPath, '/opt/dev-setup/marketplaces/host');
  assert.equal(JSON.parse(devOk(`cat ${mktPath}/.claude-plugin/marketplace.json`)).plugins[0].name, 'helper');
  assert.equal(JSON.parse(devOk(`cat ${mktPath}/plugins/helper/.claude-plugin/plugin.json`)).name, 'helper');
  assert.notEqual(devExec(`touch ${mktPath}/evil`).code, 0);

  const hookCmd = settings.hooks.SessionStart[0].hooks[0].command;
  assert.match(hookCmd, /^\/opt\/dev-setup\/hooks\/host\/\d+-on-start\.sh$/);
  assert.equal(devOk(hookCmd).trim(), 'HOST_RENDERED_HOOK_OK');
  assert.notEqual(devExec(`echo bad >> ${hookCmd}`).code, 0);

  // MCP configs are present and read-only for both Agents.
  const claudeMcp = JSON.parse(devOk('cat /etc/claude-code/managed-mcp.json'));
  assert.deepEqual(claudeMcp.mcpServers['demo-stdio'], { type: 'http', url: 'http://mcp-gateway:8090/mcp/demo-stdio' });
  assert.equal(claudeMcp.mcpServers['demo-remote'].url, 'https://mcp.remote.example/sse');
  assert.notEqual(devExec('echo {} > /etc/claude-code/managed-mcp.json').code, 0);

  const codexCfg = devOk('cat /etc/codex/config.toml');
  assert.match(codexCfg, /http:\/\/mcp-gateway:8090\/mcp\/demo-stdio/);
  assert.notEqual(devExec('echo x >> /etc/codex/config.toml').code, 0);

  // Secrets list is mounted read-only and post-start.sh warns on unset secrets without failing.
  const postStart = devExec('sh /usr/local/share/dev-setup/post-start.sh');
  assert.equal(postStart.code, 0);
  assert.match(postStart.err, /EXTRA_HOST_SECRET/);

  // Host-side generated configs for sidecars exist and contain merged entries.
  const gw = JSON.parse(readFileSync(join(projectDir, '.devcontainer/generated/mcp-gateway.json'), 'utf8'));
  assert.equal(gw.servers[0].name, 'demo-stdio');
  const proxyCfg = JSON.parse(readFileSync(join(projectDir, '.devcontainer/generated/egress-proxy.json'), 'utf8'));
  assert.ok(proxyCfg.allowDomains.includes('skills.example.com'));
  assert.ok(proxyCfg.allowDomains.includes('api.demo.example'));
  assert.ok(existsSync(join(projectDir, '.devcontainer/generated/secrets')));
});
