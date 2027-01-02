// Tier 1 unit & contract tests for Ticket 05: slim core/base/ and selectable Agent Kits (catalog/kits/claude, catalog/kits/codex).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKit } from '../skills/dev-container/scripts/assembler.mjs';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;

test('core/base/ is slim: no claude/codex files, no yolo wrappers, no Agent egress domains in core/base/addons.json', () => {
  for (const removed of [
    'core/base/claude',
    'core/base/codex',
    'core/base/bin/claude-yolo',
    'core/base/bin/codex-yolo',
  ]) {
    assert.ok(!existsSync(join(REPO, removed)), `${removed} must be extracted out of core/base/`);
  }

  for (const kept of [
    'core/base/install.sh',
    'core/base/post-start.sh',
    'core/base/vscode/dev-setup-scrub.sh',
    'core/base/mcp/check-secrets.sh',
    'core/base/git/gitconfig',
  ]) {
    assert.ok(existsSync(join(REPO, kept)), `${kept} must remain in core/base/`);
  }

  const baseInstall = readFileSync(join(REPO, 'core/base/install.sh'), 'utf8');
  assert.doesNotMatch(baseInstall, /claude|codex/i, 'core/base/install.sh must not reference claude or codex');
  const syntax = spawnSync('sh', ['-n', join(REPO, 'core/base/install.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `core/base/install.sh syntax error: ${syntax.stderr}`);

  const baseManifest = JSON.parse(readFileSync(join(REPO, 'core/base/addons.json'), 'utf8'));
  for (const domain of ['anthropic.com', 'claude.ai', 'claude.com', 'openai.com', 'chatgpt.com']) {
    assert.ok(!baseManifest.egress.includes(domain), `core/base/addons.json must not include Agent domain ${domain}`);
  }
  assert.equal(baseManifest.egress[0], 'registry.npmjs.org');
  assert.ok(baseManifest.egress.includes('github.com'));
});

test('catalog/kits/claude and catalog/kits/codex are FROM scratch overlays, legacy installers are removed, and catalog/toolchains/node is pure', () => {
  const nodeDockerfile = readFileSync(join(REPO, 'catalog/toolchains/node/Dockerfile'), 'utf8');
  assert.doesNotMatch(
    nodeDockerfile,
    /CLAUDE_CODE_VERSION|CODEX_VERSION|AGENT_KITS|kits\/claude|kits\/codex/,
    'catalog/toolchains/node/Dockerfile must not bake in Agent Kits',
  );
  assert.match(nodeDockerfile, /ARG PNPM_VERSION=/);
  assert.match(nodeDockerfile, /base\/install\.sh/);

  const overlayCheckSyntax = spawnSync('sh', ['-n', join(REPO, 'scripts/check-kit-image.sh')], { encoding: 'utf8' });
  assert.equal(overlayCheckSyntax.status, 0, `scripts/check-kit-image.sh syntax error: ${overlayCheckSyntax.stderr}`);

  const expected = {
    claude: {
      wrapper: 'bin/claude-yolo',
      policy: 'managed-settings.json',
      volumeName: 'claude-login',
      volumeTarget: '.claude',
      egress: ['anthropic.com', 'claude.ai', 'claude.com'],
    },
    codex: {
      wrapper: 'bin/codex-yolo',
      policy: 'config.toml',
      volumeName: 'codex-login',
      volumeTarget: '.codex',
      egress: ['openai.com', 'chatgpt.com'],
    },
  };

  for (const [name, spec] of Object.entries(expected)) {
    const kitDir = join(REPO, 'catalog/kits', name);
    assert.ok(!existsSync(join(kitDir, 'install.sh')), `catalog/kits/${name}/install.sh must be removed`);

    const kit = loadKit(REPO, name);
    assert.equal(kit.name, name);
    assert.equal(kit.type, 'agent');
    assert.match(kit.version, /^\d+\.\d+\.\d+$/);
    assert.equal(
      kit.image,
      `ghcr.io/valerid/dev-setup/kits/${name}:${kit.version}`,
      `catalog/kits/${name}/kit.json image must match ${name}:${kit.version}`,
    );

    const kitDockerfile = readFileSync(join(kitDir, 'Dockerfile'), 'utf8');
    assert.match(kitDockerfile, /^FROM scratch$/m, `catalog/kits/${name}/Dockerfile must end in FROM scratch`);

    assert.deepEqual(kit.loginVolume, { name: spec.volumeName, target: spec.volumeTarget });
    assert.equal(kit.policyPath, `/etc/dev-setup/kits/${name}/${spec.policy}`);
    assert.deepEqual(kit.egress, spec.egress);

    const wrapperPath = join(kitDir, spec.wrapper);
    assert.ok(existsSync(wrapperPath), `catalog/kits/${name}/${spec.wrapper} must exist`);
    assert.ok((statSync(wrapperPath).mode & 0o111) !== 0, `catalog/kits/${name}/${spec.wrapper} must be executable`);

    assert.ok(existsSync(join(kitDir, spec.policy)), `catalog/kits/${name}/${spec.policy} must exist`);
  }
});

test('assemble --kits selects only the chosen Agent Kit overlays and egress domains and fails closed on unknown kits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-setup-agent-kits-'));
  const pinnedKits = makePinnedKitsDir(REPO);
  const proxyImg = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
  const extBuilderImg = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
  const baseArgs = ['assemble', 'node', dir, '--image', IMAGE, '--egress-proxy-image', proxyImg, '--addon-builder-image', extBuilderImg];
  try {
    // Claude-only selection: anthropic/claude domains allowed, openai/chatgpt absent, codex overlay omitted.
    const claudeOnly = await runSkill([...baseArgs, '--kits', 'claude'], { repo: REPO, kitsDir: pinnedKits });
    assert.equal(claudeOnly.code, 0, JSON.stringify(claudeOnly.doc));
    const claudeDf = readFileSync(join(dir, '.devcontainer/Dockerfile'), 'utf8');
    assert.match(claudeDf, /kits\/claude:/);
    assert.doesNotMatch(claudeDf, /kits\/codex:/, 'claude-only must omit codex overlay');
    const claudeProxy = JSON.parse(readFileSync(join(dir, '.devcontainer/egress-proxy.json'), 'utf8'));
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com']) {
      assert.ok(claudeProxy.allowDomains.includes(d), `claude-only must allow ${d}`);
    }
    for (const d of ['openai.com', 'chatgpt.com']) {
      assert.ok(!claudeProxy.allowDomains.includes(d), `claude-only must not allow ${d}`);
    }

    // Codex-only selection: openai/chatgpt allowed, anthropic/claude absent, claude overlay omitted.
    const codexOnly = await runSkill([...baseArgs, '--kits', 'codex'], { repo: REPO, kitsDir: pinnedKits });
    assert.equal(codexOnly.code, 0, JSON.stringify(codexOnly.doc));
    const codexDf = readFileSync(join(dir, '.devcontainer/Dockerfile'), 'utf8');
    assert.match(codexDf, /kits\/codex:/);
    assert.doesNotMatch(codexDf, /kits\/claude:/, 'codex-only must omit claude overlay');
    const codexProxy = JSON.parse(readFileSync(join(dir, '.devcontainer/egress-proxy.json'), 'utf8'));
    for (const d of ['openai.com', 'chatgpt.com']) {
      assert.ok(codexProxy.allowDomains.includes(d), `codex-only must allow ${d}`);
    }
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com']) {
      assert.ok(!codexProxy.allowDomains.includes(d), `codex-only must not allow ${d}`);
    }

    // The choice is saved: a later run without --kits keeps it.
    const again = await runSkill(baseArgs, { repo: REPO, kitsDir: pinnedKits });
    assert.equal(again.code, 0, JSON.stringify(again.doc));
    assert.deepEqual(again.doc.agents, ['codex']);

    // Default (no --kits, nothing saved): includes both claude and codex.
    const fresh = join(dir, 'fresh');
    mkdirSync(fresh);
    const both = await runSkill(baseArgs.map((a) => (a === dir ? fresh : a)), { repo: REPO, kitsDir: pinnedKits });
    assert.equal(both.code, 0, JSON.stringify(both.doc));
    const bothProxy = JSON.parse(readFileSync(join(fresh, '.devcontainer/egress-proxy.json'), 'utf8'));
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com', 'openai.com', 'chatgpt.com']) {
      assert.ok(bothProxy.allowDomains.includes(d), `default assemble must allow ${d}`);
    }

    // Unknown kit fails closed.
    const bad = await runSkill([...baseArgs, '--kits', 'claude,bogus'], { repo: REPO, kitsDir: pinnedKits });
    assert.equal(bad.code, 1);
    assert.equal(bad.doc.ok, false);
    assert.ok(bad.doc.problems?.some((p) => /unknown kit "bogus"/i.test(p)), JSON.stringify(bad.doc));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});

test('scripts/check-kit-image.sh enforces allowed prefixes, zero setuid, valid symlinks, and rejects broken/escaping symlinks', () => {
  const script = join(REPO, 'scripts/check-kit-image.sh');
  const check = (kit, tarList) =>
    spawnSync('sh', [script, '--tar-list', kit], { input: tarList, encoding: 'utf8' });

  // Valid overlay with file, config, and valid internal symlink passes.
  const ok = check('claude', [
    'drwxr-xr-x root/root 0 2026-01-01 00:00 usr/local/bin/',
    '-rwxr-xr-x root/root 100 2026-01-01 00:00 usr/local/bin/claude',
    '-rw-r--r-- root/root 42 2026-01-01 00:00 etc/dev-setup/kits/claude/managed-settings.json',
    'lrwxrwxrwx root/root 0 2026-01-01 00:00 opt/dev-setup/kits/claude/bin -> /usr/local/bin/claude',
    '',
  ].join('\n'));
  assert.equal(ok.status, 0, ok.stderr);

  // Disallowed path outside the three prefixes fails.
  const badPath = check('claude', '-rw-r--r-- root/root 10 2026-01-01 00:00 etc/passwd\n');
  assert.notEqual(badPath.status, 0);
  assert.match(badPath.stderr, /outside allowed prefixes/);

  // Setuid bit fails.
  const setuid = check('claude', '-rwsr-xr-x root/root 10 2026-01-01 00:00 usr/local/bin/claude\n');
  assert.notEqual(setuid.status, 0);
  assert.match(setuid.stderr, /setuid\/setgid/);

  // Escaping symlink fails.
  const escapeLink = check('claude', 'lrwxrwxrwx root/root 0 2026-01-01 00:00 usr/local/bin/evil -> /etc/shadow\n');
  assert.notEqual(escapeLink.status, 0);
  assert.match(escapeLink.stderr, /escapes allowed prefixes/);

  // Broken symlink inside allowed prefix fails.
  const brokenLink = check('claude', 'lrwxrwxrwx root/root 0 2026-01-01 00:00 usr/local/bin/dangling -> /opt/dev-setup/kits/claude/missing\n');
  assert.notEqual(brokenLink.status, 0);
  assert.match(brokenLink.stderr, /broken symlink/);

  // Empty overlay fails.
  const empty = check('claude', 'drwxr-xr-x root/root 0 2026-01-01 00:00 usr/local/bin/\n');
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /contains no files/);
});
