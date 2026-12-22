// Tier 2/3 scoped Compose smoke test (ADR-0009 build-time extension rendering +
// zero /opt/dev-setup/installer in dev + zero git_pat secret leakage).
// Boots ONE shared 2-container Compose stack (`egress-proxy` + `dev`) built
// via `.devcontainer/Dockerfile` (`addon-builder` + scratch Kit overlays).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = process.env.DEV_SETUP_TEST_IMAGE || 'dev-setup-node:host-ext-smoke';
const PROXY_IMAGE = process.env.DEV_SETUP_EGRESS_PROXY_IMAGE || 'dev-setup-egress-proxy:smoke';
const SMOKE_PAT = 'ghp_SMOKE_TEST_PAT';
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
      DEV_SETUP_GITHUB_PAT: SMOKE_PAT,
      DEV_SETUP_ADDONS_GITHUB_PAT: SMOKE_PAT,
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
    must('docker', ['build', '-t', PROXY_IMAGE, join(REPO, 'core/egress-proxy')]);
  }
  if (!process.env.DEV_SETUP_TEST_IMAGE) {
    must('docker', ['build', '-t', DEV_IMAGE, '-f', join(REPO, 'catalog/toolchains/node/Dockerfile'), REPO]);
  }

  rootDir = mkdtempSync(join(tmpdir(), 'dev-setup-hostext-'));
  chmodSync(rootDir, 0o755); // allow container `node` (UID 1000) to traverse under CI runner (UID 1001)
  const gitBase = join(rootDir, 'git');
  const work = join(rootDir, 'work/ext');
  for (const [rel, body] of Object.entries({
    'skills/greet/SKILL.md': '---\nname: greet\ndescription: build rendered skill\n---\nHello from build-rendered skill!\n',
    'plugins/helper/.claude-plugin/plugin.json': JSON.stringify({ name: 'helper', version: '1.0.0' }),
    'plugins/helper/skills/helper/SKILL.md': '---\nname: helper\ndescription: helper plugin skill\n---\n',
    'hooks/on-start.sh': '#!/bin/sh\necho BUILD_RENDERED_HOOK_OK\n',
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
  chmodSync(projectDir, 0o777); // CI runner is UID 1001 while container `node` is UID 1000
  mkdirSync(join(projectDir, '.vscode'), { recursive: true });
  must('git', ['init', '-q'], { cwd: projectDir });

  const DUMMY_PROXY_DIGEST = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
  const DUMMY_GW_DIGEST = `ghcr.io/valerid/dev-setup/mcp-gateway@sha256:${'c'.repeat(64)}`;
  const DUMMY_BUILDER_DIGEST = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
  const extBuilderImg = process.env.DEV_SETUP_EXT_BUILDER_IMAGE || 'dev-setup-addon-builder:smoke';
  const claudeKitImg = process.env.DEV_SETUP_CLAUDE_KIT_IMAGE || 'dev-setup-kit-claude:smoke';
  const codexKitImg = process.env.DEV_SETUP_CODEX_KIT_IMAGE || 'dev-setup-kit-codex:smoke';
  if (!process.env.DEV_SETUP_EXT_BUILDER_IMAGE) must('docker', ['build', '-t', extBuilderImg, '-f', join(REPO, 'core/addon-builder/Dockerfile'), REPO]);
  if (!process.env.DEV_SETUP_CLAUDE_KIT_IMAGE) must('docker', ['build', '-t', claudeKitImg, join(REPO, 'catalog/kits/claude')]);
  if (!process.env.DEV_SETUP_CODEX_KIT_IMAGE) must('docker', ['build', '-t', codexKitImg, join(REPO, 'catalog/kits/codex')]);

  mkdirSync(join(projectDir, '.devcontainer'), { recursive: true });
  writeFileSync(
    join(projectDir, '.devcontainer/addons.json'),
    JSON.stringify({
      addons: [
        { kind: 'skill', agents: ['claude', 'codex'], private: true, source: { github: 'acme/ext', path: 'skills/greet', sha }, egress: ['skills.example.com'] },
        { kind: 'plugin', agents: ['claude'], source: { github: 'acme/ext', path: 'plugins/helper', sha } },
        { kind: 'hook', agents: ['claude'], event: 'SessionStart', matcher: 'startup', source: { github: 'acme/ext', path: 'hooks/on-start.sh', sha } },
        { kind: 'mcp', name: 'demo-stdio', agents: ['claude', 'codex'], source: { npm: '@acme/demo-stdio', version: '1.0.0' }, env: ['DEMO_STDIO_KEY'], egress: ['api.demo.example'] },
        { kind: 'mcp-remote', name: 'demo-remote', agents: ['claude'], url: 'https://mcp.remote.example/sse', bearerTokenEnv: 'REMOTE_KEY', egress: ['mcp.remote.example'] },
      ],
      secrets: ['EXTRA_HOST_SECRET'],
    }, null, 2),
  );

  // Assemble declarative .devcontainer/ (ADR-0009: zero host git execution).
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const assembled = await runSkill(
      [
        'assemble', 'node', projectDir,
        '--image', `ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`,
        '--egress-proxy-image', DUMMY_PROXY_DIGEST,
        '--mcp-gateway-image', DUMMY_GW_DIGEST,
        '--addon-builder-image', DUMMY_BUILDER_DIGEST,
        '--github-repo', 'ValeriD/demo-repo',
      ],
      { repo: REPO, kitsDir: pinnedKits },
    );
    assert.equal(assembled.code, 0, JSON.stringify(assembled.doc));

    // Copy local bare git fixture into build context and wire --git-base for offline build-time smoke.
    const ctxGitBase = join(projectDir, '.devcontainer/smoke-git');
    mkdirSync(join(ctxGitBase, 'acme'), { recursive: true });
    must('cp', ['-R', join(gitBase, 'acme/ext.git'), join(ctxGitBase, 'acme/ext.git')]);

    const claudeOverlay = JSON.parse(readFileSync(join(pinnedKits, 'claude/kit.json'), 'utf8')).image;
    const codexOverlay = JSON.parse(readFileSync(join(pinnedKits, 'codex/kit.json'), 'utf8')).image;
    const dfPath = join(projectDir, '.devcontainer/Dockerfile');
    writeFileSync(
      dfPath,
      readFileSync(dfPath, 'utf8')
        .replaceAll(`ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`, DEV_IMAGE)
        .replaceAll(DUMMY_BUILDER_DIGEST, extBuilderImg)
        .replaceAll(claudeOverlay, claudeKitImg)
        .replaceAll(codexOverlay, codexKitImg)
        .replace(
          'COPY addons.resolved.json /in/addons.resolved.json',
          'COPY smoke-git /in/smoke-git\nCOPY addons.resolved.json /in/addons.resolved.json',
        )
        .replace('--out /out \\', '--out /out \\\n      --git-base /in/smoke-git \\'),
    );
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }

  composeFile = join(projectDir, '.devcontainer/docker-compose.yml');
  writeFileSync(
    composeFile,
    readFileSync(composeFile, 'utf8')
      .replaceAll(DUMMY_PROXY_DIGEST, PROXY_IMAGE)
      .replaceAll(DUMMY_GW_DIGEST, DEV_IMAGE),
  );

  const up = compose(['up', '-d', '--build', '--wait', 'egress-proxy', 'dev']);
  if (up.code !== 0) {
    const logs = compose(['logs', 'egress-proxy']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\nlogs:\n${logs.out}${logs.err}`);
  }
  devId = compose(['ps', '-q', 'dev']).out.trim();
  assert.ok(devId, 'dev container running');
});

after(() => {
  // --rmi local: the dev image this project's compose built.
  if (composeFile) compose(['down', '-v', '--remove-orphans', '--rmi', 'local']);
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

test('dev image has zero /opt/dev-setup/installer and keeps Base/Variant manifests', () => {
  assert.notEqual(devExec('test -e /opt/dev-setup/installer').code, 0, '/opt/dev-setup/installer must not exist in dev');
  assert.equal(devExec('test -r /opt/dev-setup/manifests/base.json').code, 0);
  assert.equal(devExec('test -r /opt/dev-setup/manifests/node.json').code, 0);
});

test('build-rendered skills, Claude plugins, hooks, MCP configs, and zero git_pat leakage work read-only inside dev', () => {
  // Skills are readable in both Agent paths and baked root-owned read-only.
  assert.match(devOk('cat /etc/claude-code/.claude/skills/greet/SKILL.md'), /Hello from build-rendered skill!/);
  assert.match(devOk('cat /etc/codex/skills/greet/SKILL.md'), /Hello from build-rendered skill!/);
  assert.notEqual(devExec('touch /etc/claude-code/.claude/skills/evil').code, 0);
  assert.notEqual(devExec('touch /etc/codex/skills/evil').code, 0);

  // Claude managed-settings.json, marketplace plugin, and executable hook script work and are read-only.
  const settings = JSON.parse(devOk('cat /etc/claude-code/managed-settings.json'));
  assert.equal(settings.allowManagedHooksOnly, true);
  assert.equal(settings.enabledPlugins['helper@dev-setup-build'], true);
  const mktPath = settings.strictKnownMarketplaces[0].path;
  assert.equal(mktPath, '/opt/dev-setup/marketplaces/build');
  assert.equal(JSON.parse(devOk(`cat ${mktPath}/.claude-plugin/marketplace.json`)).plugins[0].name, 'helper');
  assert.equal(JSON.parse(devOk(`cat ${mktPath}/plugins/helper/.claude-plugin/plugin.json`)).name, 'helper');
  assert.notEqual(devExec(`touch ${mktPath}/evil`).code, 0);

  const hookCmd = settings.hooks.SessionStart[0].hooks[0].command;
  assert.match(hookCmd, /^\/opt\/dev-setup\/hooks\/build\/\d+-on-start\.sh$/);
  assert.equal(devOk(hookCmd).trim(), 'BUILD_RENDERED_HOOK_OK');
  assert.notEqual(devExec(`echo bad >> ${hookCmd}`).code, 0);

  // MCP configs are present and read-only for both Agents.
  const claudeMcp = JSON.parse(devOk('cat /etc/claude-code/managed-mcp.json'));
  assert.deepEqual(claudeMcp.mcpServers['demo-stdio'], { type: 'http', url: 'http://mcp-gateway:8090/mcp/demo-stdio' });
  assert.equal(claudeMcp.mcpServers['demo-remote'].url, 'https://mcp.remote.example/sse');

  // Zero git_pat secret bytes leak into docker history or anywhere in the final dev container filesystem.
  const builtImg = must('docker', ['inspect', '--format', '{{.Config.Image}}', devId]).trim();
  const hist = must('docker', ['history', '--no-trunc', builtImg]);
  assert.ok(!hist.includes(SMOKE_PAT), 'git_pat must never appear in docker history');
  assert.equal(
    devExec(`grep -rn "${SMOKE_PAT}" /etc /opt /home /root /tmp 2>/dev/null || true`).out.trim(),
    '',
    'git_pat must never appear in the final dev container filesystem',
  );
  assert.notEqual(devExec('echo {} > /etc/claude-code/managed-mcp.json').code, 0);

  const codexCfg = devOk('cat /etc/codex/config.toml');
  assert.match(codexCfg, /http:\/\/mcp-gateway:8090\/mcp\/demo-stdio/);
  assert.notEqual(devExec('echo x >> /etc/codex/config.toml').code, 0);

  // post-start.sh queries egress-proxy:8080/status via check-secrets.sh and exits 0 cleanly.
  const postStart = devExec('sh /usr/local/share/dev-setup/post-start.sh');
  assert.equal(postStart.code, 0);
});
