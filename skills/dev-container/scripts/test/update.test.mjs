// `update` through run(): temp projects and a temp dev-setups checkout, fake registry results.
// No network, no containers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../commands.mjs';
import { addCloudflareMcpFixture } from '../../../../tests/kit-fixtures.mjs';
import { useFakeNpx } from '../../../../tests/fake-npx.mjs';

const fakeNpx = useFakeNpx();
after(() => fakeNpx.remove());

const REPO = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const root = mkdtempSync(join(tmpdir(), 'dc-update-'));
after(() => rmSync(root, { recursive: true, force: true }));

const pinned = (ref, digit) => `${ref.replace(/:latest$/, '')}@sha256:${digit.repeat(64)}`;
const NODE = 'ghcr.io/valerid/dev-setup/node';
const edit = (file, fn) => {
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  fn(doc);
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
};
const tree = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name), 'utf8')]));

/** A registry whose images all have the digest `digit`; `fail` names the ones that do not verify. */
const registry = (digit, { fail, newer = true } = {}) => ({
  resolveImage: (ref) => (fail && ref.includes(fail) ? { ok: false, error: 'has no valid SLSA provenance attestation' } : { ok: true, image: pinned(ref, digit) }),
  verifyImage: ([toolchain], { current }) => {
    if (fail === 'node') return { doc: { ok: false, failed: 'signature', error: 'no valid signature', image: pinned(NODE, digit) } };
    const image = pinned(NODE, digit);
    return { doc: { ok: true, image, revision: 'r2', toolchain, upToDate: current === image, changes: { newer, versions: [{ name: 'pnpm', from: '11.0.0', to: '11.1.0' }], log: [{ sha: 'abc1234', subject: 'x' }] } } };
  },
});

let n = 0;
/** A project assembled from its own copy of the catalogue, with every image at digest 1. */
async function setup({ kits = 'cloudflare,playwright' } = {}) {
  const repo = join(root, `repo${n}`);
  for (const p of ['core/base/addons.json', 'core/images.json', 'catalog']) cpSync(join(REPO, p), join(repo, p), { recursive: true });
  addCloudflareMcpFixture(join(repo, 'catalog/kits'));
  const project = join(root, `p${n++}`);
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, '.git/config'), '[remote "origin"]\n\turl = https://github.com/acme/web.git\n');
  const h = (args, reg) => run(args, { repo, ...reg });
  const first = await h(['assemble', 'node', project, '--image', pinned(NODE, '1'), '--kits', kits], registry('1'));
  assert.equal(first.code, 0, JSON.stringify(first.doc));
  return { repo, project, h, kit: (name) => join(repo, 'catalog/kits', name, 'kit.json') };
}

/** Newer definitions in the checkout: Base egress, and a Kit's egress, Secret, add-ons, sidecar and param default. */
function moveCheckout({ repo, kit }) {
  edit(join(repo, 'core/base/addons.json'), (m) => { m.egress = [...m.egress.filter((d) => d !== 'default.exp-tas.com'), 'new.base.example']; });
  edit(kit('cloudflare'), (k) => {
    k.version = '9.9.9';
    k.image = k.image.replace(/:[^:]+$/, ':9.9.9');
    k.egress = ['new.kit.example'];
    k.secrets.push({ name: 'SECOND_TOKEN', routeId: 'second', upstream: 'https://second.example', auth: { type: 'bearer' } });
    k.addons = k.addons.map((e) => (e.source.version ? { ...e, source: { ...e.source, version: '9.9.9' } } : e));
  });
  edit(kit('playwright'), (k) => {
    k.params.version.default = '1.64.0';
    k.versionSidecar.unlessMinorOf = '1.64.0';
    k.sidecar.build.npm.playwright = '1.64.0';
  });
}

test('the preview writes nothing and names every image and definition change; applying it writes exactly that', async () => {
  const s = await setup();
  moveCheckout(s);
  const before = tree(s.project);
  const { doc, code } = await s.h(['update', s.project], registry('2'));
  assert.equal(code, 0, JSON.stringify(doc));
  assert.deepEqual(tree(s.project), before);

  assert.equal(doc.applied, false);
  assert.equal(doc.apply, `update ${s.project} --apply ${doc.id}`);
  assert.deepEqual([doc.toolchain.from, doc.toolchain.to], [pinned(NODE, '1'), pinned(NODE, '2')]);
  assert.deepEqual(doc.toolchain.versions, [{ name: 'pnpm', from: '11.0.0', to: '11.1.0' }]);
  const { changes } = doc;
  assert.deepEqual(changes.images.map((i) => i.name), ['toolchain', 'egressProxy', 'addonBuilder', 'mcpGateway', 'Kit claude', 'Kit codex', 'Kit cloudflare', 'Kit playwright']);
  assert.equal(changes.images.find((i) => i.name === 'Kit cloudflare').version.to, '9.9.9');
  assert.deepEqual(changes.egress, { added: ['new.base.example', 'new.kit.example'], removed: ['default.exp-tas.com'] });
  assert.deepEqual(changes.secrets, { added: ['SECOND_TOKEN'], removed: [] });
  assert.deepEqual(changes.sidecars.changed.map((c) => [c.service, c.fields]), [['playwright', ['build']]]);
  assert.match(changes.sidecars.changed[0].to, /playwright@1\.64\.0$/);
  assert.ok(changes.addons.changed.some((c) => c.to.source.version === '9.9.9' && c.from.source.version !== '9.9.9'));
  assert.deepEqual(changes.params, [{ kit: 'playwright', name: 'version', from: '1.63.0', to: '1.64.0' }]);
  assert.deepEqual(changes.definitions.map((d) => d.name), ['Base', 'Kit cloudflare', 'Kit playwright']);
  assert.ok(doc.files.includes('.devcontainer/addons.lock.json') && doc.files.includes('.devcontainer/Dockerfile'));

  const applied = await s.h(['update', s.project, '--apply', doc.id], registry('2'));
  assert.equal(applied.code, 0, JSON.stringify(applied.doc));
  assert.equal(applied.doc.applied, true);
  const now = tree(s.project);
  assert.deepEqual(Object.keys(now).filter((f) => now[f] !== before[f]).sort(), [...doc.files].sort(), 'what was announced, and nothing else');
  assert.match(now['.devcontainer/Dockerfile'], new RegExp(`^FROM ${pinned(NODE, '2')}$`, 'm'));
  assert.equal(JSON.parse(now['.devcontainer/addons.lock.json']).images.toolchain, pinned(NODE, '2'));
  assert.equal(now['.devcontainer/addons.json'], before['.devcontainer/addons.json']);
  assert.equal((await s.h(['validate', s.project])).code, 0);

  const again = await s.h(['update', s.project], registry('2'));
  assert.equal(again.doc.upToDate, true);
  assert.equal(again.doc.id, undefined);
});

test('a tag, a definition or a project file that moved after the preview is refused, with the new preview', async () => {
  const s = await setup({ kits: 'claude' });
  const { id } = (await s.h(['update', s.project], registry('2'))).doc;
  const before = tree(s.project);
  const refused = async (reg) => {
    const r = await s.h(['update', s.project, '--apply', id], reg);
    assert.equal(r.code, 1, JSON.stringify(r.doc));
    assert.match(r.doc.error, /no longer what preview/);
    assert.notEqual(r.doc.id, id);
    return r.doc;
  };
  const moved = await refused(registry('3'));
  assert.equal(moved.changes.images[0].to, pinned(NODE, '3'));
  assert.deepEqual(tree(s.project), before);

  // One Kit tag alone.
  const two = registry('2');
  await refused({ ...two, resolveImage: (ref) => (ref.includes('kits/') ? { ok: true, image: pinned(ref, '4') } : two.resolveImage(ref)) });
  edit(join(s.repo, 'core/base/addons.json'), (m) => m.egress.push('late.example'));
  assert.deepEqual((await refused(two)).changes.egress.added, ['late.example']);
  assert.deepEqual(tree(s.project), before);
  await refused(two);

  // A hand edit made in between would be overwritten unseen.
  const next = (await s.h(['update', s.project], two)).doc;
  writeFileSync(join(s.project, '.devcontainer/Dockerfile'), `${before['.devcontainer/Dockerfile']}RUN true\n`);
  const r = await s.h(['update', s.project, '--apply', next.id], two);
  assert.equal(r.doc.ok, false);
  assert.match(r.doc.warnings.join(), /edited by hand, and overwritten by this update: \.devcontainer\/Dockerfile/);
  assert.match(readFileSync(join(s.project, '.devcontainer/Dockerfile'), 'utf8'), /RUN true/);
});

test('any image that does not verify leaves every file as it was, in the preview and when applying', async () => {
  const s = await setup();
  const { id } = (await s.h(['update', s.project], registry('2'))).doc;
  const before = tree(s.project);
  for (const fail of ['node', 'egress-proxy', 'addon-builder', 'mcp-gateway', 'kits/claude', 'kits/playwright']) {
    for (const args of [[], ['--apply', id]]) {
      const r = await s.h(['update', s.project, ...args], registry('2', { fail }));
      assert.equal(r.code, 1, fail);
      assert.match(JSON.stringify(r.doc), fail === 'node' ? /"failed":"signature"/ : /provenance attestation/);
      assert.deepEqual(tree(s.project), before, fail);
    }
  }
  const older = await s.h(['update', s.project], registry('2', { newer: false }));
  assert.equal(older.code, 1);
  assert.match(older.doc.error, /older than the one/);
});

test('the real checks run: a fake docker whose signature or provenance check fails stops the update', async () => {
  const s = await setup({ kits: 'claude' });
  const before = tree(s.project);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const digest = `sha256:${'5'.repeat(64)}`;
  const saved = process.env.PATH;
  try {
    process.env.PATH = `${bin}${delimiter}${saved}`;
    for (const [failed, cosign] of [
      ['signature', 'exit 1'],
      ['provenance', `[ "$6" = verify ] && echo '[{"critical":{"image":{"docker-manifest-digest":"${digest}"}}}]' && exit 0; exit 1`],
    ]) {
      writeFileSync(join(bin, 'docker'), `#!/bin/sh
case "$1" in
  buildx) echo '{"digest":"${digest}"}' ;;
  image) exit 0 ;;
  run) ${cosign} ;;
esac
`, { mode: 0o755 });
      const r = await s.h(['update', s.project], {});
      assert.equal(r.code, 1);
      assert.equal(r.doc.failed, failed, JSON.stringify(r.doc));
      assert.deepEqual(tree(s.project), before);
    }
  } finally {
    process.env.PATH = saved;
  }
});

test('a Kit the catalog dropped keeps its locked definition and image, and the rest is updated', async () => {
  const s = await setup();
  rmSync(join(s.repo, 'catalog/kits/cloudflare'), { recursive: true });
  const lock = () => JSON.parse(readFileSync(join(s.project, '.devcontainer/addons.lock.json'), 'utf8'));
  const was = lock().kits.cloudflare;
  const { doc } = await s.h(['update', s.project], registry('2'));
  assert.match(doc.warnings.join(), /Kit "cloudflare" is no longer in the catalog: it keeps/);
  assert.ok(!doc.changes.images.some((i) => i.name === 'Kit cloudflare'));
  assert.equal((await s.h(['update', s.project, '--apply', doc.id], registry('2'))).code, 0);
  assert.deepEqual(lock().kits.cloudflare, was);
  assert.equal(lock().images.toolchain, pinned(NODE, '2'));
});

test('update refuses a project whose inputs changed since the last assemble, or that has no lockfile', async () => {
  const s = await setup({ kits: 'claude' });
  edit(join(s.project, '.devcontainer/addons.json'), (m) => { m.egress = ['mine.example']; });
  const before = tree(s.project);
  const stale = await s.h(['update', s.project], registry('2'));
  assert.equal(stale.code, 1);
  assert.ok(stale.doc.problems.join().includes(`run "assemble ${s.project}" first`));
  assert.deepEqual(tree(s.project), before);
  rmSync(join(s.project, '.devcontainer/addons.lock.json'));
  assert.ok((await s.h(['update', s.project], registry('2'))).doc.problems.join().includes(`run "migrate ${s.project}"`));
});

test('update resolves the dependency locks again and names the indirect packages that changed', async () => {
  const s = await setup();
  fakeNpx.control({ depVersion: '2.0.0' });
  try {
    const { doc } = await s.h(['update', s.project], registry('1'));
    assert.deepEqual(doc.changes.images, []);
    assert.deepEqual(doc.changes.packages, {
      added: ['dep-of-fixture-cloudflare-mcp@2.0.0', 'dep-of-playwright@2.0.0'],
      removed: ['dep-of-fixture-cloudflare-mcp@1.0.0', 'dep-of-playwright@1.0.0'],
    });
    assert.ok(doc.files.includes('.devcontainer/sidecar-playwright.pnpm-lock.yaml') && doc.files.includes('.devcontainer/mcp-gateway.json'), doc.files.join());
    assert.equal((await s.h(['update', s.project, '--apply', doc.id], registry('1'))).code, 0);
    assert.match(readFileSync(join(s.project, '.devcontainer/sidecar-playwright.pnpm-lock.yaml'), 'utf8'), /dep-of-playwright@2\.0\.0/);
  } finally {
    fakeNpx.control({});
  }
});

/** Edits the lockfile of a project as an earlier dev-setups could have written it. */
async function refusedByTodaysRules(s, fn) {
  edit(join(s.project, '.devcontainer/addons.lock.json'), fn);
  const before = tree(s.project);
  for (const args of [['validate', s.project], ['up', s.project], ['assemble', s.project]]) {
    const r = await s.h(args, registry('2'));
    assert.equal(r.code, 1, args[0]);
    assert.ok(r.doc.problems.join('\n').includes(`run "update ${s.project}"`), `${args[0]}: ${r.doc.problems.join('\n')}`);
  }
  assert.deepEqual(tree(s.project), before);
  return before;
}

test('a locked definition that today\'s rules refuse stops up and validate, which name update; update replaces it', async () => {
  const s = await setup();
  const before = await refusedByTodaysRules(s, (lock) => { lock.kits.claude.retiredField = true; });
  const { doc, code } = await s.h(['update', s.project], registry('2'));
  assert.equal(code, 0, JSON.stringify(doc));
  assert.deepEqual(tree(s.project), before);
  assert.deepEqual(doc.changes.definitions, [{ name: 'Kit claude', fields: ['retiredField'] }]);
  assert.deepEqual(doc.changes.egress, { added: [], removed: [] }, 'it still renders, so everything is compared');
  assert.equal((await s.h(['update', s.project, '--apply', doc.id], registry('2'))).code, 0);
  assert.equal((await s.h(['validate', s.project])).code, 0);
});

test('when the old definitions no longer render, update previews images and definitions and says what it could not compare', async () => {
  const s = await setup();
  await refusedByTodaysRules(s, (lock) => { lock.base = { addons: 'gone' }; });
  const { doc, code } = await s.h(['update', s.project], registry('2'));
  assert.equal(code, 0, JSON.stringify(doc));
  assert.deepEqual(Object.keys(doc.changes), ['images', 'packages', 'definitions']);
  assert.ok(doc.changes.images.length && doc.changes.definitions.some((d) => d.name === 'Base'));
  assert.match(doc.warnings.join(), /egress, Secrets, sidecars and add-ons could not be compared/);
  assert.equal((await s.h(['update', s.project, '--apply', doc.id], registry('2'))).code, 0);
  assert.equal((await s.h(['validate', s.project])).code, 0);
});

test('an outdated lockfile with changed inputs says to undo the change first; its structure and pins stay checked', async () => {
  const s = await setup({ kits: 'claude' });
  const lockFile = join(s.project, '.devcontainer/addons.lock.json');
  edit(lockFile, (lock) => { lock.kits.claude.retiredField = true; });
  edit(join(s.project, '.devcontainer/addons.json'), (m) => { m.egress = ['mine.example']; });
  assert.match((await s.h(['update', s.project], registry('2'))).doc.problems.join(), /undo that change, run "update /);
  edit(lockFile, (lock) => { lock.images.toolchain = `${NODE}:latest`; });
  const r = await s.h(['update', s.project], registry('2'));
  assert.match(r.doc.problems.join(), /images\.toolchain must be digest-pinned/);
});

test('update.md describes the preview and no "image" key in devcontainer.json', () => {
  const text = readFileSync(join(REPO, 'skills/dev-container/references/update.md'), 'utf8');
  assert.doesNotMatch(text, /"image"/);
  assert.match(text, /`H update <dir>`/);
  assert.match(text, /`H update <dir> --apply <id>`/);
  assert.ok(existsSync(join(REPO, 'skills/dev-container/references/migrate.md')));
});
