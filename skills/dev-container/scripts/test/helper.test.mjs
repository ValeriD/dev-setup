// dev-container skill helper: integration tests through its CLI, in temp dirs
// with a temp HOME. No network, no Docker (the container path is covered by
// tests/dev-container-skill.test.mjs).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makePinnedKitsDir } from '../../../../tests/kit-fixtures.mjs';
import { fakeInfisicalRig } from '../../../../tests/provider-fixtures.mjs';

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILL = dirname(SCRIPTS);
const REPO = dirname(dirname(SKILL));
const HELPER = join(SCRIPTS, 'dev-container.mjs');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@${DIGEST}`;
const BUILDER_IMAGE = `ghcr.io/valerid/dev-setup/addon-builder@${DIGEST}`;
const ASSEMBLE_IMGS = ['--egress-proxy-image', PROXY_IMAGE, '--addon-builder-image', BUILDER_IMAGE];
const root = mkdtempSync(join(tmpdir(), 'dc-helper-test-'));
const home = join(root, 'home');
const pinnedKits = makePinnedKitsDir(REPO);

before(() => mkdirSync(home));
after(() => {
  rmSync(pinnedKits, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** Run the helper (optionally through another path) with the temp HOME. */
function h(args, { via = HELPER, env = {} } = {}) {
  const r = spawnSync('node', [via, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', DEV_SETUP_KITS_DIR: pinnedKits, ...env },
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
    [{ '.devcontainer/devcontainer.json': `{ "image": "${IMAGE}" }` }, /Extension Manifest\) is missing/],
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

/** A rendered project whose manifest holds the given entries and egress. */
function project(addons, egress, secrets) {
  const p = dir();
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 0);
  const file = join(p, '.devcontainer/addons.json');
  const mf = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...mf, addons, ...(egress ? { egress } : {}), ...(secrets ? { secrets } : {}) }, null, 2));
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

test('validate passes a named secret with a ${localEnv:} remoteEnv entry and preserves existing remoteEnv keys', () => {
  const p = project([stdioMcp('search', ['FOO']), { ...remoteMcp('docs', 'docs.example.com'), bearerTokenEnv: 'DOCS_TOKEN' }]);
  const text = addRemoteEnv(p, ['"FOO": "${localEnv:FOO}"', '"DOCS_TOKEN": "${localEnv:MY_DOCS_TOKEN}"']);
  assert.doesNotMatch(text, /GIT_AUTHOR_NAME/, 'git identity is no longer a remoteEnv line');
  const r = h(['validate', p]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.secrets, [
    { name: 'FOO', neededBy: ['addons[0] (mcp "search")'], hostEnv: 'FOO' },
    { name: 'DOCS_TOKEN', neededBy: ['addons[1] (mcp-remote "docs")'], hostEnv: 'MY_DOCS_TOKEN' },
  ]);
});

test('validate flags a named secret without a remoteEnv entry, or with a value instead of a host reference, never printing the value', () => {
  const missing = h(['validate', project([stdioMcp('search', ['FOO'])])]);
  assert.equal(missing.code, 1);
  assert.match(missing.doc.problems.join(), /secret FOO \(named by addons\[0\] \(mcp "search"\)\) has no remoteEnv entry; add "FOO": "\$\{localEnv:FOO\}"/);
  assert.deepEqual(missing.doc.secrets, [{ name: 'FOO', neededBy: ['addons[0] (mcp "search")'], hostEnv: null }]);

  for (const value of ['s3cr3t-value', '${localEnv:FOO:s3cr3t-value}', '${containerEnv:FOO}']) {
    const p = project([stdioMcp('search', ['FOO'])]);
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

test('validate requires a remoteEnv host reference for a container-wide secret too, never printing the value', () => {
  const missing = h(['validate', project([], undefined, ['WIDE_TOKEN'])]);
  assert.equal(missing.code, 1);
  assert.match(missing.doc.problems.join(), /secret WIDE_TOKEN \(named by the top-level "secrets" \(container-wide\)\) has no remoteEnv entry; add "WIDE_TOKEN": "\$\{localEnv:WIDE_TOKEN\}"/);
  assert.deepEqual(missing.doc.secrets, [{ name: 'WIDE_TOKEN', neededBy: ['container-wide'], hostEnv: null }]);

  for (const value of ['s3cr3t-value', '${localEnv:WIDE_TOKEN:s3cr3t-value}']) {
    const p = project([], undefined, ['WIDE_TOKEN']);
    addRemoteEnv(p, [`"WIDE_TOKEN": ${JSON.stringify(value)}`]);
    const r = h(['validate', p]);
    assert.equal(r.code, 1, value);
    assert.match(r.doc.problems.join(), /remoteEnv WIDE_TOKEN must be a host reference/);
    assert.doesNotMatch(r.out + r.err, /s3cr3t/, 'a value is never echoed');
  }

  const ok = project([], undefined, ['WIDE_TOKEN']);
  addRemoteEnv(ok, ['"WIDE_TOKEN": "${localEnv:WIDE_TOKEN}"']);
  const r = h(['validate', ok]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.doc.secrets, [{ name: 'WIDE_TOKEN', neededBy: ['container-wide'], hostEnv: 'WIDE_TOKEN' }]);

  assert.match(h(['validate', project([], undefined, ['lower'])]).doc.problems.join(), /secrets\/0 must match pattern/);
});

test('a name both an MCP entry and the top level declare validates and is listed once with both declarers', () => {
  const p = project([{ ...remoteMcp('docs', 'docs.example.com'), bearerTokenEnv: 'DOCS_TOKEN' }], undefined, ['DOCS_TOKEN']);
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
  const after = h(['validate', p]);
  assert.equal(after.code, 0, after.out);
  assert.deepEqual(after.doc.presets, { api: 1 });
  assert.deepEqual(after.doc.egress, ['docs.example.com'], 'the top-level egress is the project\'s own and stays');
  assert.match(c.h(['plan-remove-preset', p, 'web-app']).doc.error, /no entry .* is tagged/);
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
function providerRig(opts) {
  const { bin, rec, xdg, env } = fakeInfisicalRig(join(root, `rig${n++}`), opts);
  writeFileSync(join(bin, 'npx'), `#!/bin/sh
echo "$@" >> "${rec}/npx.args"
env | cut -d= -f1 >> "${rec}/npx.names"
echo "$FAKE_SECRET_MARKER" >> "${rec}/npx.marker"
echo '{"outcome":"success","containerId":"x"}'
`, { mode: 0o755 });
  const run = (...args) => h(args, { env: { ...env, FAKE_SECRET_MARKER: 'from-host' } });
  const read = (f) => (existsSync(join(rec, f)) ? readFileSync(join(rec, f), 'utf8') : '');
  return { run, read, xdg };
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
