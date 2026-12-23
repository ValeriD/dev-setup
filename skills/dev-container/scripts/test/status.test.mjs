// `status` (skill ticket 07, SC-09 and SC-11 helper parts) on fixture projects:
// Preset drift and the resync entries, Pinned Ref ages from local bare-git
// fixtures and the npm registry stub, egress, host env names (never values),
// and the removal plans that read the image layers (`plan-disallow`,
// `plan-remove-secret`) or secrets (`plan-remove`), on a fixture image.
// The registry check is skipped here; the container part (pending recreate) is
// covered against a real container in tests/dev-container-skill.test.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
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
const DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@${DIGEST}`;
const BUILDER_IMAGE = `ghcr.io/valerid/dev-setup/addon-builder@${DIGEST}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@${DIGEST}`;
const ASSEMBLE_IMGS = ['--egress-proxy-image', PROXY_IMAGE, '--addon-builder-image', BUILDER_IMAGE, '--mcp-gateway-image', GATEWAY_IMAGE];
const root = mkdtempSync(join(tmpdir(), 'dc-status-test-'));
const pinnedKits = addCloudflareMcpFixture(makePinnedKitsDir(REPO));
const gitBase = join(root, 'git');
const home = join(root, 'home');
const SECRET_VALUE = 'do-not-print-me-0123456789';
const sha = {};
let registry, stub, c;

const daysAgo = (d) => new Date(Date.now() - d * 86400e3).toISOString();

before(async () => {
  mkdirSync(home);
  // acme/skills: an old commit (100 days) and a newer one (3 days).
  const work = join(root, 'work');
  const git = (env, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: work, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
  mkdirSync(join(work, 'skills/lint'), { recursive: true });
  git({}, 'init', '-q', '-b', 'main');
  for (const [days, body] of [[100, 'v1'], [3, 'v2']]) {
    writeFileSync(join(work, 'skills/lint/SKILL.md'), `---\nname: lint\ndescription: ${body}\n---\n`);
    git({}, 'add', '-A');
    git({ GIT_AUTHOR_DATE: daysAgo(days), GIT_COMMITTER_DATE: daysAgo(days) }, 'commit', '-q', '-m', body);
    (sha.skills ??= []).push(git({}, 'rev-parse', 'HEAD'));
  }
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', work, join(gitBase, 'acme/skills.git')]);

  const port = await new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });
  stub = spawn('node', [join(REPO, 'tests/fixtures/registry-stub.mjs'), String(port)], {
    env: { ...process.env, STUB_SPEC: JSON.stringify({ 'search-mcp': { '1.0.0': { ageDays: 40, bin: { srv: 'srv.mjs' } } } }) }, stdio: 'ignore',
  });
  registry = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${registry}search-mcp`)).ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }

  c = checkout('checkout');
});

/** A checkout whose catalog/presets/ the tests control; everything else links to this one, or `toolchains` is a copy. */
function checkout(name, { imageDefault } = {}) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'catalog'), { recursive: true });
  for (const d of ['catalog/kits', 'core', ...(imageDefault ? [] : ['catalog/toolchains'])]) symlinkSync(join(REPO, d), join(dir, d));
  if (imageDefault) {
    cpSync(join(REPO, 'catalog/toolchains'), join(dir, 'catalog/toolchains'), { recursive: true });
    const f = join(dir, 'catalog/toolchains/node/toolchain.json');
    const t = JSON.parse(readFileSync(f, 'utf8'));
    t.image = imageDefault;
    writeFileSync(f, JSON.stringify(t));
  }
  cpSync(SKILL, join(dir, 'skills/dev-container'), { recursive: true });
  mkdirSync(join(dir, 'catalog/presets'), { recursive: true });
  return { dir, helper: join(dir, 'skills/dev-container/scripts/dev-container.mjs') };
}

after(() => {
  stub?.kill();
  if (fixtureImage) spawnSync('docker', ['rmi', '-f', fixtureImage], { stdio: 'ignore' });
  rmSync(pinnedKits, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

function h(args, env = {}, via = c) {
  const r = spawnSync('node', [via.helper, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', DEV_SETUP_GIT_BASE: gitBase, DEV_SETUP_KITS_DIR: pinnedKits, GIT_AUTHOR_NAME: '', GIT_AUTHOR_EMAIL: '',
      DEV_SETUP_GITHUB_PAT: '', DEV_SETUP_ADDONS_GITHUB_PAT: '', MY_PAT: '',
      npm_config_registry: registry, npm_config_cache: join(root, 'npm-cache'), npm_config_update_notifier: 'false', ...env,
    },
  });
  let doc;
  try {
    doc = JSON.parse(r.stdout);
  } catch { /* asserted by callers */ }
  return { code: r.status, doc, out: r.stdout + r.stderr, log: `${args.join(' ')}\n${r.stdout}\n${r.stderr}` };
}

const setPreset = (name, preset) => writeFileSync(join(c.dir, 'catalog/presets', `${name}.json`), JSON.stringify(preset, null, 2));
const lint = (s) => ({ kind: 'skill', agents: ['claude'], source: { github: 'acme/skills', path: 'skills/lint', sha: s } });
const searchMcp = { kind: 'mcp', agents: ['claude'], name: 'search', source: { npm: 'search-mcp', version: '1.0.0' }, env: ['SEARCH_TOKEN'], egress: ['api.search.example.com'] };
const remote = { kind: 'mcp-remote', agents: ['claude'], name: 'docs', url: 'https://docs.example.com/mcp', egress: ['docs.example.com'] };
const tag = (name, entries) => entries.map((e) => ({ ...e, preset: name }));
const withEgress = (e, egress) => ({ ...e, egress });

// A fixture image FROM scratch holding only the two manifests the real image ships. Built once,
// on first use, and removed by the file's `after`.
let fixtureImage;
function layersImage() {
  if (fixtureImage) return fixtureImage;
  const ctx = join(root, 'layers-image');
  mkdirSync(join(ctx, 'manifests'), { recursive: true });
  writeFileSync(join(ctx, 'manifests/base.json'), JSON.stringify({ addons: [], egress: ['github.com', 'example.org'], secrets: ['BASE_TOKEN'] }));
  writeFileSync(join(ctx, 'manifests/node.json'), JSON.stringify({
    addons: [{ kind: 'mcp-remote', agents: ['claude'], name: 'vdocs', url: 'https://variant-docs.example.net/mcp', egress: ['variant-docs.example.net'], bearerTokenEnv: 'VARIANT_DOCS_TOKEN' }],
  }));
  writeFileSync(join(ctx, 'Dockerfile'), 'FROM scratch\nCOPY manifests /opt/dev-setup/manifests/\n');
  const image = `dc-status-layers-test:${process.pid}-${Date.now()}`;
  const built = spawnSync('docker', ['build', '-q', '-t', image, ctx], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  return (fixtureImage = image);
}

/** Point a project at a local image by tag (a locally built image has no registry digest; validate reports that, the plans and status read it anyway). */
function pinImage(p, image) {
  const candidates = [
    join(p, '.devcontainer/Dockerfile'),
    join(p, '.devcontainer/docker-compose.yml'),
    join(p, '.devcontainer/devcontainer.json'),
  ];
  const target = candidates.find((f) => existsSync(f) && readFileSync(f, 'utf8').includes(IMAGE));
  assert.ok(target, `expected ${IMAGE} in one of ${candidates.join(', ')}`);
  writeFileSync(target, readFileSync(target, 'utf8').replace(IMAGE, image));
}

const files = (p) => ['addons.json', 'devcontainer.json'].map((f) => readFileSync(join(p, '.devcontainer', f), 'utf8'));

let n = 0;
function project(addons, egress, remoteEnv = {}, image = IMAGE, more = {}) {
  const p = join(root, `p${n++}`);
  mkdirSync(p);
  assert.equal(h(['assemble', 'node', p, '--image', image, ...ASSEMBLE_IMGS]).code, 0);
  const mf = join(p, '.devcontainer/addons.json');
  const hostEnv = Object.fromEntries(Object.entries(remoteEnv).map(([k, v]) => [k, v.slice('${localEnv:'.length, -1)]).filter(([k, v]) => k !== v));
  writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf, 'utf8')), addons, ...(egress ? { egress } : {}), ...more, ...(Object.keys(hostEnv).length ? { hostEnv } : {}) }, null, 2));
  const again = h(['assemble', 'node', p, '--image', image, ...ASSEMBLE_IMGS]);
  assert.equal(again.code, 0, again.log);
  // A Secret only the pinned image's layers declare is not in the lockfile's layers: its line is added here.
  const dc = join(p, '.devcontainer/devcontainer.json');
  const generated = JSON.parse(readFileSync(dc, 'utf8')).remoteEnv;
  const add = Object.entries(remoteEnv).filter(([k]) => !(k in generated)).map(([k, v]) => `\n    ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('');
  if (add) writeFileSync(dc, readFileSync(dc, 'utf8').replace('"remoteEnv": {', `"remoteEnv": {${add}`));
  return p;
}

test('status reports Pinned Ref ages, egress, and unset host env names without printing a value', () => {
  setPreset('web', { description: 'Web.', addons: [withEgress(lint(sha.skills[0]), ['cdn.example.com'])] });
  const p = project([...tag('web', [withEgress(lint(sha.skills[0]), ['cdn.example.com'])]), searchMcp, remote], ['cdn.example.com', 'mine.example.com'], { SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}' });
  const before = readFileSync(join(p, '.devcontainer/addons.json'), 'utf8');

  const r = h(['status', p, '--skip-image-check'], { SEARCH_TOKEN: SECRET_VALUE, GIT_AUTHOR_NAME: 'Dev' });
  assert.equal(r.code, 0, r.log);
  const d = r.doc;
  assert.deepEqual(d.problems, []);
  assert.equal(d.image.toolchain, 'node');
  assert.equal(d.image.current, IMAGE);
  assert.equal(d.image.newerVerified, null, 'not checked');

  const [skill, mcp, rem] = d.addons;
  assert.deepEqual(skill.pinnedRef, { type: 'sha', value: sha.skills[0] });
  assert.equal(skill.preset, 'web');
  assert.ok(skill.ageDays >= 99 && skill.ageDays <= 100, `commit age ${skill.ageDays}`);
  assert.deepEqual(mcp.pinnedRef, { type: 'version', value: '1.0.0' });
  assert.ok(mcp.ageDays >= 39 && mcp.ageDays <= 40, `publish age ${mcp.ageDays}`);
  assert.equal(rem.pinnedRef, null);
  assert.match(rem.note, /D2/);

  // The pinned image is not local: the Base and Toolchain layers are unknown, and nothing is pulled.
  assert.equal(d.layers.known, false);
  assert.match(d.layers.reason, /not in the local image store/);
  assert.notEqual(spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status, 0, 'status pulled nothing');
  const P = 'Consuming Project';
  assert.deepEqual(d.egress.domains.map((x) => [x.domain, x.declaredBy]), [
    ['cdn.example.com', [{ layer: P, neededBy: 'addons[0] (skill "acme/skills/skills/lint")' }, { layer: P, neededBy: 'top-level egress' }]],
    ['api.search.example.com', [{ layer: P, neededBy: 'addons[1] (mcp "search")' }]],
    ['docs.example.com', [{ layer: P, neededBy: 'addons[2] (mcp-remote "docs")' }]],
    ['mine.example.com', [{ layer: P, neededBy: 'top-level egress' }]],
    ...['anthropic.com', 'claude.ai', 'claude.com'].map((x) => [x, [{ layer: 'Kit claude', neededBy: 'top-level egress' }]]),
    ...['openai.com', 'chatgpt.com'].map((x) => [x, [{ layer: 'Kit codex', neededBy: 'top-level egress' }]]),
  ]);
  assert.ok(d.egress.domains.every((x) => !x.coveredBy.length));
  const unknownCheck = h(['status', p, '--skip-image-check', '--domain', 'Fresh.Example.io']).doc.egress.check;
  assert.deepEqual([unknownCheck.domain, unknownCheck.allowed, unknownCheck.allowedBy], ['fresh.example.io', null, []], 'unknown, never "not allowed"');
  assert.match(unknownCheck.note, /Base coverage could not be checked/);
  const subCheck = h(['status', p, '--skip-image-check', '--domain', 'img.cdn.example.com']).doc.egress.check;
  assert.equal(subCheck.allowed, true, 'a project domain covers its subdomain, layers or not');
  assert.match(subCheck.note, /Base coverage could not be checked/, 'and says the layers are unknown');
  assert.deepEqual(subCheck.allowedBy.map((x) => x.domain), ['cdn.example.com', 'cdn.example.com']);

  assert.deepEqual(d.env.secrets.map((s) => [s.name, s.layer, s.hostEnv, s.set]), [['SEARCH_TOKEN', P, 'SEARCH_TOKEN', true]]);
  assert.deepEqual(d.env.gitIdentity.map((g) => [g.name, g.set]), [['GIT_AUTHOR_NAME', true], ['GIT_AUTHOR_EMAIL', false]]);
  assert.deepEqual(d.env.missing, ['GIT_AUTHOR_EMAIL']);
  assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE), 'a secret value never reaches the output');
  assert.doesNotMatch(r.out, /"Dev"/, 'nor does the git identity');

  const unset = h(['status', p, '--skip-image-check']);
  assert.deepEqual(unset.doc.env.missing, ['SEARCH_TOKEN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL']);
  assert.equal(d.container.found, false, 'no container for a fixture project');
  assert.equal(readFileSync(join(p, '.devcontainer/addons.json'), 'utf8'), before, 'status writes nothing');
});

const providerEnv = (opts) => fakeInfisicalRig(join(root, `rig${n++}`), { ...opts, secretValue: SECRET_VALUE }).env;
const providerUpEnv = (opts) => {
  const { bin, env } = fakeInfisicalRig(join(root, `rig${n++}`), { ...opts, secretValue: SECRET_VALUE });
  writeFileSync(join(bin, 'npx'), '#!/bin/sh\necho \'{"outcome":"success","containerId":"x"}\'\n', { mode: 0o755 });
  return env;
};

test('env-presence prints booleans only and refuses anything but --names', () => {
  const r = h(['env-presence', '--names', 'SEARCH_TOKEN,UNSET_ONE'], { SEARCH_TOKEN: SECRET_VALUE });
  assert.equal(r.code, 0, r.log);
  assert.deepEqual(r.doc, { SEARCH_TOKEN: true, UNSET_ONE: false });
  assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE), 'a value never reaches the output');
  for (const args of [[], ['--names'], ['--names', 'A B'], ['--names', 'A', 'extra'], ['--names', 'A', '--values'], ['--names', '$(id)']]) {
    const bad = h(['env-presence', ...args], { A: SECRET_VALUE });
    assert.equal(bad.code, 2, bad.log);
    assert.doesNotMatch(bad.out, new RegExp(SECRET_VALUE));
  }
});

test('status counts names the Secret Provider supplies as set, and warns when the host also sets one', () => {
  const p = project([searchMcp], ['api.search.example.com'], { SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}' });
  const none = h(['status', p, '--skip-image-check'], providerEnv());
  assert.equal(none.code, 0, none.log);
  assert.deepEqual(none.doc.env.provider, { name: 'infisical', ok: true });
  assert.equal(none.doc.env.secrets[0].set, false);
  assert.ok(none.doc.env.missing.includes('SEARCH_TOKEN'));
  assert.equal(none.doc.env.warnings, undefined);

  const held = h(['status', p, '--skip-image-check'], providerEnv({ set: ['SEARCH_TOKEN', 'GIT_AUTHOR_NAME'] }));
  assert.equal(held.doc.env.secrets[0].set, true, 'the provider holds it, the host does not');
  assert.deepEqual(held.doc.env.gitIdentity.map((g) => [g.name, g.set]), [['GIT_AUTHOR_NAME', true], ['GIT_AUTHOR_EMAIL', false]]);
  assert.deepEqual(held.doc.env.missing, ['GIT_AUTHOR_EMAIL']);
  assert.equal(held.doc.env.warnings, undefined, 'set only by the provider: no warning');

  const hostOnly = h(['status', p, '--skip-image-check'], { ...providerEnv(), SEARCH_TOKEN: SECRET_VALUE });
  assert.equal(hostOnly.doc.env.secrets[0].set, true, 'set on the host only: still set');
  assert.equal(hostOnly.doc.env.warnings, undefined, 'set only on the host: no warning');

  const both = h(['status', p, '--skip-image-check'], { ...providerEnv({ set: ['SEARCH_TOKEN'] }), SEARCH_TOKEN: SECRET_VALUE });
  assert.deepEqual(both.doc.env.warnings, ['SEARCH_TOKEN is set on the host and overridden by infisical']);
  for (const r of [none, held, hostOnly, both]) assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE), 'a secret value never reaches the output');

  const env = h(['status', p, '--skip-image-check'], { SEARCH_TOKEN: SECRET_VALUE, XDG_CONFIG_HOME: join(root, 'no-config') });
  assert.deepEqual(env.doc.env.provider, { name: 'env', ok: true });
  assert.equal(env.doc.env.warnings, undefined, 'under env a host value shadows nothing');
});

test('status with an unusable Secret Provider still runs and reports set: null with a hint', () => {
  const p = project([searchMcp], ['api.search.example.com'], { SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}' });
  const r = h(['status', p, '--skip-image-check'], { ...providerEnv({ failDry: true }), SEARCH_TOKEN: SECRET_VALUE });
  assert.equal(r.code, 0, r.log);
  assert.equal(r.doc.ok, true);
  assert.equal(r.doc.env.provider.ok, false);
  assert.equal(r.doc.env.provider.name, 'infisical');
  assert.ok(r.doc.env.provider.hint);
  assert.equal(r.doc.env.secrets[0].set, null);
  assert.ok(r.doc.env.gitIdentity.every((g) => g.set === null));
  assert.deepEqual(r.doc.env.missing, [], 'unknown is not reported as missing');
  assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE));
});

test('up adds the shadow warning, by name only, for a name set on the host and by the provider', () => {
  const p = project([searchMcp], ['api.search.example.com'], { SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}' });
  const rig = providerUpEnv({ set: ['SEARCH_TOKEN'] });
  const both = h(['up', p], { ...rig, SEARCH_TOKEN: SECRET_VALUE });
  assert.equal(both.code, 0, both.log);
  assert.deepEqual(both.doc.warnings, ['SEARCH_TOKEN is set on the host and overridden by infisical']);
  const one = h(['up', p], rig);
  assert.equal(one.doc.warnings, undefined);
  assert.doesNotMatch(both.out + one.out, new RegExp(SECRET_VALUE));
});

test('status notes an unset PAT host variable by name, never its value, and only when devcontainer.json passes one', () => {
  const p = join(root, `p${n++}`);
  mkdirSync(p);
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--pat-env-var', 'MY_PAT', '--github-repo', 'acme/web']).code, 0);

  const unset = h(['status', p, '--skip-image-check']);
  assert.equal(unset.code, 0, unset.log);
  assert.deepEqual(unset.doc.env.pat, { name: 'DEV_SETUP_GITHUB_PAT', hostEnv: 'MY_PAT', set: false, note: 'MY_PAT unset: `git push` from the container will fail' });
  assert.ok(!unset.doc.env.missing.includes('MY_PAT'), 'a note, not a missing variable');

  const set = h(['status', p, '--skip-image-check'], { MY_PAT: SECRET_VALUE });
  assert.equal(set.code, 0, set.log);
  assert.deepEqual(set.doc.env.pat, { name: 'DEV_SETUP_GITHUB_PAT', hostEnv: 'MY_PAT', set: true });
  assert.doesNotMatch(set.out, new RegExp(SECRET_VALUE), 'the PAT value never reaches the output');

  const compose = join(p, '.devcontainer/docker-compose.yml');
  const withoutPat = readFileSync(compose, 'utf8').replace(/^\s*DEV_SETUP_GITHUB_PAT:\s*\$\{MY_PAT:-\}\s*\n/m, '');
  assert.doesNotMatch(withoutPat, /\$\{MY_PAT:-\}/);
  writeFileSync(compose, withoutPat);
  const none = h(['status', p, '--skip-image-check']);
  assert.equal(none.code, 0, none.log);
  assert.equal(none.doc.env.pat, null, 'no PAT line, no note');
});

test('a Kit Secret only egress-proxy receives is reported in env.secrets and env.missing, warned on when shadowed, and the PAT stays under env.pat', () => {
  const p = join(root, `p${n++}`);
  mkdirSync(p);
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS, '--pat-env-var', 'MY_PAT', '--github-repo', 'acme/web', '--kits', 'cloudflare']).code, 0);
  const kit = (d) => d.env.secrets.find((x) => x.name === 'CLOUDFLARE_API_TOKEN');

  const unset = h(['status', p, '--skip-image-check'], providerEnv());
  assert.equal(unset.code, 0, unset.log);
  assert.deepEqual(kit(unset.doc), { name: 'CLOUDFLARE_API_TOKEN', hostEnv: 'CLOUDFLARE_API_TOKEN', layer: 'kit', neededBy: 'egress-proxy', set: false });
  assert.ok(unset.doc.env.missing.includes('CLOUDFLARE_API_TOKEN'));
  assert.ok(!unset.doc.env.secrets.some((x) => x.name === 'DEV_SETUP_GITHUB_PAT'), 'the PAT is not a Kit Secret entry');
  assert.equal(unset.doc.env.pat.hostEnv, 'MY_PAT');

  const held = h(['status', p, '--skip-image-check'], providerEnv({ set: ['CLOUDFLARE_API_TOKEN'] }));
  assert.equal(kit(held.doc).set, true);
  assert.ok(!held.doc.env.missing.includes('CLOUDFLARE_API_TOKEN'));

  const both = h(['status', p, '--skip-image-check'], { ...providerEnv({ set: ['CLOUDFLARE_API_TOKEN'] }), CLOUDFLARE_API_TOKEN: SECRET_VALUE });
  assert.deepEqual(both.doc.env.warnings, ['CLOUDFLARE_API_TOKEN is set on the host and overridden by infisical']);

  const rig = providerUpEnv({ set: ['CLOUDFLARE_API_TOKEN'] });
  const up = h(['up', p], { ...rig, CLOUDFLARE_API_TOKEN: SECRET_VALUE });
  assert.equal(up.code, 0, up.log);
  assert.deepEqual(up.doc.warnings, ['CLOUDFLARE_API_TOKEN is set on the host and overridden by infisical']);
  for (const r of [unset, held, both, up]) assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE), 'a secret value never reaches the output');
});

test('git identity comes from the dev service compose environment, and pending recreate compares only its ${NAME:-} expressions', async () => {
  const p = project([], undefined);
  assert.doesNotMatch(readFileSync(join(p, '.devcontainer/devcontainer.json'), 'utf8'), /GIT_/, 'no git remoteEnv');
  const compose = join(p, '.devcontainer/docker-compose.yml');
  const original = readFileSync(compose, 'utf8');
  const label = original.match(/dev-setups\.env-expressions: ([0-9a-f]{64})/)[1];

  const named = h(['status', p, '--skip-image-check'], { GIT_AUTHOR_NAME: 'Dev' });
  assert.deepEqual(named.doc.env.gitIdentity.map((g) => [g.name, g.hostEnv, g.set]), [['GIT_AUTHOR_NAME', 'GIT_AUTHOR_NAME', true], ['GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_EMAIL', false]]);
  assert.doesNotMatch(named.out, /"Dev"/, 'the identity value never reaches the output');
  // A rename in compose is followed; without the dev line there is nothing to pass, with a note.
  writeFileSync(compose, original.replace('GIT_AUTHOR_EMAIL: ${GIT_AUTHOR_EMAIL:-}', 'GIT_AUTHOR_EMAIL: ${MY_EMAIL:-}'));
  assert.deepEqual(h(['status', p, '--skip-image-check'], { MY_EMAIL: 'x' }).doc.env.gitIdentity[1], { name: 'GIT_AUTHOR_EMAIL', hostEnv: 'MY_EMAIL', set: true });
  writeFileSync(compose, original.replace(/^\s*GIT_AUTHOR_EMAIL: .*\n/m, ''));
  assert.match(h(['status', p, '--skip-image-check']).doc.env.gitIdentity[1].note, /no GIT_AUTHOR_EMAIL/);
  writeFileSync(compose, original);

  const { composeEnvExpressionsHash } = await import('../manifests.mjs');
  assert.equal(composeEnvExpressionsHash(p), label, 'the label written at assembly matches the compose file');

  // A thin fake `docker` first on PATH serves the container's labels (FAKE_LABELS) and logs every call: status never reads the container env (which holds values).
  const bin = join(root, 'docker-spy');
  const calls = join(root, 'docker-calls');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
echo "$@" >> "${calls}"
case "$1" in
  ps) printf 'abc123\\trunning\\n' ;;
  inspect) printf '%s\\tsha256:img\\n' "$FAKE_LABELS" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const exprNeedle = /compose environment/;
  const status = (labels) => {
    const r = h(['status', p, '--skip-image-check'], { PATH: `${bin}:${process.env.PATH}`, FAKE_LABELS: JSON.stringify(labels) });
    assert.equal(r.code, 0, r.log);
    assert.equal(r.doc.container.found, true);
    return r.doc.container;
  };
  const exprEntries = (list) => list.filter((x) => exprNeedle.test(x));

  const match = status({ 'dev-setups.env-expressions': label });
  assert.deepEqual(exprEntries(match.reasons), [], 'label matches the compose file: no env-expression reason');
  assert.deepEqual(exprEntries(match.unknown), []);

  writeFileSync(compose, original.replace('GIT_AUTHOR_EMAIL: ${GIT_AUTHOR_EMAIL:-}', 'GIT_AUTHOR_EMAIL: ${MY_EMAIL:-}'));
  const edited = status({ 'dev-setups.env-expressions': label });
  assert.equal(exprEntries(edited.reasons).length, 1, 'an edited ${VAR:-} expression is a pending-recreate reason');
  assert.deepEqual(exprEntries(edited.unknown), []);
  writeFileSync(compose, original);

  const unlabelled = status({});
  assert.deepEqual(exprEntries(unlabelled.reasons), [], 'no label: not a guess');
  assert.equal(exprEntries(unlabelled.unknown).length, 1, 'no label on the container: unknown');

  const log = readFileSync(calls, 'utf8');
  assert.ok(/inspect/.test(log), 'the fake docker was consulted');
  assert.ok(!/Config\.Env|\.Env\b/.test(log), `no command reads the container env:\n${log}`);
});

test('with several compose files, the last file wins for the env name, the passed list and the expressions hash', async () => {
  const p = project([], undefined);
  const dir = join(p, '.devcontainer');
  const dc = join(dir, 'devcontainer.json');
  const { composeEnvName, composeEnvPassed, composeEnvExpressionsHash } = await import('../manifests.mjs');
  const single = composeEnvExpressionsHash(p);
  const svc = (v) => `services:\n  dev:\n    environment:\n      GIT_AUTHOR_NAME: \${${v}:-}\n`;
  writeFileSync(join(dir, 'a.yml'), svc('FIRST_NAME'));
  writeFileSync(join(dir, 'b.yml'), svc('SECOND_NAME'));
  const only = (files) => writeFileSync(dc, JSON.stringify({ ...JSON.parse(readFileSync(dc, 'utf8')), dockerComposeFile: files }));
  only(['a.yml', 'b.yml']);
  const ab = composeEnvExpressionsHash(p);
  assert.equal(composeEnvName(p, 'dev', 'GIT_AUTHOR_NAME'), 'SECOND_NAME');
  assert.deepEqual(composeEnvPassed(p, 'dev'), [{ name: 'GIT_AUTHOR_NAME', hostEnv: 'SECOND_NAME' }]);
  only(['b.yml']);
  assert.equal(composeEnvExpressionsHash(p), ab, 'the last file alone gives the same hash as the pair');
  only(['b.yml', 'a.yml']);
  assert.equal(composeEnvName(p, 'dev', 'GIT_AUTHOR_NAME'), 'FIRST_NAME');
  assert.notEqual(composeEnvExpressionsHash(p), ab);
  assert.notEqual(single, ab);
});

test('SC-09: after a Preset edit, status reports drift with a per-entry diff and the exact resync entries', () => {
  const v1 = { description: 'Web.', addons: [withEgress(lint(sha.skills[0]), ['cdn.example.com']), remote] };
  setPreset('site', v1);
  const own = { ...lint(sha.skills[1]), name: 'own-lint' };
  const p = project([own, ...tag('site', v1.addons)], ['mine.example.com']);
  const file = join(p, '.devcontainer/addons.json');
  /** Resync as references/status.md says: the tagged entries are replaced in place by resync.entries. */
  const resync = (site) => {
    const mf = JSON.parse(readFileSync(file, 'utf8'));
    mf.addons = mf.addons.flatMap((e, i) => (i === site.indexes[0] ? site.resync.entries : site.indexes.includes(i) ? [] : [e]));
    writeFileSync(file, JSON.stringify(mf, null, 2));
  };

  const inSync = h(['status', p, '--skip-image-check']);
  assert.equal(inSync.code, 0, inSync.log);
  assert.equal(inSync.doc.presets[0].state, 'in-sync');
  assert.deepEqual(inSync.doc.presets[0].indexes, [1, 2]);

  // Edit the Preset: the skill moves to a newer SHA and needs one more domain, the remote server goes, an MCP server arrives.
  const lintV2 = withEgress(lint(sha.skills[1]), ['cdn.example.com', 'fonts.example.com']);
  setPreset('site', { description: 'Web.', addons: [lintV2, searchMcp] });
  const r = h(['status', p, '--skip-image-check']);
  assert.equal(r.code, 0, r.log);
  const [site] = r.doc.presets;
  assert.equal(site.state, 'drifted');
  assert.deepEqual(site.diff.changed.map((x) => [x.index, x.from.source.sha, x.to.source.sha, x.to.egress]), [[1, sha.skills[0], sha.skills[1], ['cdn.example.com', 'fonts.example.com']]]);
  assert.deepEqual(site.diff.added, [searchMcp]);
  assert.deepEqual(site.diff.removed.map((x) => [x.index, x.entry.name]), [[2, 'docs']]);
  assert.deepEqual(Object.keys(site.diff).sort(), ['added', 'changed', 'removed'], 'no top-level egress to diff');
  assert.deepEqual(site.resync, { entries: tag('site', [lintV2, searchMcp]) });

  resync(site);
  const after = h(['status', p, '--skip-image-check']);
  assert.equal(after.doc.presets[0].state, 'in-sync', after.log);
  assert.deepEqual(after.doc.addons.map((e) => [e.index, e.preset ?? null, e.pinnedRef.value]),
    [[0, null, sha.skills[1]], [1, 'site', sha.skills[1]], [2, 'site', '1.0.0']], 'own entry first and untouched, Preset entries where they were');
  assert.deepEqual(after.doc.egress.domains.find((x) => x.domain === 'mine.example.com').declaredBy, [{ layer: 'Consuming Project', neededBy: 'top-level egress' }], 'the project\'s own domain is untouched');

  // An entry whose only change is a dropped domain is drift too, and resyncing removes the domain with it.
  setPreset('site', { description: 'Web.', addons: [withEgress(lint(sha.skills[1]), ['cdn.example.com']), searchMcp] });
  const dropped = h(['status', p, '--skip-image-check']).doc.presets[0];
  assert.equal(dropped.state, 'drifted');
  assert.deepEqual(dropped.diff.changed.map((x) => [x.index, x.from.egress, x.to.egress]), [[1, ['cdn.example.com', 'fonts.example.com'], ['cdn.example.com']]]);
  resync(dropped);
  const synced = h(['status', p, '--skip-image-check']).doc;
  assert.equal(synced.presets[0].state, 'in-sync');
  assert.deepEqual(synced.egress.domains.flatMap((x) => (x.declaredBy.some((b) => b.neededBy !== 'top-level egress') ? [x.domain] : [])), ['cdn.example.com', 'api.search.example.com']);
});

test('a Kit added to or dropped from a Preset is drift; params the project set are not; resync gives the whole kits array', () => {
  const addons = [remote];
  setPreset('stack', { description: 'x', toolchain: 'node', kits: ['cloudflare'], addons });
  const p = join(root, `p${n++}`);
  mkdirSync(p);
  assert.equal(h(['adopt-presets', p, 'stack']).code, 0);
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 0);
  const file = join(p, '.devcontainer/addons.json');
  const edit = (more) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...more }));
  const stack = () => {
    const r = h(['status', p, '--skip-image-check']);
    assert.equal(r.code, 0, r.log);
    return r.doc.presets[0];
  };
  assert.equal(stack().state, 'in-sync');

  setPreset('stack', { description: 'x', toolchain: 'node', kits: ['cloudflare', 'playwright'], addons });
  const gained = stack();
  assert.equal(gained.state, 'drifted');
  assert.deepEqual(gained.diff, { added: [], changed: [], removed: [], kits: { added: ['playwright'], removed: [] } });
  assert.deepEqual(gained.resync.kits, [{ name: 'cloudflare', preset: 'stack' }, { name: 'playwright', preset: 'stack' }]);
  edit({ kits: gained.resync.kits });
  assert.equal(stack().state, 'in-sync');

  edit({ kits: [{ name: 'cloudflare', preset: 'stack' }, { name: 'playwright', preset: 'stack', params: { version: '1.55.1' } }, { name: 'codex' }, 'claude'] });
  assert.equal(stack().state, 'in-sync', 'params aside, and the user\'s own Kits do not count');

  // A Preset that no longer brings any add-on is still found by its Kits.
  setPreset('stack', { description: 'x', toolchain: 'node', kits: ['playwright'], addons: [] });
  const lost = stack();
  assert.deepEqual(lost.diff.kits, { added: [], removed: ['cloudflare'] });
  assert.deepEqual(lost.resync, { entries: [], kits: [{ name: 'playwright', preset: 'stack', params: { version: '1.55.1' } }, { name: 'codex' }, 'claude'] });
  edit({ addons: [], kits: lost.resync.kits });
  assert.equal(stack().state, 'in-sync');
  assert.equal(h(['assemble', p]).code, 0);
});

test('status reads the Base and Toolchain layers from the pinned image without running it, and reports their coverage', () => {
  const image = layersImage();
  const p = project([withEgress(lint(sha.skills[0]), ['cdn.example.com'])], ['api.github.com', 'mine.example.com'], { BASE_TOKEN: '${localEnv:BASE_TOKEN}' });
  pinImage(p, image);
  const since = new Date(Date.now() - 1000).toISOString();
  const r = h(['status', p, '--skip-image-check', '--domain', 'sub.example.org'], { BASE_TOKEN: SECRET_VALUE });
  assert.equal(r.code, 0, r.log);
  const d = r.doc;
  assert.deepEqual(d.layers, { known: true, image, read: [{ layer: 'Base' }, { layer: 'Toolchain', toolchain: 'node' }] });

  const by = Object.fromEntries(d.egress.domains.map((x) => [x.domain, x]));
  assert.deepEqual(Object.keys(by), ['github.com', 'example.org', 'variant-docs.example.net', 'cdn.example.com', 'api.github.com', 'mine.example.com', 'anthropic.com', 'claude.ai', 'claude.com', 'openai.com', 'chatgpt.com'], 'Base, then Variant, then the project, then its Kits');
  assert.deepEqual(by['github.com'].declaredBy, [{ layer: 'Base', neededBy: 'top-level egress' }]);
  assert.deepEqual(by['variant-docs.example.net'].declaredBy, [{ layer: 'Toolchain', neededBy: 'addons[0] (mcp-remote "vdocs")' }]);
  assert.deepEqual(by['cdn.example.com'].declaredBy, [{ layer: 'Consuming Project', neededBy: 'addons[0] (skill "acme/skills/skills/lint")' }]);
  assert.deepEqual(by['api.github.com'].coveredBy, [{ domain: 'github.com', layer: 'Base', neededBy: 'top-level egress' }], 'a parent domain in the Base layer already allows it');
  assert.deepEqual(by['mine.example.com'].coveredBy, []);

  // "Allow" of a subdomain of a Base domain: already allowed, by that layer.
  assert.deepEqual(d.egress.check, { domain: 'sub.example.org', allowed: true, allowedBy: [{ domain: 'example.org', layer: 'Base', neededBy: 'top-level egress' }] });
  const fresh = h(['status', p, '--skip-image-check', '--domain', 'fresh.example.io']).doc.egress.check;
  assert.deepEqual(fresh, { domain: 'fresh.example.io', allowed: false, allowedBy: [] });

  // Base and Toolchain Secrets, names only, with whether each is set on the host.
  const secrets = Object.fromEntries(d.env.secrets.map((s) => [s.name, s]));
  assert.deepEqual(secrets.BASE_TOKEN, { name: 'BASE_TOKEN', layer: 'Base', neededBy: ['container-wide'], hostEnv: 'BASE_TOKEN', set: true });
  assert.equal(secrets.VARIANT_DOCS_TOKEN.layer, 'Toolchain');
  assert.deepEqual(secrets.VARIANT_DOCS_TOKEN.neededBy, ['addons[0] (mcp-remote "vdocs")']);
  assert.equal(secrets.VARIANT_DOCS_TOKEN.set, false);
  assert.match(secrets.VARIANT_DOCS_TOKEN.note, /no remoteEnv "VARIANT_DOCS_TOKEN"/);
  assert.ok(d.env.missing.includes('VARIANT_DOCS_TOKEN') && !d.env.missing.includes('BASE_TOKEN'));
  assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE), 'a secret value never reaches the output');

  // The layer read left no container behind and never started one.
  const left = spawnSync('docker', ['ps', '-aq', '--filter', `ancestor=${image}`], { encoding: 'utf8' });
  assert.equal(left.stdout.trim(), '', 'no container left');
  const events = spawnSync('docker', ['events', '--since', since, '--until', new Date().toISOString(), '--filter', 'type=container', '--filter', `image=${image}`, '--format', '{{.Action}}'], { encoding: 'utf8' });
  const actions = events.stdout.split('\n').filter(Boolean);
  assert.ok(actions.includes('create') && actions.includes('destroy'), `events: ${actions}`);
  assert.ok(!actions.includes('start'), `the image was never started: ${actions}`);
});

test('plan-disallow refuses a domain the Base or Toolchain layer, an entry or a parent domain needs, naming the needer; otherwise it removes it from the top level', () => {
  const image = layersImage();
  const top = ['github.com', 'variant-docs.example.net', 'cdn.example.com', 'api.example.org', 'img.shop.example.io', 'mine.example.com', 'shop.example.io', 'sub.cdn.example.com'];
  const p = project([withEgress(lint(sha.skills[0]), ['cdn.example.com'])], top);
  pinImage(p, image);
  const before = files(p);
  const plan = (d) => h(['plan-disallow', p, d]);
  const refused = (d) => {
    const r = plan(d);
    assert.equal(r.code, 1, r.log);
    assert.equal(r.doc.ok, false);
    assert.equal(r.doc.remove, undefined);
    return r.doc.neededBy;
  };

  assert.deepEqual(refused('github.com'), [{ domain: 'github.com', layer: 'Base', neededBy: 'top-level egress' }]);
  assert.deepEqual(refused('variant-docs.example.net'), [{ domain: 'variant-docs.example.net', layer: 'Toolchain', neededBy: 'addons[0] (mcp-remote "vdocs")' }]);
  assert.deepEqual(refused('cdn.example.com'), [{ domain: 'cdn.example.com', layer: 'Consuming Project', neededBy: 'addons[0] (skill "acme/skills/skills/lint")' }]);
  assert.deepEqual(refused('API.example.org'), [{ domain: 'example.org', layer: 'Base', neededBy: 'top-level egress' }], 'a Base parent domain keeps it allowed');
  assert.deepEqual(refused('sub.cdn.example.com'), [{ domain: 'cdn.example.com', layer: 'Consuming Project', neededBy: 'addons[0] (skill "acme/skills/skills/lint")' }], 'an entry parent domain keeps it allowed');

  const ok = plan('mine.example.com');
  assert.equal(ok.code, 0, ok.log);
  assert.deepEqual(ok.doc, { ok: true, dir: p, domain: 'mine.example.com', layers: { known: true, image }, remove: { from: 'top-level egress', domain: 'mine.example.com' }, subdomainsStayAllowed: [] });
  assert.deepEqual(plan('shop.example.io').doc.subdomainsStayAllowed, [{ domain: 'img.shop.example.io', layer: 'Consuming Project', neededBy: 'top-level egress' }]);

  // A subdomain line under another project top-level line is redundant: removed, naming the covering domain.
  const redundant = plan('img.shop.example.io');
  assert.equal(redundant.code, 0, redundant.log);
  assert.deepEqual(redundant.doc.remove, { from: 'top-level egress', domain: 'img.shop.example.io' });
  assert.deepEqual(redundant.doc.coveredBy, [{ domain: 'shop.example.io', layer: 'Consuming Project', neededBy: 'top-level egress' }]);
  assert.match(redundant.doc.coveredNote, /stays reachable through shop\.example\.io/);

  // Not a project top-level domain: nothing to remove, with what allows it.
  const elsewhere = plan('example.org');
  assert.equal(elsewhere.code, 1);
  assert.match(elsewhere.doc.error, /not in the top-level "egress"/);
  assert.deepEqual(elsewhere.doc.allowedBy, [{ domain: 'example.org', layer: 'Base', neededBy: 'top-level egress' }]);
  assert.deepEqual(files(p), before, 'the plans write nothing');

  // Applying the plan as the agent would leaves a valid manifest without the domain.
  const mf = join(p, '.devcontainer/addons.json');
  const m = JSON.parse(readFileSync(mf, 'utf8'));
  m.egress = m.egress.filter((d) => d !== 'mine.example.com' && d !== 'img.shop.example.io');
  writeFileSync(mf, JSON.stringify(m));
  assert.equal(h(['status', p, '--skip-image-check', '--domain', 'img.shop.example.io']).doc.egress.check.allowed, true, 'still allowed by the parent');
  // Catches a plan that misses a needer status sees (the two filter the same declarations differently).
  assert.equal(h(['status', p, '--skip-image-check', '--domain', 'mine.example.com']).doc.egress.check.allowed, false);

  // Without the image, the Base and Toolchain layers are unknown: the plan goes ahead and says so.
  const q = project([], ['github.com']);
  const blind = h(['plan-disallow', q, 'github.com']);
  assert.equal(blind.code, 0, blind.log);
  assert.equal(blind.doc.layers.known, false);
  assert.match(blind.doc.note, /could not be checked/);
});

test('plan-remove-secret refuses a name an MCP entry declares; plan-remove names what still declares a secret (Q20); no value is shown', () => {
  const image = layersImage();
  const both = { ...searchMcp, env: ['SEARCH_TOKEN', 'SHARED_TOKEN'], preset: 'web' };
  const p = project([both], undefined, {
    SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}', SHARED_TOKEN: '${localEnv:SHARED_TOKEN}', NPM_TOKEN: '${localEnv:MY_NPM}', BASE_TOKEN: '${localEnv:BASE_TOKEN}',
  }, IMAGE, { secrets: ['SHARED_TOKEN', 'NPM_TOKEN', 'BASE_TOKEN', 'CLOUDFLARE_API_TOKEN'], kits: ['cloudflare'] });
  pinImage(p, image);
  const mf = join(p, '.devcontainer/addons.json');
  writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf, 'utf8')), secrets: ['SHARED_TOKEN', 'NPM_TOKEN', 'BASE_TOKEN', 'CLOUDFLARE_API_TOKEN', 'NO_LINE'] }));
  const env = { SEARCH_TOKEN: SECRET_VALUE, SHARED_TOKEN: SECRET_VALUE, MY_NPM: SECRET_VALUE, BASE_TOKEN: SECRET_VALUE };
  const before = files(p);
  const outs = [];
  const plan = (...args) => {
    const r = h(args, env);
    outs.push(r.out);
    return r;
  };

  // Removing the MCP entry: its own secret's line goes, the one the top level also declares stays.
  const rm = plan('plan-remove', p, '0');
  assert.equal(rm.code, 0, rm.log);
  assert.deepEqual(rm.doc.secretsWithEntry, [
    { name: 'SEARCH_TOKEN', stillDeclaredBy: [], unsetOnHost: 'SEARCH_TOKEN' },
    { name: 'SHARED_TOKEN', stillDeclaredBy: ['container-wide'] },
  ]);
  // Removing the Preset that entry came from plans the same secrets.
  assert.deepEqual(plan('plan-remove-preset', p, 'web').doc.secretsWithEntries, rm.doc.secretsWithEntry);

  for (const name of ['SEARCH_TOKEN', 'SHARED_TOKEN']) {
    const r = plan('plan-remove-secret', p, name);
    assert.equal(r.code, 1, r.log);
    assert.deepEqual(r.doc.neededBy, ['addons[0] (mcp "search")'], `${name} is refused while the MCP entry declares it`);
  }
  const npm = plan('plan-remove-secret', p, 'NPM_TOKEN');
  assert.equal(npm.code, 0, npm.log);
  assert.deepEqual(npm.doc, {
    ok: true, dir: p, name: 'NPM_TOKEN', layers: { known: true, image }, remove: { from: 'top-level secrets', name: 'NPM_TOKEN' }, stillDeclaredBy: [], removeHostEnv: true, unsetOnHost: 'MY_NPM',
  });
  // The Base layer or a Kit declares it too: the project's declaration goes, the container still receives it.
  for (const [name, by] of [['BASE_TOKEN', ['Base: container-wide']], ['CLOUDFLARE_API_TOKEN', ['Kit cloudflare: addons[0] (mcp "cloudflare")', 'Kit cloudflare: egress-proxy']]]) {
    const kept = plan('plan-remove-secret', p, name).doc;
    assert.deepEqual(kept.stillDeclaredBy, by);
    assert.equal(kept.unsetOnHost, undefined, 'the host variable is still needed');
  }
  assert.equal(plan('plan-remove-secret', p, 'NOPE').code, 1);
  const noLine = plan('plan-remove-secret', p, 'NO_LINE').doc;
  assert.deepEqual([noLine.ok, noLine.stillDeclaredBy, noLine.unsetOnHost], [true, [], undefined], 'the container never received it');
  assert.doesNotMatch(outs.join('\n'), /remoteEnv/, 'the plans describe manifest changes, never a generated line');
  assert.deepEqual(files(p), before, 'the plans write nothing');
  assert.doesNotMatch(outs.join('\n'), new RegExp(SECRET_VALUE), 'a secret value never reaches the output');

  // Applying the NPM_TOKEN plan as the agent would, then assembling, leaves a valid project without it.
  const m = JSON.parse(readFileSync(mf, 'utf8'));
  m.secrets = m.secrets.filter((x) => x !== 'NPM_TOKEN' && x !== 'NO_LINE');
  delete m.hostEnv;
  writeFileSync(mf, JSON.stringify(m));
  const again = h(['assemble', p]);
  assert.equal(again.code, 0, again.log);
  assert.ok(again.doc.changed.includes('.devcontainer/devcontainer.json'));
  assert.doesNotMatch(files(p).join(), /NPM_TOKEN/, 'the generated line is gone');
  const v = h(['validate', p]);
  assert.deepEqual(v.doc.problems, [], v.log);
  assert.deepEqual(v.doc.secrets.map((x) => x.name), ['SEARCH_TOKEN', 'SHARED_TOKEN', 'BASE_TOKEN', 'CLOUDFLARE_API_TOKEN']);
});

test('plan-remove and plan-remove-preset name the Base or Toolchain layer that still allows a dropped domain or declares a dropped secret; unknown layers give a note, not a refusal', () => {
  const image = layersImage();
  const e = {
    ...searchMcp, preset: 'web', env: ['SEARCH_TOKEN', 'BASE_TOKEN'],
    egress: ['api.search.example.com', 'github.com', 'docs.example.org', 'variant-docs.example.net'],
  };
  const env = { SEARCH_TOKEN: '${localEnv:SEARCH_TOKEN}', BASE_TOKEN: '${localEnv:BASE_TOKEN}' };
  const p = project([e], undefined, env);
  pinImage(p, image);
  const before = files(p);
  const expectedDrops = [
    { domain: 'api.search.example.com', stillAllowedBy: [] },
    { domain: 'github.com', stillAllowedBy: ['Base: top-level egress'] },
    { domain: 'docs.example.org', stillAllowedBy: ['Base: top-level egress'] },
    { domain: 'variant-docs.example.net', stillAllowedBy: ['Toolchain: addons[0] (mcp-remote "vdocs")'] },
  ];
  const expectedSecrets = [
    { name: 'SEARCH_TOKEN', stillDeclaredBy: [], unsetOnHost: 'SEARCH_TOKEN' },
    { name: 'BASE_TOKEN', stillDeclaredBy: ['Base: container-wide'] },
  ];
  const rm = h(['plan-remove', p, '0']);
  assert.equal(rm.code, 0, rm.log);
  assert.deepEqual(rm.doc.layers, { known: true, image });
  assert.deepEqual(rm.doc.dropsWithEntry, expectedDrops);
  assert.deepEqual(rm.doc.secretsWithEntry, expectedSecrets);
  const pr = h(['plan-remove-preset', p, 'web']);
  assert.equal(pr.code, 0, pr.log);
  assert.deepEqual(pr.doc.dropsWithEntries, expectedDrops);
  assert.deepEqual(pr.doc.secretsWithEntries, expectedSecrets);
  assert.deepEqual(files(p), before, 'the plans write nothing');

  // Image not local: both plans go ahead, say the layers were not checked, and pull nothing.
  const q = project([e], undefined, env);
  for (const args of [['plan-remove', q, '0'], ['plan-remove-preset', q, 'web']]) {
    const r = h(args);
    assert.equal(r.code, 0, r.log);
    assert.equal(r.doc.layers.known, false);
    assert.match(r.doc.note, /could not be checked/);
    assert.deepEqual((r.doc.dropsWithEntry ?? r.doc.dropsWithEntries).map((d) => d.stillAllowedBy), [[], [], [], []]);
  }
  assert.notEqual(spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status, 0, 'nothing was pulled');
});

test('status names a Preset that is gone or invalid instead of offering a resync', () => {
  const p = project(tag('gone', [lint(sha.skills[0])]).concat(tag('bad', [{ ...lint(sha.skills[1]), name: 'lint2' }])));
  setPreset('bad', { addons: [] });
  const r = h(['status', p, '--skip-image-check']);
  assert.equal(r.code, 0, r.log);
  const by = Object.fromEntries(r.doc.presets.map((x) => [x.name, x]));
  assert.equal(by.gone.state, 'missing');
  assert.equal(by.bad.state, 'invalid');
  assert.match(by.bad.problems.join(), /description/);
  assert.equal(by.gone.resync, undefined);
});

test('status fails on a project without an Add-on Manifest, and reports an unreachable Pinned Ref per entry', () => {
  assert.equal(h(['status', join(root, 'nowhere'), '--skip-image-check']).code, 1);
  const p = project([lint('f'.repeat(40))]);
  const r = h(['status', p, '--skip-image-check']);
  assert.equal(r.code, 0, r.log);
  assert.equal(r.doc.addons[0].ageDays, null);
  assert.match(r.doc.addons[0].error, /cannot fetch/);
});

test('a failed image check is reported as unknown, never as "no newer image"', () => {
  // The Variant's published image points at a registry nobody listens on: verify-image fails at resolve.
  const unreachable = checkout('checkout-unreachable', { imageDefault: '127.0.0.1:9/dev-setup/node:latest' });
  const p = project([], undefined, {}, `127.0.0.1:9/dev-setup/node@sha256:${'b'.repeat(64)}`);
  const r = h(['status', p], {}, unreachable);
  assert.equal(r.code, 0, r.log);
  assert.equal(r.doc.image.toolchain, 'node');
  assert.equal(r.doc.image.latest.ok, false);
  assert.equal(r.doc.image.latest.failed, 'resolve');
  assert.equal(r.doc.image.newerVerified, null);
});

test('status reports the add-ons token by name only when private add-ons exist, assembled or not', () => {
  const p = join(root, `p${n++}`);
  mkdirSync(p);
  assert.equal(h(['assemble', 'node', p, '--image', IMAGE, ...ASSEMBLE_IMGS]).code, 0);
  const status = (env) => {
    const r = h(['status', p, '--skip-image-check'], env);
    assert.equal(r.code, 0, r.log);
    assert.doesNotMatch(r.out, new RegExp(SECRET_VALUE));
    return r.doc.env;
  };
  assert.equal(status().addonsPat, null);

  const file = join(p, '.devcontainer/addons.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, addons: [{ ...lint('a'.repeat(40)), private: true }] }));
  const unset = status();
  assert.deepEqual([unset.addonsPat.hostEnv, unset.addonsPat.set], ['DEV_SETUP_ADDONS_GITHUB_PAT', false]);
  assert.match(unset.addonsPat.note, /DEV_SETUP_ADDONS_GITHUB_PAT unset/);
  assert.ok(unset.missing.includes('DEV_SETUP_ADDONS_GITHUB_PAT'), 'H up stops without it');
  assert.deepEqual(status({ DEV_SETUP_ADDONS_GITHUB_PAT: SECRET_VALUE }).addonsPat, { hostEnv: 'DEV_SETUP_ADDONS_GITHUB_PAT', set: true });
  assert.equal(status(providerEnv({ set: ['DEV_SETUP_ADDONS_GITHUB_PAT'] })).addonsPat.set, true);
  assert.equal(status(providerEnv({ failDry: true })).addonsPat.set, null);

  // Without a lockfile, the compose file says what the build receives.
  rmSync(join(p, '.devcontainer/addons.lock.json'));
  assert.equal(status().addonsPat, null);
  const compose = join(p, '.devcontainer/docker-compose.yml');
  writeFileSync(compose, `${readFileSync(compose, 'utf8')}secrets:\n  git_pat:\n    environment: DEV_SETUP_GITHUB_PAT\n`);
  const old = status().addonsPat;
  assert.equal(old.hostEnv, 'DEV_SETUP_GITHUB_PAT');
  assert.match(old.note, /repository PAT/);
  // The same with a renamed variable: what the Egress Proxy gets says which one is the repository PAT.
  writeFileSync(compose, readFileSync(compose, 'utf8').replace('    environment: DEV_SETUP_GITHUB_PAT\n', '    environment: ACME_PAT\n'));
  assert.equal(status().addonsPat.note?.includes('repository PAT') ?? false, false, 'a separate token');
  writeFileSync(compose, readFileSync(compose, 'utf8').replace(/^  egress-proxy:\n/m, '  egress-proxy:\n    environment:\n      DEV_SETUP_GITHUB_PAT: ${ACME_PAT:-}\n'));
  assert.match(status().addonsPat.note, /repository PAT/);
});

test('a Preset entry that became private drifts a project that adopted it earlier, and resync carries the flag', () => {
  const p = join(root, `p${n++}`);
  mkdirSync(join(p, '.devcontainer'), { recursive: true });
  const before = lint('a'.repeat(40));
  writeFileSync(join(p, '.devcontainer/addons.json'), JSON.stringify({ addons: tag('flagged', [before]) }));
  setPreset('flagged', { description: 'x', addons: [{ ...before, private: true }] });
  const r = h(['status', p, '--skip-image-check']);
  assert.equal(r.code, 0, r.log);
  const preset = r.doc.presets.find((x) => x.name === 'flagged');
  assert.equal(preset.state, 'drifted');
  assert.deepEqual(preset.diff.changed.map((c) => [c.from.private, c.to.private]), [[undefined, true]]);
  assert.deepEqual(preset.resync.entries, tag('flagged', [{ ...before, private: true }]));
});
