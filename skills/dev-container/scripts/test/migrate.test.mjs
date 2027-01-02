// `migrate` through run(), on projects written by the assembler at 257bdf6
// (fixtures/older-projects.json: file name -> lines). `shop` has every setting a project could
// then have, its remoteEnv lines added as the skill then said; `plain` was assembled with no
// options. No network, no containers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../commands.mjs';
import { useFakeNpx } from '../../../../tests/fake-npx.mjs';

const fakeNpx = useFakeNpx();
after(() => fakeNpx.remove());

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../../..');
const OLD = JSON.parse(readFileSync(join(HERE, 'fixtures/older-projects.json'), 'utf8'));
const root = mkdtempSync(join(tmpdir(), 'dc-migrate-'));
after(() => rmSync(root, { recursive: true, force: true }));

const digest = (digit) => `sha256:${digit.repeat(64)}`;
let n = 0;
/** An older project; `edits`: file -> text => text, `files`: more project files. */
function older(name, { edits = {}, files = {} } = {}) {
  const p = join(root, `p${n++}`);
  const write = (file, text) => {
    mkdirSync(dirname(join(p, file)), { recursive: true });
    writeFileSync(join(p, file), text);
  };
  for (const [file, lines] of Object.entries(OLD[name])) {
    const text = `${lines.join('\n')}\n`;
    const next = edits[file]?.(text) ?? text;
    if (edits[file]) assert.notEqual(next, text, `the edit of ${file} applies`);
    write(`.devcontainer/${file}`, next);
  }
  for (const [file, text] of Object.entries(files)) write(file, text);
  return p;
}
const origin = (slug) => ({ '.git/config': `[remote "origin"]\n\turl = git@github.com:${slug}.git\n` });
const tree = (p) => Object.fromEntries(readdirSync(p, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => [join(e.parentPath, e.name).slice(p.length + 1), readFileSync(join(e.parentPath, e.name), 'utf8')]));
const json = (p, file) => JSON.parse(readFileSync(join(p, '.devcontainer', file), 'utf8'));

function migrate(p, { apply, digit = 'e', fail = false } = {}) {
  const asked = [];
  const resolveImage = (ref) => {
    asked.push(ref);
    return fail ? { ok: false, error: 'no valid signature' } : { ok: true, image: `${ref.replace(/:latest$/, '')}@${digest(digit)}` };
  };
  return run(['migrate', p, ...(apply ? ['--apply', apply] : [])], { repo: REPO, resolveImage }).then((r) => ({ ...r, asked }));
}
async function migrated(p) {
  const { doc } = await migrate(p);
  const r = await migrate(p, { apply: doc.id });
  assert.equal(r.code, 0, JSON.stringify(r.doc));
  return doc;
}

test('the preview recovers every setting, writes nothing, and applying it gives a valid locked project', async () => {
  const p = older('shop');
  const before = tree(p);
  const { doc, code, asked } = await migrate(p);
  assert.equal(code, 0, JSON.stringify(doc));
  assert.deepEqual(tree(p), before);
  assert.equal(doc.apply, `migrate ${p} --apply ${doc.id}`);

  const old = json(p, 'addons.json');
  assert.deepEqual(doc.addonsJson, {
    ...old,
    toolchain: 'node',
    kits: [{ name: 'cloudflare' }, { name: 'playwright', params: { version: '1.55.1' } }],
    githubRepo: 'acme/web-shop',
    patEnvVar: 'ACME_GITHUB_PAT',
    hostEnv: { ERRORS_TOKEN: 'ACME_ERRORS_TOKEN' },
  });
  // Every digest is kept but the MCP Gateway's, whose old image refuses the dependency locks; it
  // is resolved, as is the image the old Playwright Kit did not have.
  const digits = { toolchain: 'a', egressProxy: 'b', mcpGateway: 'e', addonBuilder: 'd', 'Kit claude': '1', 'Kit codex': '2', 'Kit cloudflare': '3', 'Kit playwright': 'e' };
  assert.deepEqual(Object.fromEntries(doc.images.map((i) => [i.name, i.image.split('@')[1]])), Object.fromEntries(Object.entries(digits).map(([k, d]) => [k, digest(d)])));
  assert.deepEqual(doc.images.filter((i) => !i.kept).map((i) => i.name), ['mcpGateway', 'Kit playwright']);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /kits\/playwright:/);
  assert.match(asked[1], /mcp-gateway:/);
  const gateway = doc.changes.images.find((i) => i.name === 'mcpGateway');
  assert.deepEqual([gateway.from.split('@')[1], gateway.to.split('@')[1]], [digest('c'), digest('e')]);
  assert.deepEqual(doc.changes.packages, { added: [], removed: [] }, 'what the old containers installed is not known');
  assert.match(doc.images.find((i) => i.name === 'Kit claude').image, /kits\/claude:2\.1\.310@/, 'not the version of the checkout');

  // What today's definitions change is shown, and nothing else is lost.
  assert.deepEqual(doc.notCarriedOver, []);
  assert.deepEqual(doc.changes.addons.removed.map((e) => e.name), ['cloudflare', 'playwright']);
  assert.deepEqual(doc.changes.sidecars.added.map((s) => s.service), ['playwright-project']);
  assert.equal(doc.changes.sidecars.changed[0].from, 'mcr.microsoft.com/playwright:v1.55.1-noble');
  assert.deepEqual(doc.changes.secrets, { added: [], removed: [] });
  assert.equal(doc.addonsPatEnvVar, 'DEV_SETUP_ADDONS_GITHUB_PAT');
  assert.match(doc.warnings.join(), /ACME_GITHUB_PAT, held both GitHub tokens.*DEV_SETUP_ADDONS_GITHUB_PAT, which must be set before the next "up"/);

  const applied = await migrate(p, { apply: doc.id });
  assert.equal(applied.code, 0, JSON.stringify(applied.doc));
  assert.equal(applied.doc.applied, true);
  const now = tree(p);
  assert.deepEqual(Object.keys(now).filter((f) => now[f] !== before[f]).sort(), [...doc.files].sort());
  assert.deepEqual(json(p, 'addons.json'), doc.addonsJson);
  const lock = json(p, 'addons.lock.json');
  assert.deepEqual(Object.keys(lock.packages), ['acme-tracker-mcp@1.2.3', 'playwright@1.55.1', 'playwright@1.63.0']);
  assert.deepEqual(json(p, 'mcp-gateway.json').servers.map((s) => [s.name, s.lockfile]), [['tracker', lock.packages['acme-tracker-mcp@1.2.3']]]);
  assert.equal(lock.images.toolchain, `ghcr.io/valerid/dev-setup/node@${digest('a')}`);
  assert.equal(lock.kits.claude.image, `ghcr.io/valerid/dev-setup/kits/claude:2.1.310@${digest('1')}`);
  assert.deepEqual(json(p, 'devcontainer.json').remoteEnv, { DEPLOY_KEY: '${localEnv:DEPLOY_KEY}', ERRORS_TOKEN: '${localEnv:ACME_ERRORS_TOKEN}', TRACKER_TOKEN: '${localEnv:TRACKER_TOKEN}' });
  const v = await run(['validate', p], { repo: REPO });
  assert.equal(v.code, 0, JSON.stringify(v.doc.problems));
  const again = await migrate(p);
  assert.match(again.doc.problems.join(), /already has a lockfile; "update /);
});

test('with a newer Kit in the checkout, the old image stays and the lockfile can be read again', async () => {
  const p = older('plain', { edits: { Dockerfile: (t) => t.replaceAll('claude:2.1.310@', 'claude:2.1.200@') } });
  const doc = await migrated(p);
  assert.ok(doc.images.every((i) => i.kept));
  const { version, image } = json(p, 'addons.lock.json').kits.claude;
  assert.deepEqual([version, image], ['2.1.200', `ghcr.io/valerid/dev-setup/kits/claude:2.1.200@${digest('1')}`]);
  assert.equal((await run(['validate', p], { repo: REPO })).code, 0);
});

test('the placeholder repository is not carried over, and what the project itself says is not recorded', async () => {
  const alone = await migrated(older('plain'));
  assert.deepEqual(Object.keys(alone.addonsJson), ['$schema', 'toolchain', 'addons']);
  assert.match(alone.warnings.join(), /placeholder owner\/repo.*no GitHub origin/);
  assert.deepEqual(alone.notCarriedOver, []);

  const p = older('plain', { files: origin('acme/site') });
  const { doc } = await migrate(p);
  assert.equal(doc.addonsJson.githubRepo, undefined);
  assert.equal(doc.githubRepo, 'acme/site');
  assert.equal((await migrate(p, { apply: doc.id })).code, 0);
  assert.doesNotMatch(JSON.stringify(tree(p)), /owner\/repo/);

  const shop = await migrate(older('shop', { files: { ...origin('acme/web-shop'), 'package.json': '{"devDependencies":{"@playwright/test":"1.55.1"}}' } }));
  assert.equal(shop.doc.addonsJson.githubRepo, undefined, 'the origin gives it');
  assert.deepEqual(shop.doc.addonsJson.kits, [{ name: 'cloudflare' }, { name: 'playwright' }], 'package.json gives the version');
});

test('hand edits are listed by name and place, never by value', async () => {
  const p = older('shop', {
    edits: {
      'docker-compose.yml': (t) => t
        .replace('services:\n', 'x-note: s3cret-a\nservices:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: s3cret-b\n')
        .replace('    read_only: true\n', '')
        .replace('    mem_limit: 8g\n', '    mem_limit: 16g # s3cret-c\n    ports:\n      - "127.0.0.1:5173:5173"\n    cap_add: [NET_ADMIN]\n')
        .replace('      GIT_AUTHOR_NAME:', '      API_KEY: s3cret-d\n      GIT_AUTHOR_NAME:')
        .replace('      - codex-login:/home/node/.codex\n', '      - codex-login:/home/node/.codex\n      - ~/.s3cret-e:/home/node/.aws:ro\n      - type: bind\n        source: /s3cret-f\n'),
      'devcontainer.json': (t) => t
        .replace('"remoteEnv": {', `"features": { "ghcr.io/devcontainers/features/go:1": { "version": "s3cret-g" } },
  // s3cret-h
  "customizations": { "vscode": { "extensions": ["acme.linter"], "settings": { "acme.token": "s3cret-i" } } },
  "postCreateCommand": "s3cret-j",
  "remoteEnv": {
    "LITERAL": "s3cret-k", "WITH_DEFAULT": "\${localEnv:WITH_DEFAULT:s3cret-l}", "lower": "\${localEnv:lower}",
    "GH_TOKEN": "\${localEnv:ACME_GITHUB_PAT}", "CLOUDFLARE_API_TOKEN": "\${localEnv:CLOUDFLARE_API_TOKEN}",`),
      Dockerfile: (t) => t.replace('USER node\n', 'RUN echo s3cret-m\nUSER node\n'),
      'egress-proxy.json': (t) => t.replace('"api.shop.example"', '"api.shop.example",\n    "by-hand.example"'),
      'mcp-gateway.json': (t) => t.replace('"servers": [', '"servers": [\n    { "name": "own", "source": { "npm": "s3cret-n", "version": "1.0.0" } },'),
    },
    files: { '.devcontainer/docker-compose.override.yml': 'services: {}\n', '.devcontainer/features/own/install.sh': 'echo\n' },
  });
  const { doc, code } = await migrate(p);
  assert.equal(code, 0, JSON.stringify(doc));
  assert.doesNotMatch(JSON.stringify(doc), /s3cret/);
  const found = doc.notCarriedOver.map((d) => `${d.was} ${d.file.replace('.devcontainer/', '')} ${d.at}${d.name ? ` = ${d.name}` : ''}`);
  for (const want of [
    'added docker-compose.yml x-note',
    'added docker-compose.yml services.db',
    'changed docker-compose.yml services.dev.mem_limit',
    'added docker-compose.yml comment',
    'added docker-compose.yml services.dev.ports',
    'added docker-compose.yml services.dev.cap_add',
    'added docker-compose.yml services.dev.environment.API_KEY',
    'added docker-compose.yml services.dev.volumes.[] = /home/node/.aws',
    'added docker-compose.yml services.dev.volumes.[]',
    'removed docker-compose.yml services.egress-proxy.read_only',
    'added devcontainer.json features.ghcr.io/devcontainers/features/go:1.version',
    'added devcontainer.json customizations.vscode.extensions.[] = acme.linter',
    'added devcontainer.json customizations.vscode.settings.acme.token',
    'added devcontainer.json postCreateCommand',
    'added devcontainer.json comment',
    'added devcontainer.json remoteEnv.LITERAL',
    'added devcontainer.json remoteEnv.WITH_DEFAULT',
    'added devcontainer.json remoteEnv.lower',
    'added devcontainer.json remoteEnv.GH_TOKEN',
    'added devcontainer.json remoteEnv.CLOUDFLARE_API_TOKEN',
    'added Dockerfile RUN',
    'added egress-proxy.json allowDomains.[] = by-hand.example',
    'added mcp-gateway.json servers.[own].name',
    'added docker-compose.override.yml the whole file',
    'added features the whole file',
  ]) assert.ok(found.some((f) => f.replace(/\.?\[/g, '.[') === want), `${want}\nnot in\n${found.join('\n')}`);
  assert.equal(doc.notCarriedOver.filter((d) => d.at.startsWith('services.db')).length, 1, 'a whole service is one line');
  assert.ok(doc.notCarriedOver.filter((d) => d.was === 'added' && /yml$/.test(d.file) && d.at !== 'the whole file').every((d) => d.line > 0));
  assert.deepEqual(doc.changes.egress.removed, ['by-hand.example']);

  assert.equal((await migrate(p, { apply: doc.id })).code, 0);
  assert.equal(tree(p)['.devcontainer/features/own/install.sh'], 'echo\n', 'the user\'s own files stay');
  assert.equal((await run(['assemble', p], { repo: REPO })).code, 0);
  assert.equal(tree(p)['.devcontainer/features/own/install.sh'], 'echo\n');
});

test('a compose line in a style the reader does not know is listed, not dropped', async () => {
  const p = older('plain', { edits: { 'docker-compose.yml': (t) => t.replace('    command: sleep infinity\n', '    command: |\n      s3cret one\n      s3cret-two\n').replace('  dev:\n', '  dev: &dev\n') } });
  const { doc } = await migrate(p);
  const at = doc.notCarriedOver.map((d) => d.at);
  assert.ok(at.includes('services.dev') && at.includes('services.dev.command'), at.join());
  assert.ok(at.filter((a) => /not understood/.test(a)).length === 2, at.join());
  assert.doesNotMatch(JSON.stringify(doc), /s3cret/);
});

test('a remoteEnv host reference for a name nothing declares stays, as a Secret of the whole container', async () => {
  const p = older('shop', { edits: { 'devcontainer.json': (t) => t.replace('"remoteEnv": {', '"remoteEnv": {\n    "NPM_TOKEN": "${localEnv:ACME_NPM_TOKEN}",\n    "GIT_AUTHOR_NAME": "${localEnv:GIT_AUTHOR_NAME}",') } });
  const doc = await migrated(p);
  assert.deepEqual(doc.undeclaredSecrets, [{ name: 'NPM_TOKEN', hostEnv: 'ACME_NPM_TOKEN' }]);
  assert.deepEqual(doc.addonsJson.secrets, ['DEPLOY_KEY', 'NPM_TOKEN']);
  assert.deepEqual(doc.notCarriedOver, []);
  assert.equal(json(p, 'devcontainer.json').remoteEnv.NPM_TOKEN, '${localEnv:ACME_NPM_TOKEN}');
});

test('a renamed host variable of a Kit Secret, one Agent Kit and split tokens are recovered', async () => {
  const p = older('shop', {
    edits: {
      'docker-compose.yml': (t) => t.replace('${CLOUDFLARE_API_TOKEN:-}', '${ACME_CF_TOKEN:-}').replace('    environment: ACME_GITHUB_PAT', '    environment: ACME_ADDONS_PAT').replace('      - codex-login:/home/node/.codex\n', ''),
      Dockerfile: (t) => t.replace(/^COPY --from=\S+codex\S+ .*\n/gm, ''),
    },
  });
  const { doc } = await migrate(p);
  assert.deepEqual(doc.addonsJson.kits.map((k) => k.name), ['claude', 'cloudflare', 'playwright']);
  assert.equal(doc.addonsJson.hostEnv.CLOUDFLARE_API_TOKEN, 'ACME_CF_TOKEN');
  assert.equal(doc.addonsJson.addonsPatEnvVar, 'ACME_ADDONS_PAT');
  assert.doesNotMatch((doc.warnings ?? []).join(), /both GitHub tokens/);
});

test('an image from elsewhere or by tag is not trusted: the published one is resolved, and the change is listed', async () => {
  const p = older('plain', { edits: { 'docker-compose.yml': (t) => t.replace(/image: \S+egress-proxy@/, 'image: ghcr.io/someone/egress-proxy@') } });
  const { doc, asked } = await migrate(p);
  assert.deepEqual(asked, ['ghcr.io/valerid/dev-setup/egress-proxy:latest']);
  assert.equal(doc.images.find((i) => i.name === 'egressProxy').kept, false);
  assert.ok(doc.notCarriedOver.some((d) => d.at === 'services.egress-proxy.image' && d.was === 'changed'));

  const foreign = older('plain', { edits: { Dockerfile: (t) => t.replace('FROM ghcr.io/valerid/dev-setup/node@', 'FROM ghcr.io/someone/node@') } });
  const r = await migrate(foreign);
  assert.equal(r.code, 1);
  assert.match(r.doc.problems.join(), /last FROM is not the image of a Toolchain/);
});

test('a failed verification, a changed preview, or a missing file writes nothing', async () => {
  const p = older('shop');
  const { id } = (await migrate(p)).doc;
  const before = tree(p);
  for (const opts of [{ fail: true }, { fail: true, apply: id }, { digit: 'f', apply: id }, { apply: 'nope' }]) {
    const r = await migrate(p, opts);
    assert.equal(r.code, 1, JSON.stringify(opts));
    assert.deepEqual(tree(p), before);
  }
  rmSync(join(p, '.devcontainer/egress-proxy.json'));
  assert.match((await migrate(p)).doc.problems.join(), /egress-proxy\.json is missing/);
});

test('migrate sends a foreign dev container, or none, to assemble', async () => {
  const p = join(root, 'foreign');
  mkdirSync(join(p, '.devcontainer'), { recursive: true });
  assert.match((await migrate(p)).doc.problems.join(), /assemble <toolchain> .* --image <ref> \[options\]" once/);
  writeFileSync(join(p, '.devcontainer/devcontainer.json'), '{}');
  assert.match((await migrate(p)).doc.problems.join(), /--image <ref> --replace"/);
});

test('the preview names the Presets the old add-ons came from, tagged or not', async () => {
  const preset = JSON.parse(readFileSync(join(REPO, 'catalog/presets/frontend-development.json'), 'utf8'));
  const { requiresKit: _k, ...entry } = preset.addons[0];
  const p = older('shop', { edits: { 'addons.json': (t) => { const m = JSON.parse(t); m.addons.push(entry); return JSON.stringify(m); } } });
  const { doc } = await migrate(p);
  assert.deepEqual(doc.presets.map(({ name, adopted, untagged }) => [name, adopted, untagged.map((u) => u.index)]), [['engineering-workflow', true, []], ['frontend-development', false, [3]]]);
});

test('a project whose lockfile was lost is migrated from its current files, with nothing to list', async () => {
  const p = older('shop');
  const doc = await migrated(p);
  const before = tree(p);
  rmSync(join(p, '.devcontainer/addons.lock.json'));
  const again = await migrated(p);
  assert.deepEqual(again.notCarriedOver, []);
  assert.deepEqual(again.addonsJson, doc.addonsJson);
  assert.deepEqual(tree(p), before);
});

test('a declared Secret read from the repository token\'s variable is listed, and does not stop the migration', async () => {
  const p = older('shop', { edits: { 'devcontainer.json': (t) => t.replace('${localEnv:ACME_DEPLOY_KEY}', '${localEnv:ACME_GITHUB_PAT}').replace('${localEnv:DEPLOY_KEY}', '${localEnv:ACME_GITHUB_PAT}') } });
  const { doc } = await migrate(p);
  assert.equal(doc.ok, true, JSON.stringify(doc));
  assert.match(doc.notCarriedOver.find((d) => d.at === 'remoteEnv.DEPLOY_KEY')?.why, /must not receive/);
  assert.notEqual(doc.addonsJson.hostEnv?.DEPLOY_KEY, 'ACME_GITHUB_PAT');
});
