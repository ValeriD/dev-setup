// Renovate config (ticket 11, SC-21): the regex managers match the real pin
// locations and Pinned Ref / Agent version updates are never auto-merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const config = JSON.parse(read('renovate.json'));
const manager = (dep) => config.customManagers.find((m) => m.depNameTemplate === dep || m.datasourceTemplate === dep);
const run = (m, text) => m.matchStrings.flatMap((s) => [...text.matchAll(new RegExp(s, 'g'))].map((x) => x.groups));
const patternMatches = (m, file) => m.managerFilePatterns.some((p) => new RegExp(p.slice(1, -1)).test(file));

test('regex managers match Dockerfile ARG pins across variants, Agent Kit overlays, and mcp-gateway', () => {
  const nodeDocker = read('catalog/toolchains/node/Dockerfile');
  const pnpmMgr = config.customManagers.find((x) => x.depNameTemplate === 'pnpm' && patternMatches(x, 'catalog/toolchains/node/Dockerfile'));
  assert.ok(pnpmMgr, 'pnpm manager should cover catalog/toolchains/node/Dockerfile');
  assert.ok(patternMatches(pnpmMgr, 'catalog/toolchains/python/Dockerfile'), 'pnpm should match multi-variant Dockerfiles');
  assert.ok(patternMatches(pnpmMgr, 'core/mcp-gateway/Dockerfile'), 'pnpm manager should cover core/mcp-gateway/Dockerfile');
  assert.ok(patternMatches(pnpmMgr, 'catalog/kits/cloudflare/Dockerfile'), 'pnpm manager should cover catalog/kits/cloudflare/Dockerfile');
  assert.ok(patternMatches(pnpmMgr, 'core/addon-builder/Dockerfile'), 'pnpm manager should cover core/addon-builder/Dockerfile');
  for (const file of ['catalog/toolchains/node/Dockerfile', 'core/mcp-gateway/Dockerfile', 'catalog/kits/cloudflare/Dockerfile', 'core/addon-builder/Dockerfile']) {
    const content = read(file);
    const [hit] = run(pnpmMgr, content);
    assert.ok(hit, file);
    assert.match(hit.currentValue, /^\d+\.\d+\.\d+$/);
    assert.ok(content.includes(`ARG PNPM_VERSION=${hit.currentValue}`));
  }

  for (const [dep, kitName] of [
    ['@anthropic-ai/claude-code', 'claude'],
    ['@openai/codex', 'codex'],
    ['wrangler', 'cloudflare'],
  ]) {
    const kitDockerfile = `catalog/kits/${kitName}/Dockerfile`;
    const kitJson = `catalog/kits/${kitName}/kit.json`;
    const m = config.customManagers.find((x) => x.depNameTemplate === dep && patternMatches(x, kitDockerfile));
    assert.ok(m, dep);
    assert.ok(patternMatches(m, kitJson), `${dep} should match ${kitJson}`);
    const dfHits = run(m, read(kitDockerfile));
    const jsonHits = run(m, read(kitJson));
    assert.equal(dfHits.length, 1, `${kitDockerfile} must have exactly 1 version match for ${dep}`);
    assert.equal(jsonHits.length, 1, `${kitJson} must have exactly 1 top-level version match for ${dep} (never nested extension versions)`);
    assert.match(dfHits[0].currentValue, /^\d+\.\d+\.\d+$/);
    assert.equal(dfHits[0].currentValue, jsonHits[0].currentValue, `${kitDockerfile} and ${kitJson} versions must match`);
  }

  const overlayMgr = config.customManagers.find((x) => x.datasourceTemplate === 'docker' && patternMatches(x, 'catalog/kits/claude/kit.json'));
  assert.ok(overlayMgr, 'Kit overlay docker digest manager should cover catalog/kits/*/kit.json');
  assert.ok(!patternMatches(overlayMgr, 'catalog/kits/_template/agent/kit.json'), 'overlay manager should ignore _template');
  for (const kitName of ['claude', 'codex', 'cloudflare']) {
    const [hit] = run(overlayMgr, read(`catalog/kits/${kitName}/kit.json`));
    assert.ok(hit, `overlay digest hit for ${kitName}`);
    assert.equal(hit.depName, `ghcr.io/valerid/dev-setup/kits/${kitName}`);
    assert.match(hit.currentDigest, /^sha256:[0-9a-f]{64}$/);
  }

  assert.doesNotMatch(nodeDocker, /CLAUDE_CODE_VERSION|CODEX_VERSION|AGENT_KITS/, 'catalog/toolchains/node/Dockerfile must stay pure (no baked-in Agents)');
});

test('docker:pinDigests is enabled for Dockerfile base images', () => {
  assert.ok(config.extends.includes('docker:pinDigests'));
});

test('regex managers match the workflow pins', () => {
  const ci = read('.github/workflows/ci.yml');
  const wf = '.github/workflows/ci.yml';
  for (const dep of ['@devcontainers/cli', 'pnpm']) {
    const m = config.customManagers.find((x) => x.depNameTemplate === dep && patternMatches(x, wf));
    assert.match(run(m, ci)[0].currentValue, /^\d+\.\d+\.\d+$/, dep);
  }
});

const CLI_FILES = ['.github/workflows/ci.yml', '.github/workflows/release.yml', 'skills/dev-container/scripts/docker.mjs', 'README.md'];

test('one manager updates the devcontainer CLI version in every file that pins it', () => {
  const managers = config.customManagers.filter((x) => x.depNameTemplate === '@devcontainers/cli');
  assert.equal(managers.length, 1);
  const versions = CLI_FILES.map((f) => {
    assert.ok(patternMatches(managers[0], f), f);
    const hits = run(managers[0], read(f));
    assert.ok(hits.length > 0, f);
    return [...new Set(hits.map((h) => h.currentValue))];
  });
  for (const v of versions) assert.deepEqual(v, versions[0]);
  assert.match(versions[0][0], /^\d+\.\d+\.\d+$/);
});

test('every file pinning the devcontainer CLI is covered by the manager', () => {
  const m = config.customManagers.find((x) => x.depNameTemplate === '@devcontainers/cli');
  // Files that mention the pin shape without pinning: this test, the config itself, and the agreement check.
  const self = new Set(['tests/renovate.test.mjs', 'renovate.json', 'skills/dev-container/scripts/test/helper.test.mjs']);
  // Tracked files only, so local worktrees and installed dependencies are not scanned.
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  const uncovered = tracked.filter((f) => !f.startsWith('.scratch/') && !self.has(f)).filter((f) => {
    const text = readFileSync(join(root, f));
    if (text.includes(0)) return false;
    return /@devcontainers\/cli@\d|CLI_VERSION:/.test(text.toString('utf8')) && !patternMatches(m, f);
  });
  assert.deepEqual(uncovered, []);
});

test('the cosign container pin in the skill helper is tracked with its tag and digest', () => {
  const file = 'skills/dev-container/scripts/docker.mjs';
  const m = config.customManagers.find((x) => x.datasourceTemplate === 'docker' && patternMatches(x, file));
  const hits = run(m, read(file));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].depName, 'ghcr.io/sigstore/cosign/cosign');
  assert.match(hits[0].currentValue, /^v\d+\.\d+\.\d+$/);
  assert.match(hits[0].currentDigest, /^sha256:[0-9a-f]{64}$/);
});

test('manifest manager extracts Pinned Ref SHAs and ignores other keys', () => {
  const m = manager('git-refs');
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const text = JSON.stringify({ addons: [
    { kind: 'skill', agents: ['claude'], source: { github: 'o/skills', path: 'x', sha: a } },
    { kind: 'plugin', agents: ['claude'], source: { marketplace: 'o/market', plugin: 'p', sha: b } },
    { kind: 'mcp', agents: ['claude'], name: 'n', source: { npm: 'pkg', version: '1.0.0' } },
  ] }, null, 2);
  assert.deepEqual(run(m, text).map((g) => [g.depName, g.currentDigest]), [['o/skills', a], ['o/market', b]]);
  for (const f of ['core/base/addons.json', 'catalog/toolchains/node/addons.json', 'catalog/presets/engineering-workflow.json']) {
    assert.ok(patternMatches(m, f), f);
  }
  const presetHits = run(m, read('catalog/presets/engineering-workflow.json'));
  assert.ok(presetHits.length > 0, 'catalog/presets/engineering-workflow.json should yield git-refs matches');
  assert.match(presetHits[0].currentDigest, /^[0-9a-f]{40}$/);
});

test('Pinned Ref and Agent version updates have auto-merge disabled', () => {
  assert.equal(config.automerge, false);
  const rules = config.packageRules;
  const off = (r) => r.automerge === false;
  assert.ok(rules.some((r) => r.matchManagers?.includes('custom.regex') && off(r)));
  assert.ok(rules.some((r) => r.matchDatasources?.includes('git-refs') && off(r)));
  assert.ok(rules.some((r) => ['@anthropic-ai/claude-code', '@openai/codex'].every((p) => r.matchPackageNames?.includes(p)) && off(r)));
  assert.ok(!rules.some((r) => r.automerge === true));
});

test('npm updates respect the 7 day release-age policy', () => {
  assert.equal(config.minimumReleaseAge, '7 days');
  assert.ok(config.packageRules.some((r) => r.matchDatasources?.includes('npm') && r.minimumReleaseAge === '7 days'));
});

test('ADR-0001 pnpm 7-day supply-chain policy stays in parity across all Dockerfiles, variant metadata, and Renovate', () => {
  const expectedDays = 7;
  const expectedMinutes = String(expectedDays * 24 * 60); // 10080
  assert.equal(config.minimumReleaseAge, `${expectedDays} days`);

  const requiredFlags = {
    pnpm_config_minimum_release_age: expectedMinutes,
    pnpm_config_minimum_release_age_strict: 'true',
    pnpm_config_trust_policy: 'no-downgrade',
    pnpm_config_strict_dep_builds: 'true',
    pnpm_config_block_exotic_subdeps: 'true',
  };

  for (const file of [
    'catalog/toolchains/node/Dockerfile',
    'core/mcp-gateway/Dockerfile',
    'catalog/kits/cloudflare/Dockerfile',
    'core/addon-builder/Dockerfile',
  ]) {
    const text = read(file);
    for (const [k, v] of Object.entries(requiredFlags)) {
      assert.ok(text.includes(`${k}=${v}`), `${file} is missing ADR-0001 policy ${k}=${v}`);
    }
  }

  const variantDc = read('catalog/toolchains/node/devcontainer.json');
  for (const [k, v] of Object.entries(requiredFlags)) {
    assert.ok(
      new RegExp(`"${k}"\\s*:\\s*"${v}"`).test(variantDc),
      `catalog/toolchains/node/devcontainer.json is missing ADR-0001 policy "${k}": "${v}"`,
    );
  }
});
