// dev-container skill helper: integration tests through its CLI, in temp dirs
// with a temp HOME. No network, no Docker (the container path is covered by
// tests/dev-container-skill.test.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addCloudflareMcpFixture, makePinnedKitsDir } from '../../../../tests/kit-fixtures.mjs';
import { fakeInfisicalRig } from '../../../../tests/provider-fixtures.mjs';
import { useFakeNpx } from '../../../../tests/fake-npx.mjs';

const fakeNpx = useFakeNpx();
after(() => fakeNpx.remove());

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILL = dirname(SCRIPTS);
const REPO = dirname(dirname(SKILL));
const HELPER = join(SCRIPTS, 'dev-container.mjs');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@${DIGEST}`;
const BUILDER_IMAGE = `ghcr.io/valerid/dev-setup/addon-builder@${DIGEST}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@${DIGEST}`;
const ASSEMBLE_IMGS = ['--egress-proxy-image', PROXY_IMAGE, '--addon-builder-image', BUILDER_IMAGE];
const root = mkdtempSync(join(tmpdir(), 'dc-helper-test-'));
const home = join(root, 'home');
const pinnedKits = addCloudflareMcpFixture(makePinnedKitsDir(REPO));

before(() => mkdirSync(home));
after(() => {
  rmSync(pinnedKits, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** Run the helper (optionally through another path) with the temp HOME. */
function h(args, { via = HELPER, env = {} } = {}) {
  const r = spawnSync('node', [via, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', DEV_SETUP_KITS_DIR: pinnedKits, DEV_SETUP_ADDONS_GITHUB_PAT: '', ...env },
  });
  let doc;
  try {
    doc = JSON.parse(r.stdout);
  } catch {
    doc = undefined;
  }
  return { code: r.status, doc, out: r.stdout, err: r.stderr };
}

let n = 0;
function dir(files = {}) {
  const d = join(root, `p${n++}`);
  mkdirSync(d);
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(d, f)), { recursive: true });
    writeFileSync(join(d, f), text);
  }
  return d;
}

const snapshot = (d) => readdirSync(d, { recursive: true }).sort();

test('variants proposes node for a folder with package.json', () => {
  const r = h(['toolchains', '--dir', dir({ 'package.json': '{}' })]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.doc.proposal, 'node');
  assert.equal(r.doc.ambiguous, false);
  assert.deepEqual(r.doc.matches, [{ name: 'node', signals: ['package.json'] }]);
  assert.ok(r.doc.toolchains.find((v) => v.name === 'node').description);
});

test('variants reports ambiguous for an empty folder', () => {
  const r = h(['toolchains', '--dir', dir()]);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.doc.proposal, null);
  assert.equal(r.doc.ambiguous, true);
});

test('resolve-target: URL goes under the projects root, new names too, local folders stay put', () => {
  const projects = join(root, 'projects');
  const url = h(['resolve-target', 'https://github.com/acme/web-app.git', '--projects-root', projects]);
  assert.equal(url.doc.kind, 'url');
  assert.equal(url.doc.path, join(projects, 'web-app'));
  assert.equal(url.doc.exists, false);

  const scp = h(['resolve-target', 'git@github.com:acme/api.git']);
  assert.equal(scp.doc.path, join(process.cwd(), 'api'), 'default projects root falls back to cwd');

  const fresh = h(['resolve-target', 'brand-new', '--projects-root', projects]);
  assert.equal(fresh.doc.kind, 'new');
  assert.equal(fresh.doc.path, join(projects, 'brand-new'));

  const local = dir({ '.git/HEAD': '', 'package-lock.json': '{}', 'docs/agents/x.md': '' });
  const l = h(['resolve-target', local]);
  assert.equal(l.doc.kind, 'local');
  assert.equal(l.doc.path, local);
  assert.equal(l.doc.isGitRepo, true);
  assert.equal(l.doc.hasDocsAgents, true);
  assert.deepEqual(l.doc.lockfiles, ['package-lock.json']);

  assert.equal(h(['resolve-target', 'not/a/real/folder']).code, 2);
  assert.equal(h(['resolve-target', 'https://github.com/acme/web-app/tree/main']).code, 2, 'a page URL is not a clone URL');
});

test('assemble writes a .devcontainer that validate accepts', () => {
  const p = dir({ 'package.json': '{}' });
  const r = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--pat-env-var', 'MY_PAT', '--github-repo', 'acme/web']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.doc.files.sort(), [
    '.devcontainer/Dockerfile',
    '.devcontainer/addons.json',
    '.devcontainer/addons.lock.json',
    '.devcontainer/addons.resolved.json',
    '.devcontainer/devcontainer.json',
    '.devcontainer/docker-compose.yml',
    '.devcontainer/egress-proxy.json',
  ]);
  const compose = readFileSync(join(p, '.devcontainer/docker-compose.yml'), 'utf8');
  assert.match(compose, /\$\{MY_PAT:-\}/);
  const mf = JSON.parse(readFileSync(join(p, '.devcontainer/addons.json'), 'utf8'));
  assert.deepEqual(mf.addons, []);
  assert.match(mf.$schema, /addons\.schema\.json$/);

  const v = h(['validate', p]);
  assert.equal(v.code, 0, v.out);
  assert.deepEqual(v.doc.problems, []);
  assert.equal(v.doc.image, IMAGE);
  assert.equal(v.doc.toolchain, 'node', 'the Toolchain is read from the image repository');
});

test('assemble DIR regenerates from the manifest and lockfile, reading the origin without ever running git', () => {
  const p = dir({ 'package.json': '{}', '.git/config': '[remote "origin"]\n\turl = git@github.com:acme/web.git\n' });
  const bin = dir({ git: '#!/bin/sh\ntouch "$0.ran"\n' });
  chmodSync(join(bin, 'git'), 0o755);
  const env = { PATH: `${bin}:${process.env.PATH}` };
  const first = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS], { env });
  assert.equal(first.code, 0, first.out);
  const read = () => snapshot(join(p, '.devcontainer')).map((f) => [f, readFileSync(join(p, '.devcontainer', f), 'utf8')]);
  const before = read();
  const again = h(['assemble', p], { env });
  assert.equal(again.code, 0, again.out);
  assert.equal(again.doc.githubRepo, 'acme/web');
  assert.deepEqual(read(), before);
  assert.ok(!existsSync(join(bin, 'git.ran')), 'git was never run');
  assert.equal(h(['validate', p]).code, 0);
});

test('assemble refuses a tag-only image, unknown options and unknown toolchain, writing nothing', () => {
  const p = dir();
  assert.equal(h(['assemble', 'node', p, '--image', 'ghcr.io/valerid/dev-setup/node:latest', ...ASSEMBLE_IMGS]).code, 1);
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, '--nope']).code, 2);
  assert.equal(h(['assemble', 'bogus', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 2);
  assert.deepEqual(snapshot(p), []);
});

test('assemble --replace swaps an existing .devcontainer/ and lists what it removed', () => {
  const p = dir({
    'package.json': '{}',
    '.devcontainer/devcontainer.json': '{ "image": "mcr.microsoft.com/devcontainers/javascript-node" }',
    '.devcontainer/Dockerfile': 'FROM node:24\n',
    '.devcontainer/scripts/setup.sh': 'echo hi\n',
  });
  // A failing assemble (unknown option) keeps the old dev container.
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, '--nope', '--replace']).code, 2);
  assert.ok(existsSync(join(p, '.devcontainer/Dockerfile')));

  const r = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--replace']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.doc.replaced.sort(), ['.devcontainer/Dockerfile', '.devcontainer/devcontainer.json', '.devcontainer/scripts/setup.sh']);
  assert.deepEqual(snapshot(join(p, '.devcontainer')), [
    'Dockerfile',
    'addons.json',
    'addons.lock.json',
    'addons.resolved.json',
    'devcontainer.json',
    'docker-compose.yml',
    'egress-proxy.json',
  ]);
  assert.equal(h(['validate', p]).code, 0);
});

test('a foreign dev container: Presets are chosen first, and assemble --replace keeps them', () => {
  const p = dir({ 'package.json': '{}', '.devcontainer/devcontainer.json': '{ "image": "x" }', '.devcontainer/features/own/install.sh': 'echo hi\n' });
  const a = h(['adopt-presets', p, 'frontend-development']);
  assert.equal(a.code, 0, a.out);
  assert.equal(readFileSync(join(p, '.devcontainer/devcontainer.json'), 'utf8'), '{ "image": "x" }');
  const chosen = readFileSync(join(p, '.devcontainer/addons.json'), 'utf8');

  const refused = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]);
  assert.equal(refused.code, 1);
  assert.match(refused.doc.problems.join(), /--replace/);
  assert.ok(existsSync(join(p, '.devcontainer/features/own/install.sh')));

  const r = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--replace']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.replaced.sort(), ['.devcontainer/devcontainer.json', '.devcontainer/features/own/install.sh']);
  assert.ok(r.doc.kits.includes('playwright'));
  assert.equal(readFileSync(join(p, '.devcontainer/addons.json'), 'utf8'), chosen);
  assert.equal(h(['validate', p]).code, 0);
});

test('import-lockfile and frozen-install refuse projects they cannot act on, writing nothing', () => {
  const none = dir({ 'package.json': '{}' });
  assert.match(h(['import-lockfile', none]).doc.error, /no package-lock.json/);
  assert.match(h(['frozen-install', none]).doc.error, /no pnpm-lock.yaml/);
  const pnpm = dir({ 'package.json': '{}', 'pnpm-lock.yaml': '' });
  const r = h(['import-lockfile', pnpm]);
  assert.equal(r.code, 1);
  assert.match(r.doc.error, /already has pnpm-lock.yaml/);
  assert.deepEqual(snapshot(none), ['package.json']);
  assert.deepEqual(snapshot(pnpm), ['package.json', 'pnpm-lock.yaml']);
});

test('validate reports broken JSONC, unpinned images, placeholders and invalid manifests', () => {
  const good = JSON.stringify({ addons: [] });
  const cases = [
    [{ '.devcontainer/devcontainer.json': '{ "image": "x@' + DIGEST + '" // ok\n', '.devcontainer/addons.json': good }, /CloseBraceExpected|EndOfFileExpected/],
    [{ '.devcontainer/devcontainer.json': '{ "image": "node:24" }', '.devcontainer/addons.json': good }, /digest-pinned/],
    [{ '.devcontainer/devcontainer.json': `{ "image": "${IMAGE}", "x": "\${templateOption:patEnvVar}" }`, '.devcontainer/addons.json': good }, /unrendered placeholder/],
    [{ '.devcontainer/devcontainer.json': `{ "image": "${IMAGE}" }` }, /Add-on Manifest\) is missing/],
    [{ '.devcontainer/devcontainer.json': `{ "image": "${IMAGE}" }`, '.devcontainer/addons.json': '{"addons":[{"kind":"skill","agents":["claude"],"source":{"github":"a/b","path":"s","sha":"main"}}]}' }, /not a full 40-character commit SHA/],
  ];
  for (const [files, re] of cases) {
    const r = h(['validate', dir(files)]);
    assert.equal(r.code, 1, JSON.stringify(files));
    assert.match(r.doc.problems.join('\n'), re);
  }
  // Comments and trailing commas are fine in devcontainer.json.
  const ok = h(['validate', dir({ '.devcontainer/devcontainer.json': `// c\n{ "image": "${IMAGE}", }`, '.devcontainer/addons.json': good })]);
  assert.equal(ok.code, 0, ok.out);
});

test('vscode-settings reports missing keys in a JSONC settings file and satisfied once set', () => {
  const s = join(dir(), 'settings.json');
  const missing = h(['vscode-settings', '--settings', s]);
  assert.equal(missing.doc.exists, false);
  assert.equal(missing.doc.satisfied, false);
  assert.equal(missing.doc.missing.length, 2);

  writeFileSync(s, '{\n  // mine\n  "editor.tabSize": 2,\n  "dev.containers.copyGitConfig": true,\n}\n');
  const partial = h(['vscode-settings', '--settings', s]);
  assert.deepEqual(partial.doc.missing.map((m) => [m.key, m.have]), [['dev.containers.copyGitConfig', true], ['dev.containers.dockerCredentialHelper', null]]);

  writeFileSync(s, '{ "dev.containers.copyGitConfig": false, "dev.containers.dockerCredentialHelper": false }');
  assert.equal(h(['vscode-settings', '--settings', s]).doc.satisfied, true);

  // The default path is under HOME, never the real user's settings in tests.
  assert.equal(h(['vscode-settings']).doc.path.startsWith(home), true);
});

test('first-lockfile refuses a project that already has a lockfile', () => {
  const p = dir({ 'package-lock.json': '{}' });
  const r = h(['first-lockfile', p]);
  assert.equal(r.code, 1);
  assert.match(r.doc.error, /already has package-lock.json/);
  assert.deepEqual(snapshot(p), ['package-lock.json']);
});

// ---------- Presets ----------

/** A dev-setups checkout whose catalog/presets/ the test controls; everything else links to this one. */
function checkout(presetFiles) {
  const c = join(root, `checkout${n++}`);
  mkdirSync(join(c, 'catalog'), { recursive: true });
  for (const d of ['catalog/toolchains', 'catalog/kits', 'core']) {
    symlinkSync(join(REPO, d), join(c, d));
  }
  cpSync(SKILL, join(c, 'skills/dev-container'), { recursive: true });
  mkdirSync(join(c, 'catalog/presets'), { recursive: true });
  for (const [f, v] of Object.entries(presetFiles)) writeFileSync(join(c, 'catalog/presets', f), typeof v === 'string' ? v : JSON.stringify(v));
  return { dir: c, h: (args) => h(args, { via: join(c, 'skills/dev-container/scripts/dev-container.mjs') }) };
}

const sha = (c) => c.repeat(40);
const skillEntry = (path, s = sha('a')) => ({ kind: 'skill', agents: ['claude'], source: { github: 'acme/skills', path, sha: s } });
const remoteMcp = (name, domain) => ({ kind: 'mcp-remote', agents: ['claude'], name, url: `https://${domain}/mcp`, egress: [domain] });
const withEgress = (e, egress) => ({ ...e, egress });
const WEB = { description: 'Web app work.', addons: [withEgress(skillEntry('skills/lint'), ['cdn.example.com', 'shared.example.com']), skillEntry('skills/fmt'), remoteMcp('docs', 'docs.example.com')] };
const API = { description: 'API work.', addons: [withEgress(skillEntry('skills/fmt'), ['shared.example.com'])] };

test('presets lists every Preset with its description and reports invalid Preset files', () => {
  const c = checkout({
    'web-app.json': WEB,
    'api.json': API,
    'README.md': 'not a Preset',
    'no-description.json': { addons: [] },
    'tagged.json': { description: 'x', addons: [{ ...skillEntry('s'), preset: 'web-app' }] },
    'floating.json': { description: 'x', addons: [skillEntry('s', 'main')] },
    'broken.json': '{',
    'top-egress.json': { description: 'x', addons: [], egress: ['cdn.example.com'] },
    'top-secrets.json': { description: 'x', addons: [], secrets: ['WIDE_TOKEN'] },
    'Bad Name.json': { description: 'x', addons: [] },
  });
  const r = c.h(['presets']);
  assert.equal(r.code, 0, r.err);
  const by = Object.fromEntries(r.doc.presets.map((p) => [p.name, p]));
  assert.deepEqual(Object.keys(by).sort(), ['Bad Name', 'api', 'broken', 'floating', 'no-description', 'tagged', 'top-egress', 'top-secrets', 'web-app']);
  assert.deepEqual(by['web-app'].problems, []);
  assert.equal(by['web-app'].description, 'Web app work.');
  assert.deepEqual(by['web-app'].addons, WEB.addons);
  assert.equal(by['web-app'].egress, undefined, 'a Preset\'s egress is on its entries');
  assert.deepEqual(by['top-egress'].problems, ['a Preset has no top-level "egress": put each domain on the entry that needs it (its own "egress")']);
  assert.deepEqual(by['top-secrets'].problems, ['a Preset has no top-level "secrets": a secret an MCP server needs goes on that entry ("env" or "bearerTokenEnv"); a container-wide one is the project\'s own']);
  assert.equal(by['top-secrets'].addons, undefined, 'a refused Preset offers nothing to copy');
  assert.match(by['no-description'].problems.join(), /"description" is required/);
  assert.match(by.tagged.problems.join(), /carry no "preset" tag/);
  assert.match(by.floating.problems.join(), /not a full 40-character commit SHA/);
  assert.match(by.broken.problems.join(), /not valid JSON/);
  assert.match(by['Bad Name'].problems.join(), /not a Preset name/);
  assert.equal(by.floating.addons, undefined, 'an invalid Preset offers nothing to copy');

  assert.equal(c.h(['presets', '--name', 'web-app']).code, 0);
  assert.equal(c.h(['presets', '--name', 'floating']).code, 1);
  assert.match(c.h(['presets', '--name', 'nope']).doc.error, /no Preset "nope"/);
});

test('this checkout has a catalog/presets/ directory whose Presets are all valid', () => {
  const r = h(['presets']);
  assert.equal(r.code, 0, r.err);
  for (const p of r.doc.presets) assert.deepEqual(p.problems, [], p.name);
});

/** Assemble with every image given, so nothing is resolved. */
const assembleOffline = (p, ...more) => h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--mcp-gateway-image', GATEWAY_IMAGE, ...more]);
const manifestOf = (p) => JSON.parse(readFileSync(join(p, '.devcontainer/addons.json'), 'utf8'));
const editManifest = (p, edit) => writeFileSync(join(p, '.devcontainer/addons.json'), JSON.stringify({ ...manifestOf(p), ...edit }, null, 2));

/** An assembled project whose manifest was then edited to hold the given entries and egress. */
function editedProject(addons, egress, secrets) {
  const p = dir();
  assert.equal(assembleOffline(p).code, 0);
  editManifest(p, { addons, ...(egress ? { egress } : {}), ...(secrets ? { secrets } : {}) });
  return p;
}
/** The same, assembled again after the edit (which an invalid manifest fails, leaving the edit). */
function project(...args) {
  const p = editedProject(...args);
  assembleOffline(p);
  return p;
}
/** The same without a lockfile: a project from before it, whose remoteEnv nothing generates. */
function unlockedProject(...args) {
  const p = editedProject(...args);
  rmSync(join(p, '.devcontainer/addons.lock.json'));
  return p;
}
const tag = (preset, entries) => entries.map((e) => ({ ...e, preset }));

test('validate accepts Preset-tagged entries and counts them per Preset', () => {
  const p = project([...tag('web-app', WEB.addons), skillEntry('skills/own')], ['cdn.example.com', 'shared.example.com']);
  const r = h(['validate', p]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.presets, { 'web-app': 3 });
});

test('validate rejects a skill name declared twice, e.g. by two adopted Presets', () => {
  const twice = h(['validate', project([...tag('web-app', [skillEntry('skills/fmt')]), ...tag('api', [skillEntry('skills/fmt', sha('b'))])])]);
  assert.equal(twice.code, 1);
  assert.match(twice.doc.problems.join(), /skill name "fmt" is already declared/);
});

// ---------- Egress and secrets (SC-07) ----------

/** Adds remoteEnv lines to the rendered devcontainer.json as the agent would: a text edit that keeps the comments. */
function addRemoteEnv(p, lines) {
  const file = join(p, '.devcontainer/devcontainer.json');
  const text = readFileSync(file, 'utf8');
  assert.match(text, /"remoteEnv": \{\}/, 'rendered remoteEnv is empty: git identity is in compose');
  writeFileSync(file, text.replace('"remoteEnv": {}', `"remoteEnv": {\n${lines.map((l) => `    ${l}`).join(',\n')}\n  }`));
  return readFileSync(file, 'utf8');
}
const stdioMcp = (name, env) => ({ kind: 'mcp', agents: ['claude', 'codex'], name, source: { npm: `@acme/${name}`, version: '1.2.3' }, env });

test('a domain allowed in the project manifest is reported by validate; a URL is not a domain', () => {
  const ok = h(['validate', project([], ['api.example.com'])]);
  assert.equal(ok.code, 0, ok.out);
  assert.deepEqual(ok.doc.egress, ['api.example.com']);

  const url = h(['validate', project([], ['https://api.example.com/v1'])]);
  assert.equal(url.code, 1);
  assert.match(url.doc.problems.join(), /egress\/0 must match pattern/);
});

test('without a lockfile, validate passes a named secret with a ${localEnv:} remoteEnv entry and preserves existing remoteEnv keys', () => {
  const p = unlockedProject([stdioMcp('search', ['FOO']), { ...remoteMcp('docs', 'docs.example.com'), bearerTokenEnv: 'DOCS_TOKEN' }]);
  const text = addRemoteEnv(p, ['"FOO": "${localEnv:FOO}"', '"DOCS_TOKEN": "${localEnv:MY_DOCS_TOKEN}"']);
  assert.doesNotMatch(text, /GIT_AUTHOR_NAME/, 'git identity is no longer a remoteEnv line');
  const r = h(['validate', p]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.secrets, [
    { name: 'FOO', neededBy: ['addons[0] (mcp "search")'], hostEnv: 'FOO' },
    { name: 'DOCS_TOKEN', neededBy: ['addons[1] (mcp-remote "docs")'], hostEnv: 'MY_DOCS_TOKEN' },
  ]);
});

test('without a lockfile, validate flags a named secret without a remoteEnv entry, or with a value instead of a host reference, never printing the value', () => {
  const missing = h(['validate', unlockedProject([stdioMcp('search', ['FOO'])])]);
  assert.equal(missing.code, 1);
  assert.match(missing.doc.problems.join(), /secret FOO \(named by addons\[0\] \(mcp "search"\)\) has no remoteEnv entry; expected "FOO": "\$\{localEnv:FOO\}"/);
  assert.deepEqual(missing.doc.secrets, [{ name: 'FOO', neededBy: ['addons[0] (mcp "search")'], hostEnv: null }]);

  for (const value of ['s3cr3t-value', '${localEnv:FOO:s3cr3t-value}', '${containerEnv:FOO}']) {
    const p = unlockedProject([stdioMcp('search', ['FOO'])]);
    addRemoteEnv(p, [`"FOO": ${JSON.stringify(value)}`]);
    const r = h(['validate', p]);
    assert.equal(r.code, 1, value);
    assert.match(r.doc.problems.join(), /remoteEnv FOO must be a host reference/);
    assert.doesNotMatch(r.out + r.err, /s3cr3t/, 'a value is never echoed');
  }

  // Without a remoteEnv object at all, every named secret is reported.
  const bare = dir({
    '.devcontainer/devcontainer.json': `{ "image": "${IMAGE}" }`,
    '.devcontainer/addons.json': JSON.stringify({ addons: [stdioMcp('a', ['ONE', 'TWO'])] }),
  });
  assert.equal(h(['validate', bare]).doc.problems.filter((x) => /has no remoteEnv entry/.test(x)).length, 2);
});

test('without a lockfile, validate requires a remoteEnv host reference for a container-wide secret too, never printing the value', () => {
  const missing = h(['validate', unlockedProject([], undefined, ['WIDE_TOKEN'])]);
  assert.equal(missing.code, 1);
  assert.match(missing.doc.problems.join(), /secret WIDE_TOKEN \(named by the top-level "secrets" \(container-wide\)\) has no remoteEnv entry; expected "WIDE_TOKEN": "\$\{localEnv:WIDE_TOKEN\}"/);
  assert.deepEqual(missing.doc.secrets, [{ name: 'WIDE_TOKEN', neededBy: ['container-wide'], hostEnv: null }]);

  for (const value of ['s3cr3t-value', '${localEnv:WIDE_TOKEN:s3cr3t-value}']) {
    const p = unlockedProject([], undefined, ['WIDE_TOKEN']);
    addRemoteEnv(p, [`"WIDE_TOKEN": ${JSON.stringify(value)}`]);
    const r = h(['validate', p]);
    assert.equal(r.code, 1, value);
    assert.match(r.doc.problems.join(), /remoteEnv WIDE_TOKEN must be a host reference/);
    assert.doesNotMatch(r.out + r.err, /s3cr3t/, 'a value is never echoed');
  }

  const ok = unlockedProject([], undefined, ['WIDE_TOKEN']);
  addRemoteEnv(ok, ['"WIDE_TOKEN": "${localEnv:WIDE_TOKEN}"']);
  const r = h(['validate', ok]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.secrets, [{ name: 'WIDE_TOKEN', neededBy: ['container-wide'], hostEnv: 'WIDE_TOKEN' }]);

  assert.match(h(['validate', unlockedProject([], undefined, ['lower'])]).doc.problems.join(), /secrets\/0 must match pattern/);
});

test('without a lockfile, a name both an MCP entry and the top level declare validates and is listed once with both declarers', () => {
  const p = unlockedProject([{ ...remoteMcp('docs', 'docs.example.com'), bearerTokenEnv: 'DOCS_TOKEN' }], undefined, ['DOCS_TOKEN']);
  addRemoteEnv(p, ['"DOCS_TOKEN": "${localEnv:DOCS_TOKEN}"']);
  const r = h(['validate', p]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.secrets, [{ name: 'DOCS_TOKEN', neededBy: ['addons[0] (mcp-remote "docs")', 'container-wide'], hostEnv: 'DOCS_TOKEN' }]);
});

test('plan-remove-preset drops exactly the tagged entries and says which of their domains stay allowed, and writes nothing', () => {
  const c = checkout({ 'web-app.json': WEB, 'api.json': API });
  const own = remoteMcp('cdn-tools', 'cdn.example.com');
  // web-app and api adopted (copied by different paths: fmt only once), plus the project's own entry and domain.
  const p = project([...tag('web-app', WEB.addons), ...tag('api', [remoteMcp('api-docs', 'api.example.com')]), own], ['docs.example.com']);
  const file = join(p, '.devcontainer/addons.json');
  const before = readFileSync(file, 'utf8');

  const r = c.h(['plan-remove-preset', p, 'web-app']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.remove.map((x) => x.index), [0, 1, 2], 'every web-app entry, nothing else');
  assert.deepEqual(r.doc.dropsWithEntries, [
    { domain: 'cdn.example.com', stillAllowedBy: ['addons[4] (mcp-remote "cdn-tools")'] },
    { domain: 'shared.example.com', stillAllowedBy: [] },
    { domain: 'docs.example.com', stillAllowedBy: ['top-level egress'] },
  ]);
  assert.equal(readFileSync(file, 'utf8'), before, 'the plan writes nothing');

  // Applying the plan as the agent would (delete the entries; their egress goes with them) leaves a valid manifest.
  const mf = JSON.parse(before);
  mf.addons = mf.addons.filter((_, i) => !r.doc.remove.some((x) => x.index === i));
  writeFileSync(file, JSON.stringify(mf));
  assert.equal(h(['assemble', p]).code, 0);
  const after = h(['validate', p]);
  assert.equal(after.code, 0, after.out);
  assert.deepEqual(after.doc.presets, { api: 1 });
  assert.deepEqual(after.doc.egress, ['docs.example.com'], 'the top-level egress is the project\'s own and stays');
  assert.match(c.h(['plan-remove-preset', p, 'web-app']).doc.error, /no entry .* is tagged/);
});

// ---------- Presets bring Kits (one-command-setup 04) ----------

const EXTRA = { description: 'Extra.', kits: ['cloudflare', 'playwright'], addons: [remoteMcp('extra', 'extra.example.com')] };
const kitNamed = (name, preset, params) => ({ name, ...(preset ? { preset } : {}), ...(params ? { params } : {}) });

/** A checkout with a second Toolchain, so that two can disagree. */
function checkoutWithPython(presetFiles) {
  const c = checkout(presetFiles);
  rmSync(join(c.dir, 'catalog/toolchains'));
  cpSync(join(REPO, 'catalog/toolchains'), join(c.dir, 'catalog/toolchains'), { recursive: true });
  cpSync(join(REPO, 'catalog/toolchains/node'), join(c.dir, 'catalog/toolchains/python'), { recursive: true });
  return c;
}

test('adopting frontend-development in an empty folder, then assembling without --kits, gives the playwright stack and both default Agents', () => {
  const p = dir();
  const a = h(['adopt-presets', p, 'frontend-development']);
  assert.equal(a.code, 0, a.out);
  assert.equal(a.doc.toolchain, 'node', 'the Preset names it');
  assert.equal(a.doc.addonsPatEnvVar, null);
  assert.deepEqual(snapshot(join(p, '.devcontainer')), ['addons.json']);
  assert.deepEqual(Object.keys(manifestOf(p)), ['$schema', 'toolchain', 'kits', 'addons']);
  assert.deepEqual(manifestOf(p).kits, [kitNamed('playwright', 'frontend-development')]);
  assert.ok(manifestOf(p).addons.length > 0 && manifestOf(p).addons.every((e) => e.preset === 'frontend-development'));

  const r = assembleOffline(p);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.kits, ['claude', 'codex', 'playwright']);
  assert.deepEqual(r.doc.sidecars, ['playwright']);
  assert.match(readDc(p, 'docker-compose.yml'), /^ {2}playwright:$/m);
  assert.doesNotMatch(readDc(p, 'addons.resolved.json'), /requiresKit/, 'the pinned addon-builder does not know the field');
  const v = h(['validate', p]);
  assert.equal(v.code, 0, v.out);
  assert.deepEqual(Object.keys(v.doc.presets), ['frontend-development']);
});

test('adopt-presets works on a locked project, refuses to adopt twice, and names the add-ons token', () => {
  const p = project([skillEntry('skills/own')], ['mine.example.com']);
  const a = h(['adopt-presets', p, 'engineering-workflow,frontend-development']);
  assert.equal(a.code, 0, a.out);
  assert.equal(a.doc.addonsPatEnvVar, 'DEV_SETUP_ADDONS_GITHUB_PAT');
  assert.match(a.doc.warnings.join(), /DEV_SETUP_ADDONS_GITHUB_PAT before the first "up"/);
  const mf = manifestOf(p);
  assert.deepEqual(mf.addons[0], skillEntry('skills/own'));
  assert.deepEqual(mf.egress, ['mine.example.com']);
  const before = readDc(p, 'addons.json');
  const twice = h(['adopt-presets', p, 'frontend-development']);
  assert.equal(twice.code, 1);
  assert.match(twice.doc.problems.join(), /already adopted/);
  assert.equal(readDc(p, 'addons.json'), before);
  const again = h(['assemble', p]);
  assert.equal(again.code, 0, again.out);
  assert.ok(again.doc.kits.includes('playwright'));
});

test('adopt-presets writes nothing when Toolchains disagree or the result could not be assembled', () => {
  const c = checkoutWithPython({
    'py.json': { description: 'x', toolchain: 'python', addons: [] },
    'js.json': { description: 'x', toolchain: 'node', addons: [] },
    'browser.json': { description: 'x', kits: ['playwright'], addons: [] },
    'any.json': { description: 'x', addons: [skillEntry('skills/lint')] },
    'same-skill.json': { description: 'x', addons: [skillEntry('other/lint')] },
    'v1.json': { description: 'x', kits: [kitNamed('playwright', null, { version: '1.55.1' })], addons: [] },
    'v2.json': { description: 'x', kits: [kitNamed('playwright', null, { version: '1.56.0' })], addons: [] },
    'param.json': { description: 'x', kits: [kitNamed('playwright', null, { nope: '1' })], addons: [] },
    'mcp-clash.json': { description: 'x', kits: ['cloudflare'], addons: [remoteMcp('cloudflare', 'cf.example.com')] },
    'broken.json': '{',
  });
  const p = dir();
  for (const [why, args] of [
    [/one Toolchain.*"py" needs "python".*"js" needs "node"/, ['py,js']],
    [/--toolchain is "python".*"js" needs "node"/, ['js', '--toolchain', 'python']],
    [/requires toolchain node, got "python"/, ['browser', '--toolchain', 'python']],
    [/pass --toolchain/, ['any']],
    [/unknown Toolchain "ruby"/, ['any', '--toolchain', 'ruby']],
    [/skill name "lint" is already declared/, ['any,same-skill', '--toolchain', 'node']],
    [/conflicting params "version"/, ['v1,v2', '--toolchain', 'node']],
    [/no parameter "nope"/, ['param', '--toolchain', 'node']],
    [/MCP server name "cloudflare" is already declared/, ['mcp-clash', '--toolchain', 'node']],
    [/no Preset "gone"/, ['any,gone', '--toolchain', 'node']],
    [/Preset "broken": not valid JSON/, ['broken', '--toolchain', 'node']],
  ]) {
    const r = c.h(['adopt-presets', p, ...args]);
    assert.equal(r.code, 1, r.out);
    assert.match(r.doc.problems.join('\n'), why);
    assert.deepEqual(snapshot(p), [], `nothing written: ${args}`);
  }

  // The project's own Toolchain counts too, and a project from before lockfiles is not touched.
  const node = project([]);
  const before = readDc(node, 'addons.json');
  assert.match(c.h(['adopt-presets', node, 'py']).doc.problems.join(), /the project uses "node", Preset "py" needs "python"/);
  assert.equal(readDc(node, 'addons.json'), before);
  assert.match(c.h(['adopt-presets', unlockedProject([]), 'js']).doc.problems.join(), /run "migrate \/.*writes nothing/);
});

test('a Preset that names one Agent Kit says which default Agent goes', () => {
  const c = checkout({ 'solo.json': { description: 'x', toolchain: 'node', kits: ['claude'], addons: [] } });
  const p = dir();
  const r = c.h(['adopt-presets', p, 'solo']);
  assert.deepEqual(r.doc.kits, ['claude']);
  assert.match(r.doc.warnings.join(), /default Agent Kit codex goes/);
  assert.equal(assembleOffline(p).code, 0);
  const plan = c.h(['plan-remove-preset', p, 'solo']).doc;
  assert.deepEqual(plan.kits, [{ name: 'claude', goes: false, keptBy: ['it is a default Agent Kit'] }]);
  assert.match(plan.kitsNote, /codex comes in/);
});

test('two Presets with the same Kit give one Kit; plan-remove-preset says which Kits go, which stay and why', () => {
  const c = checkout({
    'web.json': { description: 'x', toolchain: 'node', kits: [kitNamed('playwright', null, { version: '1.55.1' }), 'cloudflare'], addons: [{ ...skillEntry('skills/pw'), requiresKit: 'playwright' }] },
    'extra.json': EXTRA,
  });
  const p = dir();
  assert.equal(c.h(['adopt-presets', p, 'web,extra']).code, 0);
  const r = assembleOffline(p);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.kits, ['claude', 'codex', 'playwright', 'cloudflare']);

  const web = c.h(['plan-remove-preset', p, 'web']);
  assert.equal(web.code, 0, web.out);
  assert.deepEqual(web.doc.kits, [
    { name: 'playwright', goes: false, keptBy: ['Preset "extra"'] },
    { name: 'cloudflare', goes: false, keptBy: ['Preset "extra"'] },
  ]);
  assert.deepEqual(web.doc.kitsAfter, [kitNamed('cloudflare', 'extra'), kitNamed('playwright', 'extra', { version: '1.55.1' })], 'the version in use stays');
  assert.deepEqual(web.doc.secretsWithEntries, [], 'cloudflare stays, so its Secret does');

  /** Applies the plan as references/presets.md says. */
  const apply = (plan) => editManifest(p, { addons: manifestOf(p).addons.filter((_, i) => !plan.remove.some((x) => x.index === i)), kits: plan.kitsAfter });
  apply(web.doc);
  const left = h(['assemble', p]);
  assert.equal(left.code, 0, left.out);
  assert.deepEqual([...left.doc.kits].sort(), ['claude', 'cloudflare', 'codex', 'playwright']);

  // The user adds playwright directly: removing the last Preset now drops cloudflare only.
  editManifest(p, { kits: [...manifestOf(p).kits, kitNamed('playwright')] });
  assert.equal(h(['assemble', p]).code, 0);
  const extra = c.h(['plan-remove-preset', p, 'extra']).doc;
  assert.deepEqual(extra.kits, [
    { name: 'cloudflare', goes: true, sidecars: [], addons: ['addons[0] (mcp "cloudflare")'] },
    { name: 'playwright', goes: false, keptBy: ['the project\'s own "kits" entry'] },
  ]);
  assert.deepEqual(extra.secretsWithEntries, [{ name: 'CLOUDFLARE_API_TOKEN', stillDeclaredBy: [], unsetOnHost: 'CLOUDFLARE_API_TOKEN' }]);
  apply(extra);
  const last = h(['assemble', p]);
  assert.deepEqual(last.doc.kits, ['claude', 'codex', 'playwright']);
  assert.equal(h(['validate', p]).code, 0);
});

test('a Kit that a staying add-on requires is kept without its Preset tag', () => {
  const c = checkout({ 'extra.json': { ...EXTRA, toolchain: 'node', kits: ['playwright'] } });
  const p = dir();
  assert.equal(c.h(['adopt-presets', p, 'extra']).code, 0);
  editManifest(p, { addons: [...manifestOf(p).addons, { ...skillEntry('skills/own'), requiresKit: 'playwright' }] });
  assert.equal(assembleOffline(p).code, 0);
  const plan = c.h(['plan-remove-preset', p, 'extra']).doc;
  assert.deepEqual(plan.kits, [{ name: 'playwright', goes: false, keptBy: ['addons[1] (skill "acme/skills/skills/own")'] }]);
  assert.deepEqual(plan.kitsAfter, [kitNamed('playwright')]);
});

test('kits lists every Kit with its type, description and required params', () => {
  const kitsDir = join(root, 'kits-with-param');
  cpSync(pinnedKits, kitsDir, { recursive: true });
  const file = join(kitsDir, 'playwright/kit.json');
  const kit = JSON.parse(readFileSync(file, 'utf8'));
  delete kit.params.version.default;
  writeFileSync(file, JSON.stringify(kit));
  writeFileSync(join(kitsDir, 'codex/kit.json'), '{');
  const r = h(['kits'], { env: { DEV_SETUP_KITS_DIR: kitsDir } });
  assert.equal(r.code, 0, r.out);
  const by = Object.fromEntries(r.doc.kits.map((k) => [k.name, k]));
  assert.deepEqual(Object.keys(by), ['claude', 'cloudflare', 'codex', 'playwright']);
  assert.deepEqual([by.claude.type, by.claude.default, by.cloudflare.type, by.playwright.type], ['agent', true, 'cli', 'service']);
  assert.equal(by.playwright.description, kit.description);
  assert.deepEqual(by.playwright.requiresToolchain, ['node']);
  assert.deepEqual(by.playwright.requiredParams.map((x) => [x.name, x.detectFrom]), [['version', 'package.json:@playwright/test']]);
  assert.deepEqual(by.cloudflare.requiredParams, []);
  assert.deepEqual(by.cloudflare.secrets, ['CLOUDFLARE_API_TOKEN']);
  assert.match(by.codex.problems.join(), /cannot parse/);
});

test('plan-remove-kit names the sidecars, egress and Secrets that go, writes nothing, and refuses a default or needed Kit', () => {
  const kitsDir = join(root, 'kits-with-egress');
  cpSync(pinnedKits, kitsDir, { recursive: true });
  const file = join(kitsDir, 'playwright/kit.json');
  const kit = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...kit, egress: ['browsers.example.com', 'api.openai.com', 'shared.example.com'] }));
  const env = { DEV_SETUP_KITS_DIR: kitsDir };
  const p = dir({ 'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.55.1' } }) });
  const first = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--mcp-gateway-image', GATEWAY_IMAGE, '--kits', 'playwright,cloudflare'], { env });
  assert.equal(first.code, 0, first.out);
  editManifest(p, { addons: [withEgress(skillEntry('skills/own'), ['shared.example.com'])], egress: ['browsers.example.com', 'mine.example.com'], hostEnv: { CLOUDFLARE_API_TOKEN: 'MY_CF' } });
  assert.equal(h(['assemble', p], { env }).code, 0);
  const before = readDc(p, 'addons.json');

  const pw = h(['plan-remove-kit', p, 'playwright']);
  assert.equal(pw.code, 0, pw.out);
  assert.deepEqual(pw.doc.sidecars, ['playwright', 'playwright-project']);
  assert.deepEqual(pw.doc.dropsWithKit, [
    { domain: 'browsers.example.com', stillAllowedBy: ['top-level egress'] },
    { domain: 'api.openai.com', stillAllowedBy: ['Kit codex: top-level egress'] },
    { domain: 'shared.example.com', stillAllowedBy: ['addons[0] (skill "acme/skills/skills/own")'] },
  ]);
  assert.deepEqual(pw.doc.secretsWithKit, []);
  assert.deepEqual(pw.doc.kitsAfter, [kitNamed('cloudflare')]);
  const cf = h(['plan-remove-kit', p, 'cloudflare']).doc;
  assert.deepEqual(cf.addons, ['addons[0] (mcp "cloudflare")']);
  assert.deepEqual(cf.secretsWithKit, [{ name: 'CLOUDFLARE_API_TOKEN', stillDeclaredBy: [], removeHostEnv: true, unsetOnHost: 'MY_CF' }]);

  assert.match(h(['plan-remove-kit', p, 'nope']).doc.error, /no Kit "nope"/);
  assert.match(h(['plan-remove-kit', p, 'codex']).doc.error, /default Agent Kit.*list the Agent Kit to keep \(claude\)/);
  // Kits count for the other plans too.
  assert.deepEqual(h(['plan-remove', p, '0']).doc.dropsWithEntry, [{ domain: 'shared.example.com', stillAllowedBy: ['Kit playwright: top-level egress'] }]);
  const { check, domains } = h(['status', p, '--skip-image-check', '--domain', 'cdn.browsers.example.com']).doc.egress;
  assert.equal(check.allowed, true, 'status counts what a Kit allows');
  assert.deepEqual(check.allowedBy.filter((a) => a.layer === 'Kit playwright').map((a) => a.domain), ['browsers.example.com']);
  assert.ok(domains.some((d) => d.domain === 'openai.com' && d.declaredBy.some((b) => b.layer === 'Kit codex')));
  const disallow = h(['plan-disallow', p, 'browsers.example.com']);
  assert.equal(disallow.code, 1);
  assert.deepEqual(disallow.doc.neededBy, [{ domain: 'browsers.example.com', layer: 'Kit playwright', neededBy: 'top-level egress' }]);
  assert.equal(readDc(p, 'addons.json'), before, 'the plans write nothing');

  editManifest(p, { kits: pw.doc.kitsAfter });
  assert.equal(h(['assemble', p], { env }).code, 0);
  assert.doesNotMatch(readDc(p, 'docker-compose.yml'), /playwright/);
  assert.equal(h(['plan-disallow', p, 'browsers.example.com']).code, 0, 'nothing else needs it now');
});

test('an add-on whose required Kit is not selected is reported by assemble, validate and up, before a container starts', () => {
  const needs = { ...skillEntry('skills/pw'), requiresKit: 'playwright' };
  const why = /addons\[0\] \(skill "acme\/skills\/skills\/pw"\) needs Kit "playwright", which is not selected/;
  const p = editedProject([needs]);
  const generated = readDc(p, 'addons.resolved.json');
  assert.match(h(['assemble', p]).doc.problems.join(), why);
  assert.match(h(['validate', p]).doc.problems.join(), why);
  const started = h(['up', p]);
  assert.equal(started.code, 1);
  assert.match(started.doc.problems.join(), why);
  assert.equal(readDc(p, 'addons.resolved.json'), generated);

  const fresh = dir({ '.devcontainer/addons.json': JSON.stringify({ addons: [needs] }) });
  assert.match(assembleOffline(fresh).doc.problems.join(), why);
  assert.deepEqual(snapshot(join(fresh, '.devcontainer')), ['addons.json']);

  // Added on its own, the Kit satisfies it, and an adopted Preset would have brought it.
  editManifest(p, { kits: [kitNamed('playwright')] });
  assert.equal(h(['assemble', p]).code, 0);
  assert.match(h(['plan-remove-kit', p, 'playwright']).doc.error, /skills\/pw"\) needs Kit "playwright"; remove that first/);
});

test('presets reports a Kit or Toolchain the catalog lacks, a tagged Kit, and a requirement its Kits do not meet', () => {
  const c = checkout({
    'ok.json': { ...EXTRA, toolchain: 'node' },
    'kit.json': { description: 'x', kits: ['claude', 'nope'], addons: [] },
    'toolchain.json': { description: 'x', toolchain: 'cobol', addons: [] },
    'tagged-kit.json': { description: 'x', kits: [kitNamed('playwright', 'web')], addons: [] },
    'unmet.json': { description: 'x', addons: [{ ...skillEntry('skills/pw'), requiresKit: 'playwright' }] },
  });
  const by = Object.fromEntries(c.h(['presets']).doc.presets.map((p) => [p.name, p]));
  assert.deepEqual([by.ok.toolchain, by.ok.kits, by.ok.problems], ['node', EXTRA.kits, []]);
  assert.match(by.kit.problems.join(), /unknown Kit "nope" \(known: claude, cloudflare, codex, playwright\)/);
  assert.match(by.toolchain.problems.join(), /unknown Toolchain "cobol"/);
  assert.match(by['tagged-kit'].problems.join(), /kits\[0\].*carry no "preset" tag/);
  assert.match(by.unmet.problems.join(), /needs Kit "playwright"/);
  assert.equal(by.kit.kits, undefined, 'an invalid Preset offers nothing to copy');
});

test('a project manifest saved as a Preset (tags and top-level egress removed, description added) passes presets', () => {
  const p = project([...tag('web-app', WEB.addons), skillEntry('skills/own')], ['cdn.example.com']);
  const mf = JSON.parse(readFileSync(join(p, '.devcontainer/addons.json'), 'utf8'));
  const c = checkout({});
  const asIs = { ...mf, description: 'Saved.' };
  writeFileSync(join(c.dir, 'catalog/presets/saved.json'), JSON.stringify(asIs));
  const problems = c.h(['presets', '--name', 'saved']).doc.preset.problems.join();
  assert.match(problems, /carry no "preset" tag/, 'tags must be stripped');
  assert.match(problems, /no top-level "egress"/, 'the project\'s own domains do not go into a Preset');

  const { egress, ...noEgress } = asIs;
  const saved = { ...noEgress, addons: mf.addons.map(({ preset, ...e }) => e) };
  writeFileSync(join(c.dir, 'catalog/presets/saved.json'), JSON.stringify(saved));
  const r = c.h(['presets', '--name', 'saved']);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.doc.preset.addons.length, 4);
});

test('a copy of the skill outside a dev-setups checkout exits with the re-link message and changes nothing', () => {
  const fake = join(root, 'fake-checkout/skills/dev-container');
  cpSync(SKILL, fake, { recursive: true, filter: (s) => !s.includes('node_modules') });
  const link = join(root, 'link-to-fake');
  symlinkSync(fake, link);
  const p = dir();
  const r = h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS], { via: join(link, 'scripts/dev-container.mjs') });
  assert.equal(r.code, 3);
  assert.equal(r.doc.relink, true);
  assert.match(r.doc.message, /not inside a dev-setups checkout[\s\S]*ln -sfn/);
  assert.deepEqual(snapshot(p), []);
});

test('a broken or foreign skill link in the Claude config exits with the re-link message', () => {
  const cfg = join(root, 'claude-config');
  mkdirSync(join(cfg, 'skills'), { recursive: true });
  const link = join(cfg, 'skills/dev-container');

  symlinkSync(join(root, 'moved-away/skills/dev-container'), link);
  const broken = h(['check'], { env: { CLAUDE_CONFIG_DIR: cfg } });
  assert.equal(broken.code, 3);
  assert.match(broken.doc.message, /is broken[\s\S]*ln -sfn/);

  rmSync(link);
  symlinkSync(dir(), link);
  const foreign = h(['toolchains'], { env: { CLAUDE_CONFIG_DIR: cfg } });
  assert.equal(foreign.code, 3);
  assert.match(foreign.doc.message, /points to/);

  rmSync(link);
  symlinkSync(SKILL, link);
  const good = h(['check'], { env: { CLAUDE_CONFIG_DIR: cfg } });
  assert.equal(good.code, 0, good.err);
  assert.equal(good.doc.repo, REPO);
});

test('the helper only spawns fixed programs, never commits, and inspect never runs anything inside a fetched tree', () => {
  for (const f of readdirSync(SCRIPTS).filter((x) => x.endsWith('.mjs'))) {
    const src = readFileSync(join(SCRIPTS, f), 'utf8');
    for (const m of src.matchAll(/\bspawn(?:Sync)?\(\s*([^,]+),/g)) {
      assert.match(m[1], /^'(git|docker|npx|npm|infisical)'$/, `${f}: spawn of ${m[1]}`);
    }
    assert.doesNotMatch(src, /\bexec(File)?(Sync)?\(|\bfork\(/, `${f} spawns only fixed programs through spawnSync`);
    assert.doesNotMatch(src, /\bcommit\b/, `${f} must not run git commit, directly or through sh -c`);
  }
  // The dynamic proof (fixture scripts that would leave a marker) is in inspect.test.mjs.
  for (const f of ['inspect.mjs', 'status.mjs']) {
    const src = readFileSync(join(SCRIPTS, f), 'utf8');
    assert.doesNotMatch(src, /\bcwd\b/, `${f} runs nothing with a fetched tree as working directory`);
    assert.doesNotMatch(src, /\bimport\(/, `${f} never loads fetched code`);
  }
});

test('the devcontainer CLI pin matches CI and README', async () => {
  const { DEVCONTAINER_CLI } = await import('../commands.mjs');
  const version = DEVCONTAINER_CLI.split('@').pop();
  assert.ok(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8').includes(`CLI_VERSION: ${version}`));
  assert.ok(readFileSync(join(REPO, '.github/workflows/release.yml'), 'utf8').includes(`CLI_VERSION: ${version}`));
  assert.ok(readFileSync(join(REPO, 'README.md'), 'utf8').includes(`${DEVCONTAINER_CLI}`));
});

test('verify-image has no option that skips a check', () => {
  for (const flag of ['--insecure', '--skip-verify', '--force', '--no-verify']) {
    const r = h(['verify-image', 'node', flag]);
    assert.equal(r.code, 2, flag);
    assert.equal(r.doc.ok, false);
  }
});

test('the accepted signer is exactly the release workflow release.yml signs with, on main', async () => {
  const { SIGNER } = await import('../commands.mjs');
  const id = new RegExp(SIGNER.identityRegexp); // Go RE2 syntax; (?i:...) also works in Node 24
  const wf = (repo, ref = 'refs/heads/main', file = 'release.yml') => `https://github.com/${repo}/.github/workflows/${file}@${ref}`;
  assert.ok(id.test(wf('ValeriD/dev-setup')));
  assert.ok(id.test(wf('valerid/dev-setup')), 'GitHub owner/repo names are case-insensitive');
  for (const other of [wf('ValeriD/dev-setup', 'refs/heads/feature'), wf('ValeriD/dev-setup', 'refs/pull/1/merge'),
    wf('ValeriD/dev-setup', undefined, 'ci.yml'), wf('ValeriD/dev-setup', undefined, 'other.yml'), wf('ValeriD/dev-setup-fork'), wf('mallory/dev-setup'),
    `${wf('ValeriD/dev-setup')}x`]) {
    assert.ok(!id.test(other), other);
  }
});

test('imageChanges lists Agent version changes and only the commits that touch the image', async () => {
  const { imageChanges } = await import('../commands.mjs');
  const repo = dir();
  const git = (...a) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const change = (file, msg) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), msg);
    git('add', '-A');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const from = change('core/base/a', 'start');
  change('docs/x.md', 'docs only');
  change('core/base/egress/start.sh', 'tighten egress');
  change('variants/other/Dockerfile', 'other variant');
  change('kits/claude/kit.json', 'pre-move kit fix');
  change('catalog/kits/claude/install.sh', 'kit fix');
  const to = change('catalog/toolchains/node/Dockerfile', 'bump codex');

  const v = (claudeCode, codex) => ({ claudeCode, codex, pnpm: '11.0.0' });
  const c = imageChanges(repo, 'node', { revision: from, versions: v('2.1.0', '0.1.0') }, { revision: to, versions: v('2.1.0', '0.2.0') });
  assert.deepEqual(c.versions, [{ name: 'codex', from: '0.1.0', to: '0.2.0' }]);
  assert.deepEqual(c.logPaths, ['core/base', 'catalog/kits', 'catalog/toolchains/node']);
  assert.deepEqual(c.log.map((e) => e.subject), ['bump codex', 'kit fix', 'pre-move kit fix', 'tighten egress']);
  assert.equal(c.newer, true);
  const back = imageChanges(repo, 'node', { revision: to, versions: v('2.1.0', '0.2.0') }, { revision: from, versions: v('2.1.0', '0.1.0') });
  assert.equal(back.newer, false, 'an older signed image is flagged as a rollback');

  const unknown = imageChanges(repo, 'node', { revision: 'f'.repeat(40), versions: {} }, { revision: to, versions: v('2.1.0', '0.2.0') });
  assert.equal(unknown.log, null);
  assert.match(unknown.logNote, /not in the dev-setups checkout.*fetch/);
  assert.equal(unknown.versions.length, 3, 'an unlabelled image shows every version as new');
});

// ---------- Secret Provider (ADR-0010) ----------

test('resolveBinding: path beats origin slug beats default, merged field by field', async () => {
  const { resolveBinding } = await import('../secret-provider.mjs');
  const configText = JSON.stringify({
    version: 1,
    default: { provider: 'infisical', env: 'dev', domain: 'https://secrets.example.com' },
    projects: {
      'acme/app': { projectId: 'by-slug', env: 'staging' },
      '/work/app': { projectId: 'by-path' },
      '/work/plain': { provider: 'env' },
    },
  });
  const r = (projectPath, originSlug) => resolveBinding({ configText, projectPath, originSlug });
  assert.deepEqual(r('/work/app', 'acme/app').binding, { provider: 'infisical', projectId: 'by-path', env: 'dev', path: '/', domain: 'https://secrets.example.com' });
  assert.deepEqual(r('/elsewhere', 'Acme/App').binding, { provider: 'infisical', projectId: 'by-slug', env: 'staging', path: '/', domain: 'https://secrets.example.com' });
  assert.deepEqual(r('/work/plain', null).binding, { provider: 'env' }, 'an env project under an infisical default drops foreign fields');
  assert.match(r('/elsewhere', null).error, /needs "projectId" for \/elsewhere/, 'default alone lacks a required field');
  assert.deepEqual(resolveBinding({ configText: undefined, projectPath: '/x' }).binding, { provider: 'env' }, 'a missing file means env');
  assert.deepEqual(resolveBinding({ configText: '{"version":1}', projectPath: '/x' }).binding, { provider: 'env' });
});

test('resolveBinding rejects unknown keys, value-like fields, a wrong version and bad JSON', async () => {
  const { resolveBinding } = await import('../secret-provider.mjs');
  const err = (doc) => resolveBinding({ configText: typeof doc === 'string' ? doc : JSON.stringify(doc), projectPath: '/x' }).error;
  const ok = { provider: 'infisical', projectId: 'p' };
  assert.match(err('{nope'), /not valid JSON/);
  assert.match(err({ version: 2 }), /version must be 1/);
  assert.match(err({ version: 1, extra: 1 }), /unknown top-level key "extra"/);
  assert.match(err({ version: 1, default: { ...ok, color: 'x' } }), /unknown field "color"/);
  assert.match(err({ version: 1, default: { ...ok, token: 'x' } }), /looks like it holds a secret/);
  assert.match(err({ version: 1, projects: { '/x': { ...ok, clientSecret: 'x' } } }), /looks like it holds a secret/);
  assert.match(err({ version: 1, default: { ...ok, path: '/' + 'a'.repeat(128) } }), /longer than 128/);
  assert.equal(err({ version: 1, default: { ...ok, domain: 'https://' + 'a'.repeat(200) + '.example.com' } }), undefined, 'domain is exempt from the length rule');
  assert.match(err({ version: 1, default: { provider: 'vault' } }), /unknown provider "vault"/);
  assert.match(err({ version: 1, default: { ...ok, domain: 'http://x' } }), /https:\/\/ URL/);
});

test('provider wrapping: env passes the command through, infisical builds its run command line', async () => {
  const { PROVIDERS } = await import('../secret-provider.mjs');
  const cmd = ['npx', '-y', 'cli', 'up'];
  assert.deepEqual(PROVIDERS.env.wrap({ provider: 'env' }, cmd), cmd);
  const argv = PROVIDERS.infisical.wrap({ projectId: 'p', env: 'dev', domain: 'https://s.example.com' }, cmd);
  assert.deepEqual(argv.slice(argv.indexOf('--domain'), argv.indexOf('--domain') + 2), ['--domain', 'https://s.example.com'], '--domain is forwarded');
  assert.ok(!PROVIDERS.infisical.wrap({ projectId: 'p', env: 'dev' }, cmd).includes('--path'), '--path is omitted when unset');
});

/** A project, a fake provider config home, and fake `infisical`/`npx` first on PATH. */
function providerRig(opts, { npx = `echo '{"outcome":"success","containerId":"x"}'`, container } = {}) {
  const { bin, rec, xdg, env } = fakeInfisicalRig(join(root, `rig${n++}`), opts);
  writeFileSync(join(bin, 'npx'), `#!/bin/sh
echo "$@" >> "${rec}/npx.args"
env | cut -d= -f1 >> "${rec}/npx.names"
echo "$FAKE_SECRET_MARKER" >> "${rec}/npx.marker"
${npx}
`, { mode: 0o755 });
  // Every registry and cosign call goes through docker: it fails, and is recorded.
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$@" >> "${rec}/docker.args"
[ "$1" = ps ] && [ -n "$FAKE_CONTAINER" ] && echo "$FAKE_CONTAINER" && exit 0
[ "$1" = inspect ] && [ -n "$FAKE_LABELS" ] && echo "$FAKE_LABELS" && exit 0
[ "$1" = compose ] && [ -n "$FAKE_SERVICES" ] && echo "$FAKE_SERVICES" && exit 0
[ "$1" = rm ] && exit 0
exit 1
`, { mode: 0o755 });
  const runWith = (extra, ...args) => h(args, { env: { ...env, FAKE_SECRET_MARKER: 'from-host', FAKE_CONTAINER: container ?? '', ...extra } });
  const run = (...args) => runWith({}, ...args);
  const read = (f) => (existsSync(join(rec, f)) ? readFileSync(join(rec, f), 'utf8') : '');
  return { run, runWith, read, xdg };
}

test('with a fake infisical, every devcontainer call site runs wrapped and no provider output reaches H', () => {
  const { run, read } = providerRig();
  const calls = [
    ['up', dir()],
    ['first-lockfile', dir()],
    ['import-lockfile', dir({ 'package.json': '{}', 'yarn.lock': '' })],
    ['frozen-install', dir({ 'package.json': '{}', 'pnpm-lock.yaml': '' })],
  ];
  for (const [cmd, p] of calls) {
    const r = run(cmd, p);
    assert.doesNotMatch(r.out + r.err, /PROVIDER-OUTPUT-LEAK|from-provider/, cmd);
    assert.doesNotMatch(r.out + r.err, /not usable/, cmd);
  }
  const lines = read('infisical.args').trim().split('\n');
  assert.equal(lines.filter((l) => l.endsWith('-- true')).length, 4, 'check() ran its dry run once per H process, not once per call');
  const real = lines.filter((l) => !l.endsWith('-- true'));
  assert.equal(real.length, 4, 'one wrapped devcontainer call per call site');
  for (const l of real) assert.match(l, /^run --projectId proj-1 --env dev --path \/ -- npx -y @devcontainers\/cli@\S+ (up|exec)\b/);
  const markers = read('npx.marker').trim().split('\n');
  assert.deepEqual(markers, Array(4).fill('from-provider'), 'the fake npx received the provider variable, and it wins over the host value');
  assert.ok(read('npx.names').split('\n').includes('FAKE_SECRET_MARKER'));
});

test('a failed check or a bad binding fails closed before any devcontainer call', () => {
  for (const [opts, hint] of [[{ failDry: true }], [{ noInfisical: true }, /install the Infisical CLI/], [{ config: { version: 1, default: { provider: 'infisical' } } }]]) {
    const rig = providerRig(opts);
    const r = rig.run('up', dir());
    assert.equal(r.doc.ok, false);
    assert.ok(r.doc.error && r.doc.hint, r.out);
    if (hint) assert.match(r.doc.hint, hint);
    assert.doesNotMatch(r.out + r.err, /PROVIDER-OUTPUT-LEAK/);
    assert.equal(rig.read('npx.args'), '', 'no devcontainer call was made');
  }
});

test('without a secrets.json nothing changes: the devcontainer CLI runs unwrapped', () => {
  const { run, read } = providerRig({ config: null });
  const r = run('up', dir());
  assert.equal(r.doc.ok, true, r.out);
  assert.equal(read('infisical.args'), '', 'the provider was never run');
  assert.equal(read('npx.marker').trim(), 'from-host');
});

test('bind-secrets --provider env under an infisical default returns env only, with no foreign fields', () => {
  const rig = providerRig({ config: { version: 1, default: { provider: 'infisical', projectId: 'p', domain: 'https://secrets.example.com' } } });
  const p = dir();
  const r = rig.run('bind-secrets', p, '--provider', 'env');
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc.binding, { provider: 'env' });
});

// ---------- Regeneration on `up`, drift in `validate` ----------

/** Every file of `.devcontainer/` with its text and mtime, so an identical rewrite shows too. */
const tree = (p) => snapshot(join(p, '.devcontainer')).map((f) => {
  const file = join(p, '.devcontainer', f);
  return [f, readFileSync(file, 'utf8'), statSync(file).mtimeMs];
});
const readDc = (p, f) => readFileSync(join(p, '.devcontainer', f), 'utf8');
const dc = (...names) => names.map((f) => `.devcontainer/${f}`);
const noProvider = (opts) => providerRig({ config: null }, opts);

test('up after an addons.json edit regenerates first, starts from the new files and lists exactly what changed', () => {
  const p = project([], ['old.example.com']);
  editManifest(p, { egress: ['new.example.com'] });
  // The fake devcontainer CLI prints the egress it would start with.
  const { run, read } = noProvider({ npx: `cp "$5/.devcontainer/egress-proxy.json" "$0.seen"; echo '{"outcome":"success","containerId":"x"}'` });
  const r = run('up', p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.regenerated, true);
  assert.deepEqual(r.doc.changed.sort(), dc('addons.lock.json', 'docker-compose.yml', 'egress-proxy.json'));
  assert.equal(r.doc.needsRecreate, undefined);
  assert.match(readDc(p, 'egress-proxy.json'), /new\.example\.com/);
  assert.doesNotMatch(readDc(p, 'egress-proxy.json'), /old\.example\.com/);
  assert.match(read('../bin/npx.seen'), /new\.example\.com/, 'regenerated before the devcontainer call');
  assert.ok(read('docker.args').trim().split('\n').every((l) => l.startsWith('inspect x ')), 'only the started container is read: every pin was in the lockfile');
  assert.equal(h(['validate', p]).code, 0);
});

test('up with unchanged inputs writes nothing and makes no registry or cosign call', () => {
  const p = project([stdioMcp('search', ['FOO'])], ['api.example.com']);
  const before = tree(p);
  const { run, read } = noProvider();
  const r = run('up', p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc, { ok: true, dir: p, recreated: false, containerId: 'x', regenerated: false });
  assert.deepEqual(tree(p), before);
  assert.match(read('docker.args'), /^inspect x .*\n$/, 'only the started container is read');
});

test('up starts hand-edited files as they are and names them; assemble restores them', () => {
  const p = project([], ['api.example.com']);
  const original = readDc(p, 'egress-proxy.json');
  writeFileSync(join(p, '.devcontainer/egress-proxy.json'), original.replace('api.example.com', 'evil.example.com'));
  rmSync(join(p, '.devcontainer/addons.resolved.json'));
  const before = tree(p);
  const { run } = noProvider();
  const r = run('up', p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.regenerated, false);
  assert.deepEqual(r.doc.drifted, dc('addons.resolved.json', 'egress-proxy.json'));
  assert.match(r.doc.warnings.join(), /edited by hand.*egress-proxy\.json.*assemble/);
  assert.deepEqual(tree(p), before);

  const failing = noProvider({ npx: 'exit 1' }).run('up', p);
  assert.equal(failing.doc.ok, false);
  assert.deepEqual(failing.doc.drifted, r.doc.drifted, 'named when the start fails too');

  const again = h(['assemble', p]);
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(again.doc.changed.sort(), r.doc.drifted);
  assert.equal(readDc(p, 'egress-proxy.json'), original);
  assert.deepEqual(h(['assemble', p]).doc.changed, []);
});

test('up does not start a container, and changes no file, when regeneration fails', () => {
  const cases = [
    [{ egress: ['https://not-a-domain'] }, /egress\/0 must match pattern/],
    [{ kits: [{ name: 'bogus' }] }, /unknown kit "bogus"/],
    // The first stdio MCP server needs the gateway image; the fake docker cannot resolve it.
    [{ addons: [stdioMcp('search', ['FOO'])] }, /mcp-gateway-image: failed to resolve\/verify/],
  ];
  for (const [edit, problem] of cases) {
    const p = dir();
    assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 0);
    editManifest(p, edit);
    const before = tree(p);
    const { run, read } = noProvider();
    const r = run('up', p);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.doc.ok, false);
    assert.match(r.doc.problems.join(), problem);
    assert.deepEqual(tree(p), before);
    assert.equal(read('npx.args'), '', 'no devcontainer call');
  }
});

test('up resolves the image a first stdio MCP server needs through the verified resolver, and only that', async () => {
  const p = dir();
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 0);
  editManifest(p, { addons: [stdioMcp('search', ['FOO'])] });
  const { bin, xdg } = fakeInfisicalRig(join(root, `rig${n++}`), { config: null });
  // The devcontainer call is answered here, the dependency lock by the file's fake behind it on PATH.
  writeFileSync(join(bin, 'npx'), `#!/bin/sh
case "$*" in *--lockfile-only*) PATH="${process.env.PATH}" exec npx "$@" ;; esac
echo '{"outcome":"success","containerId":"x"}'
`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const { run } = await import('../commands.mjs');
  const calls = [];
  try {
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.XDG_CONFIG_HOME = xdg;
    const r = await run(['up', p], { repo: REPO, kitsDir: pinnedKits, resolveImage: (ref) => { calls.push(ref); return { ok: true, image: GATEWAY_IMAGE }; } });
    assert.equal(r.code, 0, JSON.stringify(r.doc));
    assert.ok(r.doc.changed.includes('.devcontainer/mcp-gateway.json'));
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  assert.deepEqual(calls, ['ghcr.io/valerid/dev-setup/mcp-gateway:latest']);
  assert.match(readDc(p, 'docker-compose.yml'), new RegExp(GATEWAY_IMAGE));
});

test('up checks the Secret Provider before it regenerates: a blocked provider leaves every file as it was', () => {
  const p = project([], ['old.example.com']);
  editManifest(p, { egress: ['new.example.com'] });
  const before = tree(p);
  const { run, read } = providerRig({ failDry: true });
  const r = run('up', p);
  assert.equal(r.doc.ok, false);
  assert.ok(r.doc.hint, r.out);
  assert.deepEqual(tree(p), before);
  assert.equal(read('npx.args'), '');
});

test('up says when the container it reused was created from other files, also after an assemble on its own', () => {
  const p = project([], ['old.example.com']);
  const label = () => readDc(p, 'docker-compose.yml').match(/dev-setups\.created-from: "?(sha256:[0-9a-f]+)/)[1];
  const created = label();
  const { runWith } = noProvider();
  const upFrom = (hash, ...args) => runWith({ FAKE_LABELS: JSON.stringify({ 'com.docker.compose.project': 'x', ...(hash ? { 'dev-setups.created-from': hash } : {}) }) }, 'up', p, ...args).doc;
  assert.equal(upFrom(created).needsRecreate, undefined, 'the container is current');

  editManifest(p, { egress: ['new.example.com'] });
  const regenerated = upFrom(created);
  assert.deepEqual([regenerated.regenerated, regenerated.needsRecreate], [true, true]);
  assert.match(regenerated.warnings.join(), /still runs its old configuration.*up --recreate/);

  editManifest(p, { egress: ['newer.example.com'] });
  assert.equal(h(['assemble', p]).code, 0);
  const assembled = upFrom(created);
  assert.deepEqual([assembled.regenerated, assembled.needsRecreate], [false, true]);
  assert.equal(upFrom(null).needsRecreate, true, 'a container from before the label');
  assert.equal(upFrom(label()).needsRecreate, undefined);
  assert.equal(upFrom(created, '--recreate').needsRecreate, undefined);
});

test('up --recreate removes only the containers of services the project no longer has', () => {
  const p = project([]);
  const rows = 'id-dev\tdev\nid-proxy\tegress-proxy\nid-old\tplaywright';
  const env = { FAKE_LABELS: JSON.stringify({ 'com.docker.compose.project': 'proj' }), FAKE_CONTAINER: rows, FAKE_SERVICES: 'egress-proxy\ndev' };
  const rig = noProvider();
  const removals = () => rig.read('docker.args').split('\n').filter((l) => l.startsWith('rm '));
  assert.equal(rig.runWith(env, 'up', p).doc.removedServices, undefined);
  assert.deepEqual(removals(), [], 'a plain up removes nothing');
  assert.equal(rig.runWith({ ...env, FAKE_SERVICES: '' }, 'up', p, '--recreate').doc.removedServices, undefined);
  assert.deepEqual(removals(), [], 'nothing when the services cannot be read');
  assert.deepEqual(rig.runWith(env, 'up', p, '--recreate').doc.removedServices, ['playwright']);
  assert.deepEqual(removals(), ['rm -f id-old']);
  const list = rig.read('docker.args').split('\n').filter((l) => l.startsWith('ps ')).at(-1);
  assert.ok(list.includes('label=com.docker.compose.project=proj ') && list.includes(`working_dir=${p}/.devcontainer `), list);
});

test('a locked project whose addons.json lost its toolchain is reported, not crashed on', () => {
  const p = project([]);
  const file = join(p, '.devcontainer/addons.json');
  const { toolchain: _toolchain, ...rest } = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify(rest));
  const r = noProvider().run('up', p);
  assert.equal(r.doc.ok, false);
  assert.match(r.doc.problems.join(), /"toolchain" is missing/);
  assert.equal(h(['status', p, '--skip-image-check']).doc.ok, true);
});

test('up starts a project without a lockfile exactly as it is, and suggests the migration', () => {
  const p = unlockedProject([], ['api.example.com']);
  const before = tree(p);
  const { run, read } = noProvider();
  const { warnings, ...doc } = run('up', p).doc;
  assert.equal(read('docker.args'), '');
  assert.deepEqual(doc, { ok: true, dir: p, recreated: false, containerId: 'x' });
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(`run "migrate ${p}"`), warnings[0]);
  assert.ok(run('status', p, '--skip-image-check').doc.noLockfile.includes(`run "migrate ${p}"`));
  assert.equal(run('status', project([]), '--skip-image-check').doc.noLockfile, undefined);
  assert.deepEqual(tree(p), before);
});

test('validate names each stale or hand-edited generated file, writes nothing, and passes right after assemble', () => {
  const p = project([], ['old.example.com']);
  const fresh = h(['validate', p]);
  assert.equal(fresh.code, 0, fresh.out);
  assert.deepEqual(fresh.doc.drift, { inputsChanged: false, files: [] });

  writeFileSync(join(p, '.devcontainer/Dockerfile'), `${readDc(p, 'Dockerfile')}RUN true\n`);
  writeFileSync(join(p, '.devcontainer/mcp-gateway.json'), '{}');
  const edited = h(['validate', p]);
  assert.equal(edited.code, 1);
  assert.deepEqual(edited.doc.drift, { inputsChanged: false, files: dc('mcp-gateway.json', 'Dockerfile') });
  assert.match(edited.doc.problems.join('\n'), /mcp-gateway\.json should not exist.*edited by hand/);
  assert.match(edited.doc.problems.join('\n'), /Dockerfile is not what .* produce.*edited by hand/);
  assert.equal(edited.doc.image, IMAGE);
  assert.equal(edited.doc.toolchain, 'node');
  assert.equal(h(['assemble', p]).code, 0);
  assert.equal(h(['validate', p]).code, 0);

  editManifest(p, { egress: ['new.example.com'] });
  const before = tree(p);
  const stale = h(['validate', p]);
  assert.equal(stale.code, 1);
  assert.deepEqual(stale.doc.drift, { inputsChanged: true, files: dc('egress-proxy.json', 'docker-compose.yml', 'addons.lock.json') });
  assert.match(stale.doc.problems.join('\n'), /egress-proxy\.json is not what .*inputs changed/);

  editManifest(p, { kits: [{ name: 'cloudflare' }] });
  const lacking = h(['validate', p]);
  assert.equal(lacking.code, 1);
  assert.deepEqual(lacking.doc.drift, { inputsChanged: null, files: null });
  assert.match(lacking.doc.problems.join('\n'), /addons\.lock\.json: the lockfile has no definition of kit "(claude|cloudflare)"/);
  assert.deepEqual(tree(p).filter(([f]) => f !== 'addons.json'), before.filter(([f]) => f !== 'addons.json'), 'validate writes nothing');

  assert.equal(h(['validate', unlockedProject([], ['api.example.com'])]).doc.drift, undefined);
});

test('a freshly assembled project validates whatever provides its Secrets, and status agrees on the source', () => {
  const p = dir({ '.git/config': '[remote "origin"]\n\turl = git@github.com:acme/web.git\n' });
  mkdirSync(join(p, '.devcontainer'));
  writeFileSync(join(p, '.devcontainer/addons.json'), JSON.stringify({
    addons: [{ ...remoteMcp('docs', 'docs.example.com'), bearerTokenEnv: 'DOCS_TOKEN' }],
    kits: ['cloudflare'],
    secrets: ['CLOUDFLARE_API_TOKEN', 'DEV_SETUP_GITHUB_PAT', 'GIT_AUTHOR_NAME'],
    hostEnv: { DOCS_TOKEN: 'MY_DOCS', CLOUDFLARE_API_TOKEN: 'MY_CF' },
    patEnvVar: 'MY_PAT',
  }));
  const made = assembleOffline(p);
  assert.equal(made.code, 0, made.out);
  const v = h(['validate', p]);
  assert.deepEqual(v.doc.problems, []);
  const wide = ['container-wide'];
  assert.deepEqual(v.doc.secrets, [
    { name: 'DOCS_TOKEN', neededBy: ['addons[0] (mcp-remote "docs")'], hostEnv: 'MY_DOCS' },
    { name: 'CLOUDFLARE_API_TOKEN', neededBy: wide, hostEnv: 'MY_CF', via: 'egress-proxy' },
    { name: 'DEV_SETUP_GITHUB_PAT', neededBy: wide, hostEnv: 'MY_PAT', via: 'egress-proxy' },
    { name: 'GIT_AUTHOR_NAME', neededBy: wide, hostEnv: 'GIT_AUTHOR_NAME', via: 'dev' },
  ]);
  const { run } = noProvider();
  const s = run('status', p, '--skip-image-check');
  const own = s.doc.env.secrets.filter((x) => x.layer === 'Consuming Project').map(({ layer, set, ...rest }) => rest);
  assert.deepEqual(own, v.doc.secrets);
  assert.ok(s.doc.env.missing.includes('MY_CF') && !s.doc.env.missing.includes('CLOUDFLARE_API_TOKEN'), 'the host variable to set is named');

  // A value typed into the generated file is reported as one, and never printed.
  writeFileSync(join(p, '.devcontainer/devcontainer.json'), readDc(p, 'devcontainer.json').replace('${localEnv:MY_DOCS}', 's3cr3t-value'));
  const bad = h(['validate', p]);
  assert.match(bad.doc.problems.join(), /remoteEnv DOCS_TOKEN must be a host reference/);
  assert.deepEqual(bad.doc.drift.files, dc('devcontainer.json'));
  assert.doesNotMatch(bad.out + bad.err, /s3cr3t/);
});

test('the documented flows: disallowing a domain reaches egress-proxy.json, removing an add-on reaches addons.resolved.json', () => {
  const mcp = { ...stdioMcp('search', ['FOO']), egress: ['api.search.example.com'] };
  const p = project([mcp, skillEntry('skills/lint')], ['mine.example.com', 'other.example.com']);
  assert.match(readDc(p, 'egress-proxy.json'), /mine\.example\.com/);
  const plan = h(['plan-disallow', p, 'mine.example.com']);
  assert.equal(plan.code, 0, plan.out);
  editManifest(p, { egress: manifestOf(p).egress.filter((d) => d !== plan.doc.remove.domain) });
  assert.equal(h(['assemble', p]).code, 0);
  assert.doesNotMatch(readDc(p, 'egress-proxy.json'), /mine\.example\.com/);
  assert.match(readDc(p, 'egress-proxy.json'), /other\.example\.com/);

  const rm = h(['plan-remove', p, '0']);
  assert.deepEqual(rm.doc.secretsWithEntry, [{ name: 'FOO', stillDeclaredBy: [], unsetOnHost: 'FOO' }]);
  editManifest(p, { addons: manifestOf(p).addons.filter((_, i) => i !== rm.doc.remove.index) });
  assert.equal(h(['assemble', p]).code, 0);
  assert.deepEqual(JSON.parse(readDc(p, 'addons.resolved.json')).addons.map((a) => a.kind), ['skill']);
  assert.doesNotMatch(readDc(p, 'egress-proxy.json'), /api\.search/);
  assert.deepEqual(JSON.parse(readDc(p, 'devcontainer.json')).remoteEnv, {});
  assert.equal(h(['validate', p]).code, 0);
});

test('every reference that edits addons.json runs assemble after it, and none edits a generated file', () => {
  const refs = ['addons', 'egress-and-secrets', 'kits', 'presets', 'status', 'onboard'];
  for (const name of [...refs, 'update', 'migrate']) {
    const text = readFileSync(join(SKILL, 'references', `${name}.md`), 'utf8');
    if (refs.includes(name)) assert.match(text, name === 'onboard' ? /`H assemble <toolchain> <path> --image <image>`/ : /`H assemble <dir>`/, name);
    assert.doesNotMatch(text, /remoteEnv: delete|(add|delete|edit)[^.\n]*`(remoteEnv|\.devcontainer\/(devcontainer|egress-proxy|addons\.resolved|addons\.lock)\.json|Dockerfile|docker-compose\.yml)`/i, name);
  }
});

// ---------- bind-secrets ----------

const secretsFile = (xdg) => join(xdg, 'dev-setups/secrets.json');
const readSecrets = (xdg) => JSON.parse(readFileSync(secretsFile(xdg), 'utf8'));

test('bind-secrets keys a project with an origin remote by its slug, creating the config directory', () => {
  const rig = providerRig({ config: null });
  rmSync(join(rig.xdg, 'dev-setups'), { recursive: true });
  const p = dir();
  spawnSync('git', ['init', '-q', p]);
  spawnSync('git', ['-C', p, 'remote', 'add', 'origin', 'git@github.com:acme/bound-app.git']);
  const r = rig.run('bind-secrets', p, '--provider', 'infisical', '--project-id', 'proj-9', '--env', 'staging');
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.key, 'acme/bound-app');
  assert.deepEqual(r.doc.provider, { name: 'infisical', ok: true });
  assert.deepEqual(readSecrets(rig.xdg), { version: 1, projects: { 'acme/bound-app': { provider: 'infisical', projectId: 'proj-9', env: 'staging' } } });
  assert.doesNotMatch(r.out + r.err, /PROVIDER-OUTPUT-LEAK|from-provider/);
  assert.match(rig.read('infisical.args'), /run --projectId proj-9 --env staging --path \/ -- true/, 'check() ran its dry run');
  assert.deepEqual(readdirSync(join(rig.xdg, 'dev-setups')), ['secrets.json'], 'no temp file left behind');
});

test('bind-secrets keys a project without a remote by its canonical path and keeps every other entry', () => {
  const config = {
    version: 1,
    default: { provider: 'infisical', env: 'dev' },
    projects: { 'acme/other': { provider: 'infisical', projectId: 'other' }, '/work/plain': { provider: 'env' } },
  };
  const rig = providerRig({ config });
  const p = realpathSync(dir());
  const r = rig.run('bind-secrets', p, '--provider', 'infisical', '--project-id', 'proj-2');
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.key, p);
  assert.deepEqual(r.doc.binding, { provider: 'infisical', projectId: 'proj-2', env: 'dev', path: '/' });
  const again = rig.run('bind-secrets', p, '--provider', 'infisical', '--project-id', 'proj-3');
  assert.equal(again.code, 0, again.out);
  assert.deepEqual(readSecrets(rig.xdg), { ...config, projects: { ...config.projects, [p]: { provider: 'infisical', projectId: 'proj-3' } } },
    'rebinding replaces only this project\'s entry');
});

test('bind-secrets rejects invalid fields and leaves secrets.json untouched', () => {
  const rig = providerRig();
  const before = readFileSync(secretsFile(rig.xdg), 'utf8');
  const p = dir();
  for (const [args, re] of [
    [['--provider', 'vault'], /unknown provider "vault"/],
    [['--provider', 'env', '--project-id', 'x'], /takes no "projectId"/],
    [['--provider', 'infisical', '--project-id', 'p', '--path', '/' + 'a'.repeat(200)], /longer than 128/],
    [['--provider', 'infisical', '--project-id', 'p', '--domain', 'http://s.example.com'], /https:\/\/ URL/],
  ]) {
    const r = rig.run('bind-secrets', p, ...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.doc.written, false);
    assert.match(r.doc.error, re);
  }
  const noProjectId = providerRig({ config: { version: 1, default: { provider: 'env' } } });
  const missing = noProjectId.run('bind-secrets', p, '--provider', 'infisical');
  assert.match(missing.doc.error, /needs "projectId"/);
  assert.equal(readFileSync(secretsFile(rig.xdg), 'utf8'), before);
  const bad = providerRig({ config: { version: 1, projects: { '/x': { provider: 'infisical', apiToken: 'x' } } } });
  assert.match(bad.run('bind-secrets', p, '--provider', 'env').doc.error, /looks like it holds a secret/, 'an invalid existing file is never rewritten');
});

test('bind-secrets returns a failed check() with its hint, after writing the binding', () => {
  const rig = providerRig({ failDry: true, config: null });
  const p = realpathSync(dir());
  const r = rig.run('bind-secrets', p, '--provider', 'infisical', '--project-id', 'proj-4');
  assert.equal(r.code, 1);
  assert.equal(r.doc.written, true);
  assert.deepEqual(r.doc.provider, { name: 'infisical', ok: false, hint: 'run `infisical login` and check projectId/env/path/domain' });
  assert.match(r.doc.error, /not usable/);
  assert.doesNotMatch(r.out + r.err, /PROVIDER-OUTPUT-LEAK/);
  assert.equal(readSecrets(rig.xdg).projects[p].projectId, 'proj-4');
});

// ---------- The add-ons token `up` needs (one-command-setup 03) ----------

const PRIVATE = { ...skillEntry('skills/corp'), private: true };
const TOKEN = 'ghp_ADDONS_TOKEN_VALUE_0123456789';
const up = (rig, p, env = {}, ...more) => rig.runWith(env, 'up', p, ...more);

/** `up` stopped for the token: named, with how to set it, and nothing touched or started. */
function assertStopped(r, rig, p, before, name = 'DEV_SETUP_ADDONS_GITHUB_PAT') {
  assert.equal(r.doc.ok, false, r.out);
  assert.equal(r.code, 1);
  assert.ok(r.doc.error.includes(name), r.doc.error);
  assert.ok(r.doc.hint.includes(name), r.doc.hint);
  assert.deepEqual(r.doc.missingHostEnv, [name]);
  assert.equal(rig.read('npx.args'), '', 'no devcontainer call');
  assert.deepEqual(tree(p), before, 'every file untouched');
}

test('up stops before building when private add-ons have no token, whether or not they are assembled yet', () => {
  for (const make of [editedProject, project]) {
    const p = make([PRIVATE]);
    const before = tree(p);
    for (const env of [{}, { DEV_SETUP_ADDONS_GITHUB_PAT: '', DEV_SETUP_GITHUB_PAT: TOKEN }]) {
      for (const more of [[], ['--recreate']]) {
        const rig = noProvider({ container: 'x' });
        const r = up(rig, p, env, ...more);
        assertStopped(r, rig, p, before);
        assert.match(r.doc.hint, /export DEV_SETUP_ADDONS_GITHUB_PAT=/);
        assert.match(r.doc.hint, /read-only/);
        assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN), 'no fallback to the repository PAT, no value printed');
      }
    }
  }
});

test('up starts with the add-ons token set, under its default or renamed variable, and never prints it', () => {
  const p = project([PRIVATE]);
  const r = up(noProvider(), p, { DEV_SETUP_ADDONS_GITHUB_PAT: TOKEN });
  assert.equal(r.code, 0, r.out + r.err);
  assert.doesNotMatch(r.out + r.err, new RegExp(TOKEN));

  editManifest(p, { addonsPatEnvVar: 'MY_ADDONS_PAT' });
  const before = tree(p);
  const rig = noProvider();
  assertStopped(up(rig, p, { DEV_SETUP_ADDONS_GITHUB_PAT: TOKEN }), rig, p, before, 'MY_ADDONS_PAT');
  const ok = up(noProvider(), p, { MY_ADDONS_PAT: TOKEN });
  assert.equal(ok.code, 0, ok.out + ok.err);
});

test('up asks a Secret Provider for the add-ons token by name', () => {
  const p = project([PRIVATE]);
  const before = tree(p);
  const rig = providerRig({});
  const r = up(rig, p);
  assertStopped(r, rig, p, before);
  assert.match(r.doc.hint, /infisical/);
  const held = providerRig({ set: ['DEV_SETUP_ADDONS_GITHUB_PAT'], secretValue: TOKEN });
  const ok = up(held, p);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.doesNotMatch(ok.out + ok.err, new RegExp(TOKEN));
});

test('up asks for no add-ons token without private add-ons, without a lockfile, or once the private entry is gone', () => {
  const locked = project([skillEntry('skills/lint')]);
  assert.equal(up(noProvider(), locked).code, 0);
  assert.doesNotMatch(readDc(locked, 'docker-compose.yml'), /git_pat/);
  assert.equal(up(noProvider(), unlockedProject([PRIVATE])).code, 0);
  const dropped = project([PRIVATE]);
  editManifest(dropped, { addons: [] });
  assert.equal(up(noProvider(), dropped).code, 0);
});

test('the engineering-workflow Preset marks all its ValeriD/skills entries private', () => {
  const r = h(['presets', '--name', 'engineering-workflow']);
  assert.equal(r.code, 0, r.out);
  const own = r.doc.preset.addons.filter((e) => e.source.github === 'ValeriD/skills');
  assert.equal(own.length, 14);
  assert.ok(own.every((e) => e.private === true));
});

test('the devcontainer CLI runs outside the project, whose package.json would make npx refuse', () => {
  const p = dir({ 'package.json': JSON.stringify({ devEngines: { packageManager: { name: 'pnpm', version: '^11.0.0' } } }) });
  const { run, read } = noProvider({ npx: `pwd > "$0.cwd"; echo '{"outcome":"success","containerId":"x"}'` });
  const r = run('up', p);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(realpathSync(read('../bin/npx.cwd').trim()), realpathSync(SCRIPTS));
});

test('status: a recreate is pending when the container was created from other files, and not otherwise', () => {
  const p = project([], ['api.example.com']);
  const compose = readDc(p, 'docker-compose.yml');
  const label = (name) => compose.match(new RegExp(`${name}: (\\S+)`))[1];
  const labels = {
    'dev-setups.created-from': label('dev-setups.created-from'),
    'dev-setups.env-expressions': label('dev-setups.env-expressions'),
    'devcontainer.metadata': JSON.stringify([{ remoteEnv: {} }]),
  };
  const { bin, xdg } = fakeInfisicalRig(join(root, `rig${n++}`), { config: null });
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
[ "$1" = ps ] && printf 'abc\\trunning\\n' && exit 0
[ "$1" = inspect ] && printf '%s\\tsha256:img\\n' '${JSON.stringify(labels)}' && exit 0
[ "$1 $2" = "image inspect" ] && echo '["sha256:layer"]' && exit 0
exit 1
`, { mode: 0o755 });
  const container = () => h(['status', p, '--skip-image-check'], { env: { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: xdg } }).doc.container;

  const current = container();
  assert.deepEqual([current.pendingRecreate, current.reasons, current.unknown], [false, [], []]);
  editManifest(p, { egress: ['new.example.com'] });
  const edited = container();
  assert.equal(edited.pendingRecreate, true);
  assert.match(edited.reasons.join(), /changed since the container was created/);
});
