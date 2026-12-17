// Claude plugins and hooks unit tests against local bare-git fixtures.
// No network, no Docker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManifestError, mergeLayers, renderBuildExtensions } from '../extensions/index.mjs';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const KITS_ETC = join(REPO, 'kits');
const root = mkdtempSync(join(tmpdir(), 'extensions-claude-'));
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
  git(work, 'commit', '-q', '-m', 'x');
  sha[name] = git(work, 'rev-parse', 'HEAD');
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  git(root, 'clone', '-q', '--bare', work, join(gitBase, `acme/${name}.git`));
}
const pluginJson = (name) => JSON.stringify({ name, version: '1.0.0' });

before(() => {
  makeRepo('plugins', {
    'plugins/hi/.claude-plugin/plugin.json': pluginJson('hi'),
    'plugins/hi/skills/hi/SKILL.md': '---\nname: hi\ndescription: hi\n---\n',
    'hooks/fmt.sh': '#!/bin/sh\ntrue\n',
  });
  makeRepo('mkt', {
    '.claude-plugin/marketplace.json': JSON.stringify({
      name: 'upstream',
      owner: { name: 'x' },
      plugins: [
        { name: 'rel', source: './plugins/rel' },
        { name: 'ext', source: { source: 'github', repo: 'acme/plugins', sha: sha.plugins } },
        { name: 'floating', source: { source: 'github', repo: 'acme/plugins', ref: 'main' } },
      ],
    }),
    'plugins/rel/.claude-plugin/plugin.json': pluginJson('rel'),
  });
});
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
const direct = (extra = {}) => ({ kind: 'plugin', agents: ['claude'], source: { github: 'acme/plugins', path: 'plugins/hi', sha: sha.plugins }, ...extra });
const viaMarketplace = (plugin, s = sha.mkt) => ({ kind: 'plugin', agents: ['claude'], source: { marketplace: 'acme/mkt', plugin, sha: s } });
const hook = (extra = {}) => ({ kind: 'hook', agents: ['claude'], event: 'SessionStart', matcher: 'startup', source: { github: 'acme/plugins', path: 'hooks/fmt.sh', sha: sha.plugins }, ...extra });

function render(...extensions) {
  const d = join(root, `run${n++}`);
  mkdirSync(d);
  const outDir = join(d, 'out');
  try {
    const res = renderBuildExtensions({
      input: { agents: ['claude', 'codex'], extensions },
      inputLabel: 'layer.json',
      kitsEtcDir: KITS_ETC,
      outDir,
      gitBase,
    });
    const merged = mergeLayers([{ label: 'layer.json', manifest: { extensions } }]);
    return { ok: true, res, egress: merged.egress, outDir };
  } catch (err) {
    if (err instanceof ManifestError) return { ok: false, err: err.message, outDir };
    throw err;
  }
}
const json = (f) => JSON.parse(readFileSync(f, 'utf8'));

test('managed-settings.json keeps the policy and gains a sha-pinned directory marketplace, enabled plugins and manifest hooks', () => {
  const r = render(direct(), hook());
  assert.equal(r.ok, true, r.err);
  const s = json(join(r.outDir, 'etc/claude-code/managed-settings.json'));
  const buildMkt = join(r.outDir, 'opt/dev-setup/marketplaces/build');
  assert.equal(s.allowManagedHooksOnly, true);
  assert.equal(s.disableSkillShellExecution, true);
  assert.equal(s.disableSideloadFlags, true);
  assert.equal(s.disableCommandPluginSources, true);
  assert.deepEqual(s.strictKnownMarketplaces, [{ source: 'directory', path: '/opt/dev-setup/marketplaces/build' }]);
  assert.deepEqual(s.extraKnownMarketplaces, { 'dev-setup-build': { source: { source: 'directory', path: '/opt/dev-setup/marketplaces/build' } } });
  assert.deepEqual(s.enabledPlugins, { 'hi@dev-setup-build': true });
  const command = s.hooks.SessionStart[0].hooks[0].command;
  assert.equal(s.hooks.SessionStart[0].matcher, 'startup');
  assert.match(command, /^\/opt\/dev-setup\/hooks\/build\/\d+-fmt\.sh$/);
  const buildHook = join(r.outDir, 'opt/dev-setup/hooks/build', command.split('/').pop());
  assert.equal(readFileSync(buildHook, 'utf8'), '#!/bin/sh\ntrue\n');
  assert.ok(statSync(buildHook).mode & 0o100, 'hook script is executable');
  assert.deepEqual(json(join(buildMkt, '.claude-plugin/marketplace.json')).plugins, [{ name: 'hi', source: './plugins/hi' }]);
  assert.ok(existsSync(join(buildMkt, 'plugins/hi/skills/hi/SKILL.md')));
  assert.equal(json(join(buildMkt, 'pins.json')).hi.sha, sha.plugins);
});

test('a skill, plugin or hook entry carries its own egress, and mergeLayers collects every entry egress', () => {
  const skill = { kind: 'skill', agents: ['claude'], source: { github: 'acme/plugins', path: 'plugins/hi/skills/hi', sha: sha.plugins }, egress: ['skill.example.com'] };
  const r = render(skill, direct({ egress: ['plugin.example.com'] }), hook({ egress: ['hook.example.com', 'skill.example.com'] }));
  assert.equal(r.ok, true, r.err);
  assert.deepEqual(r.egress, ['skill.example.com', 'plugin.example.com', 'hook.example.com']);
  assert.match(render(direct({ egress: ['https://x.example.com'] })).err, /egress\/0 must match pattern/);
});

test('rendering with no plugins still names an (empty) marketplace in the strict list', () => {
  const r = render();
  assert.equal(r.ok, true, r.err);
  const s = json(join(r.outDir, 'etc/claude-code/managed-settings.json'));
  assert.equal(s.strictKnownMarketplaces.length, 1);
  assert.equal(s.enabledPlugins, undefined);
  assert.deepEqual(json(join(r.outDir, 'opt/dev-setup/marketplaces/build/.claude-plugin/marketplace.json')).plugins, []);
});

test('a marketplace-referenced plugin is re-pinned: relative sources by the marketplace SHA, external ones by their own SHA', () => {
  const r = render(viaMarketplace('rel'), viaMarketplace('ext'));
  assert.equal(r.ok, true, r.err);
  const pins = json(join(r.outDir, 'opt/dev-setup/marketplaces/build/pins.json'));
  assert.equal(pins.rel.sha, sha.mkt);
  assert.equal(pins.ext.sha, sha.plugins);
  assert.ok(existsSync(join(r.outDir, 'opt/dev-setup/marketplaces/build/plugins/rel/.claude-plugin/plugin.json')));
});

test('a marketplace-referenced plugin whose external source lacks a SHA is rejected, naming the entry', () => {
  const r = render(viaMarketplace('floating'));
  assert.equal(r.ok, false);
  assert.match(r.err, /extensions\[0\] \(plugin "acme\/mkt:floating"\).*lacks a full 40-character commit SHA/);
  assert.equal(existsSync(join(r.outDir, 'etc/claude-code/managed-settings.json')), false);
});

test('plugin and hook problems name the entry: unknown plugin, bad path, floating hook ref, Codex plugin', () => {
  assert.match(render(viaMarketplace('nope')).err, /has no plugin "nope"/);
  assert.match(render(direct({ source: { github: 'acme/plugins', path: 'plugins/none', sha: sha.plugins } })).err, /does not exist at the pinned commit/);
  assert.match(render(hook({ source: { github: 'acme/plugins', path: 'hooks', sha: sha.plugins } })).err, /must be a file/);
  assert.match(render(hook({ source: { github: 'acme/plugins', path: 'hooks/fmt.sh', sha: 'main' } })).err, /not a full 40-character commit SHA/);
  assert.match(render(direct({ agents: ['codex'] })).err, /extensions\[0\] \(plugin .*kind "plugin" is not supported for codex/);
  assert.match(render(hook({ agents: ['codex'] })).err, /kind "hook" is not supported for codex/);
});
