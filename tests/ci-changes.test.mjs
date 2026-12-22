// Change detection script (`scripts/ci-changes.sh`): dynamically discovers
// Toolchains, Kit Images, sidecars, and addon-builder and emits unified JSON
// matrices + boolean guards for CI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/ci-changes.sh');

function runChanges(env) {
  const res = spawnSync('sh', [script], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  const out = {};
  for (const line of res.stdout.trim().split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return {
    images: JSON.parse(out.images),
    has_images: out.has_images,
    run_smoke: out.run_smoke,
    publish_images: JSON.parse(out.publish_images),
    has_publish_images: out.has_publish_images,
    publish_kits: JSON.parse(out.publish_kits),
    has_publish_kits: out.has_publish_kits,
  };
}

function withToolchains(names, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-toolchains-'));
  try {
    for (const name of names) {
      mkdirSync(join(dir, name), { recursive: true });
      writeFileSync(join(dir, name, 'Dockerfile'), 'FROM scratch\n');
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('docs and Tier-1-only changes trigger zero Docker builds or smoke runs', () => {
  const r = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: [
      'README.md',
      'CONTEXT.md',
      'docs/adr/0006.md',
      'catalog/presets/engineering-workflow.json',
      'renovate.json',
      'scripts/check-pins.sh',
      'tests/pins.test.mjs',
      'tests/ci-changes.test.mjs',
      'tests/renovate.test.mjs',
    ].join('\n'),
  });
  assert.deepEqual(r, {
    images: [],
    has_images: 'false',
    run_smoke: 'false',
    publish_images: [],
    has_publish_images: 'false',
    publish_kits: [],
    has_publish_kits: 'false',
  });
});

test('per-toolchain Dockerfile change on main only builds/publishes that toolchain and runs smoke', () => {
  withToolchains(['node', 'python'], (toolchainsDir) => {
    const r = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      TOOLCHAINS_DIR: toolchainsDir,
      CHANGED_FILES: 'catalog/toolchains/python/Dockerfile',
    });
    assert.deepEqual(r.images, ['toolchain/python']);
    assert.deepEqual(r.publish_images, ['toolchain/python']);
    assert.deepEqual(r.publish_kits, []);
    assert.equal(r.has_images, 'true');
    assert.equal(r.has_publish_images, 'true');
    assert.equal(r.has_publish_kits, 'false');
    assert.equal(r.run_smoke, 'true');
  });
});

test('shared inputs (core/base/, .dockerignore) build/publish all toolchains and run smoke', () => {
  withToolchains(['go', 'node'], (toolchainsDir) => {
    for (const file of ['core/base/post-start.sh', 'core/base/addons.json', '.dockerignore']) {
      const r = runChanges({
        EVENT_NAME: 'push',
        REF: 'refs/heads/main',
        TOOLCHAINS_DIR: toolchainsDir,
        CHANGED_FILES: file,
      });
      assert.deepEqual(r.images, ['toolchain/go', 'toolchain/node'], file);
      assert.deepEqual(r.publish_images, ['toolchain/go', 'toolchain/node'], file);
      assert.deepEqual(r.publish_kits, [], file);
      assert.equal(r.run_smoke, 'true', file);
    }
  });
});

test('single kit change builds/publishes only that kit, rebuilds no Toolchain and runs smoke', () => {
  const r = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'catalog/kits/claude/Dockerfile',
  });
  assert.deepEqual(r.images, ['kit/claude']);
  assert.deepEqual(r.publish_images, ['kit/claude']);
  assert.deepEqual(r.publish_kits, ['claude']);
  assert.equal(r.has_publish_kits, 'true');
  assert.equal(r.run_smoke, 'true');

  const cf = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'catalog/kits/cloudflare/kit.json',
  });
  assert.deepEqual(cf.images, ['kit/cloudflare']);
  assert.deepEqual(cf.publish_images, ['kit/cloudflare']);
  assert.deepEqual(cf.publish_kits, ['cloudflare']);
  assert.equal(cf.run_smoke, 'true');
});

test('what the smoke tests assemble and boot runs smoke: every Kit file but its docs, and frontend-development', () => {
  const smoke = (CHANGED_FILES) => runChanges({ EVENT_NAME: 'pull_request', REF: 'refs/pull/1/merge', CHANGED_FILES }).run_smoke;
  for (const file of [
    'catalog/kits/playwright/kit.json',
    'catalog/kits/playwright/cli.config.json',
    'catalog/kits/playwright/pnpm-lock.yaml',
    'catalog/kits/codex/bin/codex-yolo',
    'catalog/presets/frontend-development.json',
    'tests/one-command-smoke.test.mjs',
  ]) assert.equal(smoke(file), 'true', file);
  for (const file of [
    'catalog/kits/playwright/README.md',
    'catalog/kits/_template/cli/kit.json',
    'catalog/presets/engineering-workflow.json',
    'catalog/presets/README.md',
  ]) assert.equal(smoke(file), 'false', file);
});

test('sidecar and addon-builder changes build/publish only that target and trigger smoke', () => {
  const proxy = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'core/egress-proxy/proxy.go',
  });
  assert.deepEqual(proxy.images, ['sidecar/egress-proxy']);
  assert.deepEqual(proxy.publish_images, ['sidecar/egress-proxy']);
  assert.equal(proxy.run_smoke, 'true');

  const ab = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'skills/dev-container/scripts/addons/install.mjs',
  });
  assert.deepEqual(ab.images, ['addon-builder']);
  assert.deepEqual(ab.publish_images, ['addon-builder']);
  assert.equal(ab.run_smoke, 'true');
});

test('check-kit-image.sh builds all kits on PR without publishing them on main', () => {
  const r = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'scripts/check-kit-image.sh',
  });
  assert.deepEqual(r.images, ['kit/claude', 'kit/cloudflare', 'kit/codex', 'kit/playwright']);
  assert.deepEqual(r.publish_images, []);
  assert.deepEqual(r.publish_kits, []);
  assert.equal(r.run_smoke, 'false');
});

test('smoke tests and runtime scripts run smoke without publishing images', () => {
  for (const file of [
    'tests/compose-smoke.test.mjs',
    'skills/dev-container/scripts/assembler.mjs',
    '.github/workflows/ci.yml',
  ]) {
    const r = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      CHANGED_FILES: file,
    });
    assert.deepEqual(r.images, [], file);
    assert.deepEqual(r.publish_images, [], file);
    assert.equal(r.run_smoke, 'true', file);
  }
});

test('pull_request never sets publish_images or publish_kits', () => {
  const r = runChanges({
    EVENT_NAME: 'pull_request',
    REF: 'refs/pull/42/merge',
    CHANGED_FILES: 'catalog/toolchains/node/Dockerfile\ncatalog/kits/claude/Dockerfile\ncore/egress-proxy/main.go\ncore/addon-builder/cli.mjs',
  });
  assert.deepEqual(r.images, ['toolchain/node', 'sidecar/egress-proxy', 'kit/claude', 'addon-builder']);
  assert.equal(r.has_images, 'true');
  assert.equal(r.run_smoke, 'true');
  assert.deepEqual(r.publish_images, []);
  assert.equal(r.has_publish_images, 'false');
  assert.deepEqual(r.publish_kits, []);
  assert.equal(r.has_publish_kits, 'false');
});

test('workflow_dispatch and missing/all-zero base treat everything as changed', () => {
  const expectedAll = [
    'toolchain/node',
    'sidecar/egress-proxy',
    'sidecar/mcp-gateway',
    'kit/claude',
    'kit/cloudflare',
    'kit/codex',
    'kit/playwright',
    'addon-builder',
  ];
  for (const env of [
    { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main' },
    { EVENT_NAME: 'push', REF: 'refs/heads/main', BEFORE: '0000000000000000000000000000000000000000' },
  ]) {
    const r = runChanges(env);
    assert.deepEqual(r.images, expectedAll);
    assert.deepEqual(r.publish_images, expectedAll);
    assert.deepEqual(r.publish_kits, ['claude', 'cloudflare', 'codex', 'playwright']);
    assert.equal(r.run_smoke, 'true');
  }
});

test('writes outputs to GITHUB_OUTPUT when set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-out-'));
  const outFile = join(dir, 'github_output');
  try {
    runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      CHANGED_FILES: 'catalog/toolchains/node/Dockerfile',
      GITHUB_OUTPUT: outFile,
    });
    const text = readFileSync(outFile, 'utf8');
    assert.match(text, /^images=\["toolchain\/node"\]$/m);
    assert.match(text, /^publish_images=\["toolchain\/node"\]$/m);
    assert.match(text, /^run_smoke=true$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
