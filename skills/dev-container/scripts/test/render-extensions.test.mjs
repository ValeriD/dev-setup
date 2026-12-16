// Tier 1 unit tests for `dev-container.mjs render-extensions`.
// Uses local bare-git fixtures; no network, no Docker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;

const root = mkdtempSync(join(tmpdir(), 'dc-render-ext-'));
const gitBase = join(root, 'git');
const sha = {};
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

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
  git(root, 'clone', '-q', '--bare', work, join(gitBase, `acme/${name}.git`));
}

before(() => {
  makeRepo('ext', {
    'skills/hello/SKILL.md': '---\nname: hello\ndescription: hello skill\n---\nHi from skill\n',
    'plugins/p1/.claude-plugin/plugin.json': JSON.stringify({ name: 'p1', version: '1.0.0' }),
    'hooks/check.sh': '#!/bin/sh\necho ok\n',
  });
});
after(() => rmSync(root, { recursive: true, force: true }));

test('render-extensions renders .devcontainer/generated/ from Base + Variant + Project and preserves egress-proxy injectRoutes', async () => {
  const project = mkdtempSync(join(root, 'proj-'));
  const tpl = await run(
    ['render-template', 'node', project, '--image', IMAGE, '--option', 'githubRepo=ValeriD/demo-app'],
    { repo: REPO },
  );
  assert.equal(tpl.code, 0, JSON.stringify(tpl.doc));

  writeFileSync(
    join(project, '.devcontainer/extensions.json'),
    JSON.stringify({
      extensions: [
        { kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/ext', path: 'skills/hello', sha: sha.ext }, egress: ['hello.example.com'] },
        { kind: 'plugin', agents: ['claude'], source: { github: 'acme/ext', path: 'plugins/p1', sha: sha.ext } },
        { kind: 'hook', agents: ['claude'], event: 'SessionStart', source: { github: 'acme/ext', path: 'hooks/check.sh', sha: sha.ext } },
        { kind: 'mcp', name: 'demo-mcp', agents: ['claude', 'codex'], source: { npm: '@acme/demo-mcp', version: '2.0.0' }, env: ['DEMO_KEY'], egress: ['api.demo.example'] },
      ],
      egress: ['extra.example.com'],
    }, null, 2),
  );

  const res = await run(['render-extensions', project, '--git-base', gitBase], { repo: REPO });
  assert.equal(res.code, 0, JSON.stringify(res.doc));
  assert.equal(res.doc.ok, true);
  assert.equal(res.doc.variant, 'node');
  assert.deepEqual(res.doc.mcp, ['demo-mcp']);
  assert.deepEqual(res.doc.gatewayServers, ['demo-mcp']);

  const gen = join(project, '.devcontainer/generated');
  assert.ok(existsSync(join(gen, 'claude/.claude/skills/hello/SKILL.md')));
  assert.ok(existsSync(join(gen, 'codex/skills/hello/SKILL.md')));
  assert.ok(existsSync(join(gen, 'claude/managed-settings.json')));
  assert.ok(existsSync(join(gen, 'claude/managed-mcp.json')));
  assert.ok(existsSync(join(gen, 'codex/config.toml')));
  assert.ok(existsSync(join(gen, 'mcp-gateway.json')));

  // Preserved GitHub injectRoute while merging Base + Project + extension allowDomains.
  const proxyCfg = JSON.parse(readFileSync(join(gen, 'egress-proxy.json'), 'utf8'));
  assert.ok(proxyCfg.allowDomains.includes('registry.npmjs.org'), 'Base egress retained');
  assert.ok(proxyCfg.allowDomains.includes('hello.example.com'), 'skill egress merged');
  assert.ok(proxyCfg.allowDomains.includes('api.demo.example'), 'mcp egress merged');
  assert.ok(proxyCfg.allowDomains.includes('extra.example.com'), 'project top-level egress merged');
  assert.equal(proxyCfg.injectRoutes.length, 1);
  assert.match(proxyCfg.injectRoutes[0].allowedPathRegex, /ValeriD\/demo-app/);

  // World-readable dirs & files.
  assert.equal(statSync(gen).mode & 0o777, 0o755);
  assert.equal(statSync(join(gen, 'claude/managed-mcp.json')).mode & 0o777, 0o644);
});

test('render-extensions fails closed on invalid manifest with ok: false and problems', async () => {
  const project = mkdtempSync(join(root, 'proj-bad-'));
  const tpl = await run(['render-template', 'node', project, '--image', IMAGE], { repo: REPO });
  assert.equal(tpl.code, 0);

  writeFileSync(
    join(project, '.devcontainer/extensions.json'),
    JSON.stringify({
      extensions: [{ kind: 'skill', agents: ['claude'], source: { github: 'acme/ext', path: 'skills/hello', sha: 'floating' } }],
    }),
  );

  const res = await run(['render-extensions', project, '--git-base', gitBase], { repo: REPO });
  assert.equal(res.code, 1);
  assert.equal(res.doc.ok, false);
  assert.ok(Array.isArray(res.doc.problems) && res.doc.problems.length > 0);
});
