// Tier 3 acceptance smoke test (design: "One Preset, one command"). In an empty folder, the
// commands the dev-container skill runs adopt the shipped `frontend-development` Preset,
// `H up` starts the stack, and `playwright-cli` in `dev` opens a page served on dev's
// localhost. One stack; the tests run in order and each builds on the one before.
//
// `H` is the real helper, run as the skill runs it: through a skill link under a temporary
// HOME. The link points at a copy of this checkout in which only these are replaced, so that
// nothing needs GitHub, GHCR or a token:
// - images: the published Toolchain, Kit and core image names (core/images.json, each
//   kit.json "image", the `--image` that `H verify-image` would have returned) point at images
//   built from this checkout and pushed to a throwaway registry on loopback. `H verify-image`
//   itself is not run: it needs signed, published images. So that a Kit manifest may name a
//   loopback image, the copy's Kit loader has its existing `allowLocalImage` option on.
// - the Preset's remote Agent Add-on sources: each `source.sha` in frontend-development.json
//   names a commit of a local fixture repository (pbakaus/impeccable, microsoft/playwright-cli,
//   cloudflare/skills, cloudflare/security-audit-skill), and the Add-on Builder image redirects
//   https://github.com/ to those fixtures with git's `insteadOf`. The Preset's Toolchain,
//   Kits, entries, `requiresKit` and egress stay as shipped.
//
// DEV_SETUP_TEST_IMAGE and DEV_SETUP_{EGRESS_PROXY,MCP_GATEWAY,EXT_BUILDER,CLAUDE_KIT,
// CODEX_KIT,CF_KIT,PLAYWRIGHT_KIT}_IMAGE reuse an image already built. The first run pulls
// the ~2.5 GB official Playwright image that the sidecar is built from.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVCONTAINER_CLI } from '../skills/dev-container/scripts/docker.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY_IMAGE = 'registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373';
const RUN_ID = `devsetup-onecmd-${process.pid}`;
const REGISTRY_NAME = `${RUN_ID}-registry`;
const PRESET = 'frontend-development';
const PAGE_TITLE = 'served-on-dev-localhost';
const PROBE_DOMAIN = 'probe.dev-setups.invalid';

/** `[env override, build arguments]` of every image the project resolves. */
const IMAGES = {
  node: ['DEV_SETUP_TEST_IMAGE', null],
  'egress-proxy': ['DEV_SETUP_EGRESS_PROXY_IMAGE', [join(REPO, 'core/egress-proxy')]],
  'mcp-gateway': ['DEV_SETUP_MCP_GATEWAY_IMAGE', [join(REPO, 'core/mcp-gateway')]],
  'addon-builder': ['DEV_SETUP_EXT_BUILDER_IMAGE', ['-f', join(REPO, 'core/addon-builder/Dockerfile'), REPO]],
  'kits/claude': ['DEV_SETUP_CLAUDE_KIT_IMAGE', [join(REPO, 'catalog/kits/claude')]],
  'kits/codex': ['DEV_SETUP_CODEX_KIT_IMAGE', [join(REPO, 'catalog/kits/codex')]],
  'kits/cloudflare': ['DEV_SETUP_CF_KIT_IMAGE', [join(REPO, 'catalog/kits/cloudflare')]],
  'kits/playwright': ['DEV_SETUP_PLAYWRIGHT_KIT_IMAGE', [join(REPO, 'catalog/kits/playwright')]],
};

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

const lines = (text) => text.split('\n').filter(Boolean);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

let root;
let home;
let checkout;
let projectDir;
let helper;
let registry;
let devId;
/** Image references this run created, removed afterwards. */
const createdTags = [];

/** The host environment of every `H` call: no token of any kind. */
function hostEnv() {
  return {
    PATH: process.env.PATH,
    ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    CLAUDE_CONFIG_DIR: '',
    // Only a download cache for `npx` (the devcontainer CLI).
    npm_config_cache: process.env.npm_config_cache ?? join(homedir(), '.npm'),
    COMPOSE_PROJECT_NAME: RUN_ID,
    GIT_AUTHOR_NAME: 'Smoke Tester',
    GIT_AUTHOR_EMAIL: 'smoke@example.com',
  };
}

/** Run `H <args>` as the skill does and return its JSON document; it must succeed. */
function H(...args) {
  const r = sh('node', [helper, ...args], { env: hostEnv(), cwd: projectDir });
  assert.equal(r.code, 0, `H ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return JSON.parse(r.out);
}

const git = (cwd, ...args) => must('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });

const containerIds = (service) => lines(must('docker', [
  'ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${RUN_ID}`,
  ...(service ? ['--filter', `label=com.docker.compose.service=${service}`] : []),
]));
const containerId = (service) => containerIds(service)[0];
const inspect = (id) => JSON.parse(must('docker', ['inspect', id]))[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const devExec = (script) => sh('docker', ['exec', '-i', devId, 'sh', '-c', script]);

function devOk(script) {
  const r = devExec(script);
  assert.equal(r.code, 0, `dev exec failed: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

async function waitHealthy(service) {
  let state;
  for (let i = 0; i < 90; i++) {
    const id = containerId(service);
    state = id ? inspect(id).State : undefined;
    if (state?.Health?.Status === 'healthy') return id;
    if (state && !state.Running) break;
    await sleep(1000);
  }
  const log = sh('docker', ['logs', containerId(service) ?? '']);
  assert.fail(`${service} did not become healthy: ${JSON.stringify(state)}\n${log.out}${log.err}`);
}

/** The browser sidecar is healthy and in the running `dev` container's network namespace. */
async function assertSidecarWithDev() {
  const id = await waitHealthy('playwright');
  assert.equal(inspect(id).HostConfig.NetworkMode, `container:${devId}`);
}

/** Serve a page on dev's loopback only, then open it with `playwright-cli` run in `dev`. */
function assertPageOpens() {
  devOk('curl -fsS --noproxy "*" http://127.0.0.1:5173/ >/dev/null 2>&1 || { nohup node /workspace/page.mjs >/tmp/page.log 2>&1 & }');
  devOk('for i in $(seq 50); do curl -fsS --noproxy "*" http://127.0.0.1:5173/ >/dev/null 2>&1 && exit 0; sleep 0.2; done; cat /tmp/page.log; exit 1');
  try {
    const out = devOk("cd /tmp && playwright-cli open http://127.0.0.1:5173/ && playwright-cli eval 'document.title'");
    assert.match(out, new RegExp(PAGE_TITLE));
  } finally {
    devExec('cd /tmp && playwright-cli close');
  }
}

/** What the Egress Proxy answers to a CONNECT from `dev`: 403 refused, 200 allowlisted (no traffic leaves: the name does not resolve). */
const connectStatus = (domain) => devExec(`curl -s -o /dev/null --max-time 20 -w '%{http_connect}' https://${domain}/`).out.trim();

// ---------- Fixtures ----------

/** A bare repository per GitHub source of the Preset, and each entry's `source.sha` replaced by a commit of it. */
function fixtureSources(preset, gitBase) {
  const repos = new Map();
  for (const [index, entry] of preset.addons.entries()) {
    const { github, path } = entry.source;
    assert.ok(github, `${PRESET} entry ${index} has a source this test does not replace`);
    let work = repos.get(github);
    if (!work) {
      work = join(root, 'work', github);
      mkdirSync(work, { recursive: true });
      git(work, 'init', '-q', '-b', 'main');
      repos.set(github, work);
    }
    const dir = join(work, path);
    const name = path === '.' ? github.split('/')[1] : basename(path);
    if (entry.kind === 'plugin') {
      mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
      // Both plugin sources are repository roots; their names must differ.
      writeJson(join(dir, '.claude-plugin/plugin.json'), { name: github.replace('/', '-'), version: '1.0.0' });
    } else {
      assert.equal(entry.kind, 'skill', `${PRESET} entry ${index} has a kind this test has no fixture for`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: smoke fixture\n---\nfixture of ${github}\n`);
    }
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '--allow-empty', '-m', `entry ${index}`);
    entry.source.sha = git(work, 'rev-parse', 'HEAD').trim();
  }
  for (const [github, work] of repos) {
    mkdirSync(join(gitBase, dirname(github)), { recursive: true });
    git(root, 'clone', '-q', '--bare', work, join(gitBase, `${github}.git`));
  }
}

/** Build (or take from the environment) one image and return a local tag of it. */
function localImage(name) {
  const [variable, buildArgs] = IMAGES[name];
  if (process.env[variable]) return process.env[variable];
  const tag = `${RUN_ID}/${name}:built`;
  createdTags.push(tag);
  if (buildArgs) must('docker', ['build', '-t', tag, ...buildArgs]);
  // The Toolchain as CI publishes it: built by the devcontainer CLI, which labels it with its devcontainer metadata.
  else {
    const dir = join(REPO, 'catalog/toolchains/node');
    must('npx', ['-y', DEVCONTAINER_CLI, 'build', '--workspace-folder', dir, '--config', join(dir, 'devcontainer.json'), '--image-name', tag]);
  }
  return tag;
}

/** Push a local image to the throwaway registry and return its digest reference. */
function publish(local, name) {
  const tag = `${registry}/dev-setup/${name}:smoke`;
  createdTags.push(tag);
  must('docker', ['tag', local, tag]);
  must('docker', ['push', '-q', tag]);
  const digests = JSON.parse(must('docker', ['image', 'inspect', tag, '--format', '{{json .RepoDigests}}']));
  const ref = digests.find((d) => d.startsWith(`${registry}/dev-setup/${name}@`));
  assert.ok(ref, `no digest for ${tag}: ${digests}`);
  return ref;
}

async function startRegistry() {
  must('docker', ['run', '-d', '--name', REGISTRY_NAME, '-p', '127.0.0.1::5000', REGISTRY_IMAGE]);
  registry = `localhost:${must('docker', ['port', REGISTRY_NAME, '5000/tcp']).trim().split(':').at(-1)}`;
  for (let i = 0; i < 50; i++) {
    if ((await fetch(`http://${registry}/v2/`).catch(() => null))?.ok) return;
    await sleep(200);
  }
  assert.fail(`the registry at ${registry} did not answer: ${sh('docker', ['logs', REGISTRY_NAME]).err}`);
}

let toolchainImage;
let registryImageWasPresent = true;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'dev-setup-onecmd-'));
  home = join(root, 'home');
  checkout = join(root, 'checkout');
  projectDir = join(root, `${RUN_ID}-project`);
  mkdirSync(projectDir);
  chmodSync(root, 0o755);
  chmodSync(projectDir, 0o777); // CI runner is UID 1001 while container `node` is UID 1000

  registryImageWasPresent = sh('docker', ['image', 'inspect', REGISTRY_IMAGE]).code === 0;
  await startRegistry();

  // The checkout the skill link points at: this one, with the replacements named at the top.
  for (const dir of ['catalog', 'core']) cpSync(join(REPO, dir), join(checkout, dir), { recursive: true });
  cpSync(join(REPO, 'skills/dev-container'), join(checkout, 'skills/dev-container'), {
    recursive: true,
    filter: (src) => basename(src) !== 'node_modules',
  });
  symlinkSync(join(REPO, 'skills/dev-container/scripts/node_modules'), join(checkout, 'skills/dev-container/scripts/node_modules'));
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  symlinkSync(join(checkout, 'skills/dev-container'), join(home, '.claude/skills/dev-container'));
  helper = join(home, '.claude/skills/dev-container/scripts/dev-container.mjs');

  // Kit manifests may name only published images, except with `allowLocalImage`.
  const loader = join(checkout, 'skills/dev-container/scripts/kit-loader.mjs');
  const published = readFileSync(loader, 'utf8');
  assert.match(published, /allowLocalImage = false/);
  writeFileSync(loader, published.replaceAll('allowLocalImage = false', 'allowLocalImage = true'));

  const presetFile = join(checkout, `catalog/presets/${PRESET}.json`);
  const preset = readJson(presetFile);
  const gitBase = join(root, 'git');
  fixtureSources(preset, gitBase);
  writeJson(presetFile, preset);

  // The Add-on Builder: the real one, plus the fixtures and the redirect to them.
  const builderContext = join(root, 'builder');
  cpSync(gitBase, join(builderContext, 'git'), { recursive: true });
  writeFileSync(
    join(builderContext, 'Dockerfile'),
    `FROM ${localImage('addon-builder')}
COPY git /fixtures
RUN git config --system url.file:///fixtures/.insteadOf https://github.com/ \\
 && git config --system --add safe.directory '*'
`,
  );
  const builder = `${RUN_ID}/addon-builder-fixtures:built`;
  createdTags.push(builder);
  must('docker', ['build', '-t', builder, builderContext]);

  toolchainImage = publish(localImage('node'), 'node');
  writeJson(join(checkout, 'core/images.json'), {
    egressProxy: publish(localImage('egress-proxy'), 'egress-proxy'),
    mcpGateway: publish(localImage('mcp-gateway'), 'mcp-gateway'),
    addonBuilder: publish(builder, 'addon-builder'),
  });
  for (const name of readdirSync(join(checkout, 'catalog/kits'))) {
    if (!IMAGES[`kits/${name}`]) continue;
    const file = join(checkout, 'catalog/kits', name, 'kit.json');
    writeJson(file, { ...readJson(file), image: publish(localImage(`kits/${name}`), `kits/${name}`) });
  }
});

/** Everything this run's Compose project made, found by its label; then the images and folders made above. */
after(() => {
  const label = `label=com.docker.compose.project=${RUN_ID}`;
  const list = (args) => lines(sh('docker', args).out);
  const containers = list(['ps', '-aq', '--filter', label]);
  if (containers.length) sh('docker', ['rm', '-f', '-v', ...containers]);
  for (const kind of ['volume', 'network']) {
    const ids = list([kind, 'ls', '-q', '--filter', label]);
    if (ids.length) sh('docker', [kind, 'rm', ...ids]);
  }
  // Built by this project's Compose: dev and the sidecar, also the builds --recreate left untagged.
  const built = [
    ...list(['images', '-q', '--filter', label]),
    ...list(['images', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=${RUN_ID}[-_]*`]),
    // The devcontainer CLI's own tag when it renumbers the container user to the host's.
    ...list(['images', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=vsc-${RUN_ID}-project-*`]),
  ];
  // By tag first, then what is still there by id.
  for (const ref of [...new Set(built)].reverse()) sh('docker', ['rmi', ref]);
  for (const ref of [...new Set(createdTags)].reverse()) sh('docker', ['rmi', ref]);
  sh('docker', ['rm', '-f', '-v', REGISTRY_NAME]);
  if (!registryImageWasPresent) sh('docker', ['rmi', REGISTRY_IMAGE]);
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
});

// ---------- The tests, in order ----------

test('empty folder: the skill\'s commands adopt frontend-development, and `H up` starts the stack', async () => {
  assert.deepEqual(readdirSync(projectDir), []);
  const facts = H('resolve-target', projectDir);
  assert.equal(facts.isGitRepo, false);
  git(projectDir, 'init', '-q');
  assert.equal(H('check').repo, checkout);

  assert.equal(H('toolchains', '--dir', projectDir).ambiguous, true, 'an empty folder names no Toolchain');
  const offered = H('presets').presets.find((p) => p.name === PRESET);
  assert.deepEqual(offered.problems, []);
  assert.equal(offered.toolchain, 'node');
  assert.deepEqual(offered.kits, ['playwright']);
  assert.ok(offered.addons.some((e) => e.requiresKit === 'playwright'));
  assert.deepEqual(H('kits').kits.find((k) => k.name === 'playwright').problems ?? [], []);

  const adopted = H('adopt-presets', projectDir, PRESET);
  assert.equal(adopted.toolchain, 'node');
  assert.equal(adopted.addonsPatEnvVar, null, 'the Preset needs no token');

  const assembled = H('assemble', adopted.toolchain, projectDir, '--image', toolchainImage);
  assert.deepEqual([...assembled.kits].sort(), ['claude', 'codex', 'playwright']);
  assert.deepEqual(assembled.sidecars, ['playwright']);
  H('validate', projectDir);

  const up = H('up', projectDir);
  assert.equal(up.drifted, undefined);
  devId = containerId('dev');
  assert.equal(up.containerId, devId);
  await assertSidecarWithDev();

  assert.deepEqual(facts.lockfiles, []);
  H('first-lockfile', projectDir);
  assert.ok(existsSync(join(projectDir, 'pnpm-lock.yaml')));
});

test('playwright-cli in dev opens a page served on dev\'s 127.0.0.1', () => {
  writeFileSync(
    join(projectDir, 'page.mjs'),
    `import http from 'node:http';
http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>${PAGE_TITLE}</title>'); })
  .listen(5173, '127.0.0.1');
`,
  );
  assertPageOpens();
  // The Preset's Add-ons were rendered from the fixtures.
  assert.match(devOk('cat /etc/claude-code/.claude/skills/playwright-cli/SKILL.md'), /fixture of microsoft\/playwright-cli/);
  assert.match(devOk('cat /etc/codex/skills/security-audit/SKILL.md'), /fixture of cloudflare\/security-audit-skill/);
});

test('after `H up --recreate` the page still opens, with the browser sidecar healthy', async () => {
  const previous = devId;
  H('up', projectDir, '--recreate');
  devId = containerId('dev');
  assert.notEqual(devId, previous, 'dev must have been recreated');
  await assertSidecarWithDev();
  assertPageOpens();
});

test('a second plain `H up` regenerates nothing and leaves git status unchanged', () => {
  // The test's own baseline commit; the skill never commits.
  git(projectDir, 'add', '-A');
  git(projectDir, 'commit', '-q', '-m', 'set up');
  const status = () => git(projectDir, 'status', '--porcelain', '--untracked-files=all');
  assert.equal(status(), '');

  const up = H('up', projectDir);
  assert.equal(up.regenerated, false);
  assert.equal(up.drifted, undefined);
  assert.equal(up.containerId, devId);
  assert.equal(status(), '');
  H('validate', projectDir);
});

test('`H status` sees that the running container has the current configuration', () => {
  const { container } = H('status', projectDir, '--skip-image-check');
  assert.equal(container.found, true);
  assert.deepEqual({ pendingRecreate: container.pendingRecreate, reasons: container.reasons, unknown: container.unknown }, { pendingRecreate: false, reasons: [], unknown: [] });
});

test('an egress domain allowed, then disallowed, applies at `H up --recreate`', async () => {
  const manifestFile = join(projectDir, '.devcontainer/addons.json');
  assert.equal(connectStatus(PROBE_DOMAIN), '403');
  const original = readFileSync(manifestFile, 'utf8');

  writeJson(manifestFile, { ...readJson(manifestFile), egress: [PROBE_DOMAIN] });
  assert.equal(H('status', projectDir, '--skip-image-check').container.pendingRecreate, true);
  H('up', projectDir, '--recreate');
  devId = containerId('dev');
  await assertSidecarWithDev();
  assert.equal(connectStatus(PROBE_DOMAIN), '200');

  writeFileSync(manifestFile, original);
  H('up', projectDir, '--recreate');
  devId = containerId('dev');
  await assertSidecarWithDev();
  assert.equal(connectStatus(PROBE_DOMAIN), '403');
});

test('a Kit added to addons.json alone is in the running stack after `H up --recreate`', async () => {
  const manifestFile = join(projectDir, '.devcontainer/addons.json');
  const manifest = readJson(manifestFile);
  const lockedBefore = readJson(join(projectDir, '.devcontainer/addons.lock.json'));
  assert.notEqual(devExec('command -v wrangler').code, 0);
  writeJson(manifestFile, { ...manifest, kits: [...manifest.kits, { name: 'cloudflare' }] });

  const up = H('up', projectDir, '--recreate');
  assert.equal(up.regenerated, true);
  assert.ok(up.changed.includes('.devcontainer/Dockerfile'), JSON.stringify(up.changed));
  devId = containerId('dev');
  await assertSidecarWithDev();

  devOk('wrangler --version');
  assert.match(devOk('env'), /^CLOUDFLARE_API_TOKEN=proxy-managed$/m);
  // The running Egress Proxy has the Kit's route: it names the token that the route lacks.
  assert.ok(JSON.parse(devOk('curl -fsS --noproxy "*" http://egress-proxy:8080/status')).missingSecrets.includes('CLOUDFLARE_API_TOKEN'));
  await waitHealthy('egress-proxy');
  assertPageOpens();

  const locked = readJson(join(projectDir, '.devcontainer/addons.lock.json'));
  for (const name of Object.keys(lockedBefore.kits)) assert.deepEqual(locked.kits[name], lockedBefore.kits[name], `${name} must stay as pinned`);
  assert.deepEqual(locked.images, { ...lockedBefore.images, mcpGateway: locked.images.mcpGateway });
  H('validate', projectDir);
});

// Known fault of the `cloudflare` Kit, older than this test: its MCP server does not install, because
// pnpm's `trustPolicy: no-downgrade` (ADR-0001) refuses a dependency (undici@5.29.0), and the MCP
// Gateway exits. It runs as `todo`, so it reports the fault without failing the suite.
test('the added Kit\'s MCP server is served by the MCP Gateway', { todo: 'cloudflare Kit: @cloudflare/mcp-server-cloudflare@0.2.0 does not install' }, async () => {
  await waitHealthy('mcp-gateway');
});

test('a removed Kit leaves the stack: `H up` after an assemble asks for a recreate, which removes its services', async () => {
  const manifestFile = join(projectDir, '.devcontainer/addons.json');
  const manifest = readJson(manifestFile);
  assert.equal(containerIds('mcp-gateway').length, 1);
  writeJson(manifestFile, { ...manifest, kits: manifest.kits.filter((k) => k.name !== 'cloudflare') });
  H('assemble', projectDir);
  const plain = H('up', projectDir);
  assert.deepEqual([plain.containerId, plain.regenerated, plain.needsRecreate], [devId, false, true]);

  assert.deepEqual(H('up', projectDir, '--recreate').removedServices, ['mcp-gateway']);
  devId = containerId('dev');
  assert.deepEqual(containerIds('mcp-gateway'), []);
  await assertSidecarWithDev();
  assert.notEqual(devExec('command -v wrangler').code, 0);
  assertPageOpens();
  assert.equal(H('up', projectDir).needsRecreate, undefined);
});
