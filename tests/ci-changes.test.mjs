// Change detection script (modular-sandbox 08): dynamically discovers variants
// and sidecars and emits JSON matrices + boolean guards for CI.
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
    test_variants: JSON.parse(out.test_variants),
    publish_variants: JSON.parse(out.publish_variants),
    template_variants: JSON.parse(out.template_variants),
    publish_sidecars: JSON.parse(out.publish_sidecars),
    test_kits: JSON.parse(out.test_kits),
    publish_kits: JSON.parse(out.publish_kits),
    has_test_variants: out.has_test_variants,
    has_publish_variants: out.has_publish_variants,
    has_template_variants: out.has_template_variants,
    has_publish_sidecars: out.has_publish_sidecars,
    has_test_kits: out.has_test_kits,
    has_publish_kits: out.has_publish_kits,
    test_extension_builder: out.test_extension_builder,
    publish_extension_builder: out.publish_extension_builder,
  };
}

function withVariants(names, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-variants-'));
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

test('docs-only change triggers no matrix jobs', () => {
  const r = runChanges({
    EVENT_NAME: 'push',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'README.md\ndocs/adr/0006.md\n.scratch/notes.md',
  });
  assert.deepEqual(r, {
    test_variants: [],
    publish_variants: [],
    template_variants: [],
    publish_sidecars: [],
    test_kits: [],
    publish_kits: [],
    has_test_variants: 'false',
    has_publish_variants: 'false',
    has_template_variants: 'false',
    has_publish_sidecars: 'false',
    has_test_kits: 'false',
    has_publish_kits: 'false',
    test_extension_builder: 'false',
    publish_extension_builder: 'false',
  });
});

test('per-variant Dockerfile change on main only tests and publishes that variant', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    const r = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'variants/python/Dockerfile',
    });
    assert.deepEqual(r.test_variants, ['python']);
    assert.deepEqual(r.publish_variants, ['python']);
    assert.deepEqual(r.template_variants, ['python']);
    assert.deepEqual(r.publish_sidecars, []);
    assert.equal(r.has_test_variants, 'true');
    assert.equal(r.has_publish_variants, 'true');
    assert.equal(r.has_template_variants, 'true');
    assert.equal(r.has_publish_sidecars, 'false');
  });
});

test('per-variant template-only change on main publishes only that template, not the image', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    const r = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'templates/node/.devcontainer/devcontainer.json',
    });
    assert.deepEqual(r.test_variants, ['node']);
    assert.deepEqual(r.publish_variants, []);
    assert.deepEqual(r.template_variants, ['node']);
    assert.deepEqual(r.publish_sidecars, []);
    assert.equal(r.has_publish_variants, 'false');
    assert.equal(r.has_template_variants, 'true');
  });
});

test('shared inputs (base/, .dockerignore, extensions/) trigger all variants; single kit change only builds/publishes that kit', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    for (const file of ['base/install.sh', '.dockerignore', 'extensions/base.json']) {
      const r = runChanges({
        EVENT_NAME: 'push',
        REF: 'refs/heads/main',
        VARIANTS_DIR: variantsDir,
        CHANGED_FILES: file,
      });
      assert.deepEqual(r.test_variants, ['node', 'python'], file);
      assert.deepEqual(r.publish_variants, ['node', 'python'], file);
      assert.deepEqual(r.template_variants, ['node', 'python'], file);
      assert.deepEqual(r.publish_sidecars, [], file);
    }

    const kitChange = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'kits/claude/Dockerfile',
    });
    assert.deepEqual(kitChange.test_kits, ['claude']);
    assert.deepEqual(kitChange.publish_kits, ['claude']);
    assert.equal(kitChange.has_test_kits, 'true');
    assert.equal(kitChange.has_publish_kits, 'true');
    assert.deepEqual(kitChange.publish_variants, [], 'changing one Kit must not trigger Variant rebuilds');
    assert.deepEqual(kitChange.test_variants, [], 'changing one Kit must not trigger full Variant acceptance matrix (pins + build-kits cover it)');
    assert.deepEqual(kitChange.template_variants, ['node', 'python'], 'claude/codex kit changes republish templates');

    const schemaKitChange = runChanges({
      EVENT_NAME: 'pull_request',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'kits/playwright/kit.json',
    });
    assert.deepEqual(schemaKitChange.test_variants, [], 'service kit change relies on always-on pins Tier 1 job, not full Variant matrix');
    assert.deepEqual(schemaKitChange.publish_kits, []);

    const extBuilderChange = runChanges({
      EVENT_NAME: 'pull_request',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'skills/dev-container/scripts/pnpm-lock.yaml',
    });
    assert.equal(extBuilderChange.test_extension_builder, 'true', 'extension-builder lockfile changes must gate PRs');
    assert.equal(extBuilderChange.publish_extension_builder, 'false', 'PRs never publish extension-builder');

    const extBuilderMain = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'skills/dev-container/scripts/extensions/fetch.mjs',
    });
    assert.equal(extBuilderMain.test_extension_builder, 'true');
    assert.equal(extBuilderMain.publish_extension_builder, 'true');
    assert.deepEqual(extBuilderMain.template_variants, ['node', 'python']);
    assert.deepEqual(extBuilderMain.publish_variants, []);
  });
});

test('sidecar changes trigger that sidecar publish, variant tests, and (for egress-proxy) template republish', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    const ep = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'egress-proxy/proxy.go',
    });
    assert.deepEqual(ep.publish_sidecars, ['egress-proxy']);
    assert.equal(ep.has_publish_sidecars, 'true');
    assert.deepEqual(ep.test_variants, ['node', 'python']);
    assert.deepEqual(ep.publish_variants, []);
    assert.deepEqual(ep.template_variants, ['node', 'python']);
    assert.equal(ep.has_template_variants, 'true');

    const gw = runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      VARIANTS_DIR: variantsDir,
      CHANGED_FILES: 'mcp-gateway/server.mjs',
    });
    assert.deepEqual(gw.publish_sidecars, ['mcp-gateway']);
    assert.deepEqual(gw.test_variants, ['node', 'python']);
    assert.deepEqual(gw.publish_variants, []);
    assert.deepEqual(gw.template_variants, []);
  });
});

test('scripts/, tests/, skills/dev-container/, .github/, renovate.json, package.json run tests only', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    for (const file of ['scripts/check-pins.sh', 'tests/pins.test.mjs', 'skills/dev-container/scripts/commands.mjs', '.github/workflows/ci.yml', 'renovate.json', 'package.json']) {
      const r = runChanges({
        EVENT_NAME: 'push',
        REF: 'refs/heads/main',
        VARIANTS_DIR: variantsDir,
        CHANGED_FILES: file,
      });
      assert.deepEqual(r.test_variants, ['node', 'python'], file);
      assert.deepEqual(r.publish_variants, [], file);
      assert.deepEqual(r.template_variants, [], file);
      assert.deepEqual(r.publish_sidecars, [], file);
    }
  });
});

test('pull_request never sets publish or template outputs', () => {
  const r = runChanges({
    EVENT_NAME: 'pull_request',
    REF: 'refs/heads/main',
    CHANGED_FILES: 'variants/node/Dockerfile\negress-proxy/main.go\ntemplates/node/devcontainer-template.json',
  });
  assert.deepEqual(r.test_variants, ['node']);
  assert.deepEqual(r.publish_variants, []);
  assert.deepEqual(r.template_variants, []);
  assert.deepEqual(r.publish_sidecars, []);
  assert.equal(r.has_test_variants, 'true');
  assert.equal(r.has_publish_variants, 'false');
  assert.equal(r.has_template_variants, 'false');
  assert.equal(r.has_publish_sidecars, 'false');
});

test('schedule, workflow_dispatch, and missing/all-zero base treat everything as changed', () => {
  withVariants(['node', 'python'], (variantsDir) => {
    for (const env of [
      { EVENT_NAME: 'schedule', REF: 'refs/heads/main', VARIANTS_DIR: variantsDir },
      { EVENT_NAME: 'workflow_dispatch', REF: 'refs/heads/main', VARIANTS_DIR: variantsDir },
      { EVENT_NAME: 'push', REF: 'refs/heads/main', BEFORE: '0000000000000000000000000000000000000000', VARIANTS_DIR: variantsDir },
      { EVENT_NAME: 'push', REF: 'refs/heads/main', BEFORE: '', VARIANTS_DIR: variantsDir },
    ]) {
      const r = runChanges(env);
      assert.deepEqual(r.test_variants, ['node', 'python']);
      assert.deepEqual(r.publish_variants, ['node', 'python']);
      assert.deepEqual(r.template_variants, ['node', 'python']);
      assert.deepEqual(r.publish_sidecars, ['egress-proxy', 'mcp-gateway']);
      assert.equal(r.has_publish_sidecars, 'true');
    }
  });
  // Default VARIANTS_DIR discovers real repo variants (at least node) and overlay kits (skipping _template).
  const repoRun = runChanges({ EVENT_NAME: 'schedule', REF: 'refs/heads/main' });
  assert.ok(repoRun.test_variants.includes('node'));
  assert.deepEqual(repoRun.test_kits, ['claude', 'cloudflare', 'codex']);
  assert.deepEqual(repoRun.publish_kits, ['claude', 'cloudflare', 'codex']);
  assert.equal(repoRun.publish_extension_builder, 'true');
});

test('writes outputs to GITHUB_OUTPUT when set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-changes-out-'));
  try {
    const outFile = join(dir, 'github_output');
    runChanges({
      EVENT_NAME: 'push',
      REF: 'refs/heads/main',
      CHANGED_FILES: 'variants/node/Dockerfile',
      GITHUB_OUTPUT: outFile,
    });
    const text = readFileSync(outFile, 'utf8');
    assert.match(text, /^publish_variants=\["node"\]$/m);
    assert.match(text, /^has_publish_variants=true$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
