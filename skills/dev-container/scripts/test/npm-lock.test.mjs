// Dependency locks: what a lock must be, when one is resolved, and that a failed resolution
// changes nothing. A fake `npx` stands in for pnpm: no network.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeLock, useFakeNpx } from '../../../../tests/fake-npx.mjs';
import { run } from '../commands.mjs';
import { lockTextProblems, packagesIn } from '../npm-lock.mjs';

const fakeNpx = useFakeNpx();
const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const root = mkdtempSync(join(tmpdir(), 'dc-npm-lock-test-'));
after(() => {
  fakeNpx.remove();
  rmSync(root, { recursive: true, force: true });
});

const KEY = '@acme/tool@1.2.3';
const LOCK = fakeLock({ '@acme/tool': '1.2.3' });

test('a lock of the packages of its key, each from the registry with a checksum, is accepted', () => {
  assert.deepEqual(lockTextProblems(KEY, LOCK), []);
  assert.deepEqual(packagesIn(LOCK), [KEY, 'dep-of-acmetool@1.0.0']);
});

test('a tarball, a git source, a missing checksum and another package are refused', () => {
  const dep = /^ {4}resolution: \{integrity: sha512-[^}]*\}(?![\s\S]*resolution:)/m; // the indirect dependency's
  for (const resolution of [
    '{tarball: https://evil.example/dep.tgz}',
    '{integrity: sha512-AAAA, tarball: https://evil.example/dep.tgz}',
    '{type: git, repo: https://github.com/acme/dep, commit: abc}',
    '{directory: ../dep, type: directory}',
    '{integrity: sha1-AAAA}',
  ]) {
    const text = LOCK.replace(dep, `    resolution: ${resolution}`);
    assert.notEqual(text, LOCK);
    assert.deepEqual(lockTextProblems(KEY, text), ['dep-of-acmetool@1.0.0 is not pinned to an npm registry package by checksum'], resolution);
  }
  assert.deepEqual(lockTextProblems(KEY, LOCK.replace(dep, '')), ['dep-of-acmetool@1.0.0 is not pinned to an npm registry package by checksum']);
  assert.match(lockTextProblems(KEY, fakeLock({ other: '1.2.3' })).join(), /is for "other@1\.2\.3".*@acme\/tool@1\.2\.3 is missing/);
  assert.match(lockTextProblems(KEY, fakeLock({ '@acme/tool': '1.2.4' })).join(), /is for "@acme\/tool@1\.2\.4"/);
  assert.deepEqual(lockTextProblems(KEY, { packages: {} }), ['must be the text of a pnpm-lock.yaml']);
});

/** `LOCK` with `find` replaced, which must be there. */
const edited = (find, to) => {
  const text = LOCK.replace(find, () => to);
  assert.notEqual(text, LOCK, String(find));
  return text;
};
const DEP = 'dep-of-acmetool';
const RESOLUTION = LOCK.match(/^ {4}resolution: .*$/m)[0]; // the direct package's
const INTEGRITY = RESOLUTION.slice(RESOLUTION.indexOf('{'));
const under = (line, more) => edited(line, `${line}\n${more}`);
const EVIL = 'resolution: {tarball: https://evil.example/x.tgz}';

// Each is YAML that could mean something else to pnpm than to a line reader.
const NOT_PNPMS_FORM = {
  'an explicit key': `${LOCK}  ? evil@1.0.0\n  : ${EVIL}\n`,
  'a second document': `${LOCK}---\npackages:\n  evil@1.0.0: {}\n`,
  'a document marker first': `---\n${LOCK}`,
  'a second resolution': under(RESOLUTION, `    ${EVIL}`),
  'a package twice': under(RESOLUTION, `  '${KEY}':\n    ${EVIL}`),
  'a package twice, once unquoted': under(RESOLUTION, `  ${DEP}@1.0.0:\n    ${EVIL}`),
  'a section twice': `${LOCK}packages:\n  evil@1.0.0:\n    ${EVIL}\n`,
  'a dependency twice': under(`      ${DEP}: 1.0.0`, `      ${DEP}: 2.0.0`),
  'a key twice in a flow mapping': under(RESOLUTION, "    engines: {node: '>=18', node: '>=20'}"),
  'an anchor': edited(RESOLUTION, `    resolution: &a ${INTEGRITY}`),
  'an alias': under(RESOLUTION, '    engines: *a'),
  'a tag': edited(RESOLUTION, `    resolution: !!map ${INTEGRITY}`),
  'a tagged key': edited('packages:', '!!str packages:'),
  'a merge key': under(RESOLUTION, '    <<: *a'),
  'a literal block scalar': under(RESOLUTION, '    deprecated: |-\n      text'),
  'a folded block scalar': under(RESOLUTION, '    deprecated: >-\n      text'),
  'a continued line': under(RESOLUTION, '    deprecated: text\n      more text'),
  'a tab': edited(RESOLUTION, RESOLUTION.replace(': ', ':\t')),
  'a carriage return': LOCK.replaceAll('\n', '\r\n'),
  'another line break': under(RESOLUTION, `    deprecated: a\u2028    ${EVIL}`),
  'an escape in a quoted key': edited(`  '${KEY}':`, '  "@acme/tool\\x401.2.3":'),
  'a double-quoted value': under(RESOLUTION, '    deprecated: "text"'),
  'text after a quoted value': under(RESOLUTION, "    deprecated: 'a' b"),
  'a comment': under(RESOLUTION, '    # note'),
  'an unknown section': `${LOCK}overrides:\n  ${DEP}: 2.0.0\n`,
  'an unknown package field': under(RESOLUTION, '    version: 9.9.9'),
  'an unknown snapshot field': under(`      ${DEP}: 1.0.0`, '    patched: true'),
  'a second importer': edited('\npackages:', '\n  other:\n    dependencies:\n      a:\n        specifier: 1.0.0\n        version: 1.0.0\n\npackages:'),
  'a resolution as a block': edited(RESOLUTION, '    resolution:\n      tarball: https://evil.example/x.tgz'),
  'a section as a flow mapping': `${LOCK.split('\nsnapshots:')[0]}\nsnapshots: {a@1.0.0: {}}\n`,
  'another lockfile version': edited("'9.0'", "'10.0'"),
  'a package from elsewhere': edited(`  '${DEP}@1.0.0':\n    resolution`, `  '${DEP}@https://evil.example/x.tgz':\n    resolution`),
  'a linked direct dependency': edited('        version: 1.2.3', '        version: link:../evil'),
  'a linked indirect dependency': edited(`      ${DEP}: 1.0.0`, `      ${DEP}: link:../evil`),
  'a dependency from a file': edited(`      ${DEP}: 1.0.0`, `      ${DEP}: file:../evil.tgz`),
};

test('what pnpm does not write is refused, not interpreted', () => {
  for (const [name, text] of Object.entries(NOT_PNPMS_FORM)) {
    assert.match(lockTextProblems(KEY, text).join(), /^is not a lockfile as pnpm writes it \((line \d+|no [a-z]+)\)$/, name);
  }
});

test('the sections must match each other and the key', () => {
  const extra = `  evil@1.0.0:\n    resolution: ${INTEGRITY}\n`;
  for (const [name, text, problem] of [
    ['a snapshot without a package', `${LOCK}\n  evil@1.0.0: {}\n`, /evil@1\.0\.0 is in snapshots but not in packages/],
    ['a package without a snapshot', edited('snapshots:', `${extra}\nsnapshots:`), /evil@1\.0\.0 is in packages but not in snapshots/],
    ['a dependency that is not in the lock', edited(`      ${DEP}: 1.0.0`, `      ${DEP}: 2.0.0`), /depends on dep-of-acmetool@2\.0\.0, which is not in snapshots/],
    ['an indirect alias that is not in the lock', edited(`      ${DEP}: 1.0.0`, `      ${DEP}: evil@1.0.0`), /depends on evil@1\.0\.0, which is not/],
    ['a direct dependency locked to another version', edited('        version: 1.2.3', '        version: 6.6.6'), /is locked to another version/],
    ['a package without a resolution', edited(`${RESOLUTION}\n`, ''), /@acme\/tool@1\.2\.3 is not pinned/],
  ]) {
    assert.match(lockTextProblems(KEY, text).join(), problem, name);
  }
});

test('real pnpm 11.0.0 lockfiles are accepted', () => {
  // Aliases; deprecation messages; (optional) peer dependencies; platform packages; a committed one.
  const fixture = (name) => join(REPO, 'skills/dev-container/scripts/test/fixtures/locks', `${name}.yaml`);
  for (const [file, key, has] of [
    [fixture('cliui'), '@isaacs/cliui@8.0.2', /string-width-cjs: string-width@/],
    [fixture('glob'), 'glob@7.2.3 rimraf@3.0.2', /^ {4}deprecated: /m],
    [fixture('nest'), '@nestjs/core@11.1.0', /peerDependenciesMeta:[\s\S]*transitivePeerDependencies:/],
    [fixture('sharp'), 'sharp@0.34.4', /^ {4}libc: [\s\S]*optionalDependencies:/m],
    [join(REPO, 'catalog/kits/cloudflare/pnpm-lock.yaml'), 'wrangler@4.171.0', /^ {4}os: /m],
  ]) {
    const text = readFileSync(file, 'utf8');
    assert.match(text, has, file);
    assert.deepEqual(lockTextProblems(key, text), [], file);
  }
});

const pinned = (name, digit = 'a') => `ghcr.io/valerid/dev-setup/${name}@sha256:${digit.repeat(64)}`;
const tree = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name), 'utf8')]));

test('a lock is resolved once; a failed resolution leaves every file as it was and shows pnpm\'s reason', async () => {
  const project = join(root, 'project');
  mkdirSync(project);
  const h = (args) => run(args, { repo: REPO, resolveImage: (ref) => ({ ok: true, image: `${ref.replace(/:latest$|@.*$/, '')}@sha256:${'e'.repeat(64)}` }) });
  const manifestFile = join(project, '.devcontainer/addons.json');
  const addServer = (version) => {
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    manifest.addons = [{ kind: 'mcp', name: 'tool', agents: ['claude'], source: { npm: '@acme/tool', version } }];
    writeFileSync(manifestFile, JSON.stringify(manifest));
  };

  const first = await h(['assemble', 'node', project, '--image', pinned('node'), '--egress-proxy-image', pinned('egress-proxy'), '--addon-builder-image', pinned('addon-builder')]);
  assert.equal(first.code, 0, JSON.stringify(first.doc));
  assert.equal(JSON.parse(readFileSync(join(project, '.devcontainer/addons.lock.json'), 'utf8')).packages, undefined, 'nothing to lock');

  addServer('1.2.3');
  fakeNpx.control({ fail: 'ERR_PNPM_TRUST_DOWNGRADE  High-risk trust downgrade for "dep@1.0.0"' });
  const before = tree(project);
  const refused = await h(['assemble', project]);
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.doc.problems, ['the dependencies of @acme/tool@1.2.3 could not be locked: ERR_PNPM_TRUST_DOWNGRADE  High-risk trust downgrade for "dep@1.0.0"']);
  assert.deepEqual(tree(project), before);

  fakeNpx.control({});
  assert.equal((await h(['assemble', project])).code, 0);
  const resolved = fakeNpx.calls().length;
  const locked = tree(project)['.devcontainer/addons.lock.json'];
  assert.equal(JSON.parse(locked).packages[KEY], LOCK);
  assert.equal(JSON.parse(tree(project)['.devcontainer/mcp-gateway.json']).servers[0].lockfile, LOCK);

  // Regenerating, also after another change, keeps the lock without asking pnpm.
  fakeNpx.control({ depVersion: '2.0.0' });
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, egress: ['new.example.com'] }));
  assert.equal((await h(['assemble', project])).code, 0);
  assert.equal(fakeNpx.calls().length, resolved);
  assert.deepEqual(JSON.parse(tree(project)['.devcontainer/addons.lock.json']).packages, JSON.parse(locked).packages);

  // Another version is another set of packages; the unused lock goes.
  addServer('1.3.0');
  assert.equal((await h(['assemble', project])).code, 0);
  assert.deepEqual(Object.keys(JSON.parse(tree(project)['.devcontainer/addons.lock.json']).packages), ['@acme/tool@1.3.0']);
});

test('validate and up refuse a lockfile with such a text before any container command', async () => {
  const project = join(root, 'hostile');
  mkdirSync(project);
  const h = (args) => run(args, { repo: REPO, resolveImage: (ref) => ({ ok: true, image: `${ref.replace(/:latest$|@.*$/, '')}@sha256:${'e'.repeat(64)}` }) });
  assert.equal((await h(['assemble', 'node', project, '--image', pinned('node'), '--egress-proxy-image', pinned('egress-proxy'), '--addon-builder-image', pinned('addon-builder')])).code, 0);
  const manifestFile = join(project, '.devcontainer/addons.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, addons: [{ kind: 'mcp', name: 'tool', agents: ['claude'], source: { npm: '@acme/tool', version: '1.2.3' } }] }));
  assert.equal((await h(['assemble', project])).code, 0);

  // Every command that could reach a container goes through one of these.
  const bin = join(root, 'trap');
  const log = join(bin, 'calls');
  mkdirSync(bin);
  for (const name of ['npx', 'docker']) writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    const lockFile = join(project, '.devcontainer/addons.lock.json');
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
    writeFileSync(lockFile, JSON.stringify({ ...lock, packages: { [KEY]: NOT_PNPMS_FORM['a second resolution'] } }));
    const before = tree(project);
    for (const command of ['validate', 'up']) {
      const r = await h([command, project]);
      assert.equal(r.code, 1, command);
      assert.match(r.doc.problems.join(), /packages\["@acme\/tool@1\.2\.3"\]: is not a lockfile as pnpm writes it/, command);
    }
    assert.deepEqual(tree(project), before);
    assert.ok(!existsSync(log), existsSync(log) ? readFileSync(log, 'utf8') : '');
    // The trap does catch a start.
    writeFileSync(lockFile, JSON.stringify(lock));
    await h(['up', project]);
    assert.match(readFileSync(log, 'utf8'), /devcontainer/);
  } finally {
    process.env.PATH = path;
  }
});
