// Tier 1 unit & contract tests for Ticket 05: slim base/ and selectable Agent Kits (kits/claude, kits/codex).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;

test('base/ is slim: no claude/codex files, no yolo wrappers, no Agent egress domains in extensions/base.json', () => {
  for (const removed of [
    'base/claude',
    'base/codex',
    'base/bin/claude-yolo',
    'base/bin/codex-yolo',
  ]) {
    assert.ok(!existsSync(join(REPO, removed)), `${removed} must be extracted out of base/`);
  }

  for (const kept of [
    'base/install.sh',
    'base/post-start.sh',
    'base/vscode/dev-setup-scrub.sh',
    'base/mcp/check-secrets.sh',
    'base/git/gitconfig',
  ]) {
    assert.ok(existsSync(join(REPO, kept)), `${kept} must remain in base/`);
  }

  const baseInstall = readFileSync(join(REPO, 'base/install.sh'), 'utf8');
  assert.doesNotMatch(baseInstall, /claude|codex/i, 'base/install.sh must not reference claude or codex');
  const syntax = spawnSync('sh', ['-n', join(REPO, 'base/install.sh')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `base/install.sh syntax error: ${syntax.stderr}`);

  const baseManifest = JSON.parse(readFileSync(join(REPO, 'extensions/base.json'), 'utf8'));
  for (const domain of ['anthropic.com', 'claude.ai', 'claude.com', 'openai.com', 'chatgpt.com']) {
    assert.ok(!baseManifest.egress.includes(domain), `extensions/base.json must not include Agent domain ${domain}`);
  }
  assert.equal(baseManifest.egress[0], 'registry.npmjs.org');
  assert.ok(baseManifest.egress.includes('github.com'));
});

test('kits/claude and kits/codex declare pinned binary, wrapper, policy, loginVolume, and egress domains', () => {
  const dockerfile = readFileSync(join(REPO, 'variants/node/Dockerfile'), 'utf8');
  const expected = {
    claude: {
      pkg: '@anthropic-ai/claude-code',
      arg: 'CLAUDE_CODE_VERSION',
      wrapper: 'bin/claude-yolo',
      policy: 'managed-settings.json',
      volumeName: 'claude-login',
      egress: ['anthropic.com', 'claude.ai', 'claude.com'],
    },
    codex: {
      pkg: '@openai/codex',
      arg: 'CODEX_VERSION',
      wrapper: 'bin/codex-yolo',
      policy: 'config.toml',
      volumeName: 'codex-login',
      egress: ['openai.com', 'chatgpt.com'],
    },
  };

  for (const [name, spec] of Object.entries(expected)) {
    const kitDir = join(REPO, 'kits', name);
    const kit = JSON.parse(readFileSync(join(kitDir, 'kit.json'), 'utf8'));
    assert.equal(kit.name, name);
    assert.equal(kit.agent, name);
    assert.equal(kit.package, spec.pkg);
    assert.match(kit.version, /^\d+\.\d+\.\d+$/);
    assert.ok(
      dockerfile.includes(`ARG ${spec.arg}=${kit.version}`),
      `kits/${name}/kit.json version (${kit.version}) must match variants/node/Dockerfile ARG ${spec.arg}`,
    );
    assert.equal(kit.installScript, './install.sh');
    assert.equal(kit.wrapper, `./${spec.wrapper}`);
    assert.equal(kit.policyTemplate, `./${spec.policy}`);
    assert.equal(kit.loginVolume?.name, spec.volumeName);
    assert.deepEqual(kit.egress, spec.egress);

    const installPath = join(kitDir, 'install.sh');
    assert.ok(existsSync(installPath), `kits/${name}/install.sh must exist`);
    assert.ok((statSync(installPath).mode & 0o111) !== 0, `kits/${name}/install.sh must be executable`);
    const shCheck = spawnSync('sh', ['-n', installPath], { encoding: 'utf8' });
    assert.equal(shCheck.status, 0, `kits/${name}/install.sh: ${shCheck.stderr}`);

    const wrapperPath = join(kitDir, spec.wrapper);
    assert.ok(existsSync(wrapperPath), `kits/${name}/${spec.wrapper} must exist`);
    assert.ok((statSync(wrapperPath).mode & 0o111) !== 0, `kits/${name}/${spec.wrapper} must be executable`);

    assert.ok(existsSync(join(kitDir, spec.policy)), `kits/${name}/${spec.policy} must exist`);
  }

  // variants/node/Dockerfile composes selected Agent Kits via AGENT_KITS build arg.
  assert.match(dockerfile, /ARG AGENT_KITS="claude codex"/);
  assert.match(dockerfile, /source=kits/);
  assert.match(dockerfile, /kits\/claude\/install\.sh/);
  assert.match(dockerfile, /kits\/codex\/install\.sh/);
});

test('render-extensions --agent-kits selects only the chosen Agent Kit egress domains and fails closed on unknown kits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-setup-agent-kits-'));
  try {
    mkdirSync(join(dir, '.devcontainer'), { recursive: true });
    const tpl = await runSkill(
      ['render-template', 'node', dir, '--image', IMAGE, '--option', 'githubRepo=ValeriD/demo', '--replace'],
      { repo: REPO },
    );
    assert.equal(tpl.code, 0, JSON.stringify(tpl.doc));

    // Claude-only selection: anthropic/claude domains allowed, openai/chatgpt absent, generated/codex omitted.
    const claudeOnly = await runSkill(
      ['render-extensions', dir, '--agent-kits', 'claude'],
      { repo: REPO },
    );
    assert.equal(claudeOnly.code, 0, JSON.stringify(claudeOnly.doc));
    assert.ok(existsSync(join(dir, '.devcontainer/generated/claude/managed-settings.json')));
    assert.ok(!existsSync(join(dir, '.devcontainer/generated/codex')), 'claude-only must not emit generated/codex');
    const claudeProxy = JSON.parse(readFileSync(join(dir, '.devcontainer/generated/egress-proxy.json'), 'utf8'));
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com']) {
      assert.ok(claudeProxy.allowDomains.includes(d), `claude-only must allow ${d}`);
    }
    for (const d of ['openai.com', 'chatgpt.com']) {
      assert.ok(!claudeProxy.allowDomains.includes(d), `claude-only must not allow ${d}`);
    }

    // Codex-only selection: openai/chatgpt allowed, anthropic/claude absent, generated/claude omitted.
    const codexOnly = await runSkill(
      ['render-extensions', dir, '--agent-kits', 'codex'],
      { repo: REPO },
    );
    assert.equal(codexOnly.code, 0, JSON.stringify(codexOnly.doc));
    assert.ok(existsSync(join(dir, '.devcontainer/generated/codex/config.toml')));
    assert.ok(!existsSync(join(dir, '.devcontainer/generated/claude')), 'codex-only must not emit generated/claude');
    const codexProxy = JSON.parse(readFileSync(join(dir, '.devcontainer/generated/egress-proxy.json'), 'utf8'));
    for (const d of ['openai.com', 'chatgpt.com']) {
      assert.ok(codexProxy.allowDomains.includes(d), `codex-only must allow ${d}`);
    }
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com']) {
      assert.ok(!codexProxy.allowDomains.includes(d), `codex-only must not allow ${d}`);
    }

    // Default (no --agent-kits): includes both claude and codex for backwards compatibility.
    const both = await runSkill(['render-extensions', dir], { repo: REPO });
    assert.equal(both.code, 0, JSON.stringify(both.doc));
    const bothProxy = JSON.parse(readFileSync(join(dir, '.devcontainer/generated/egress-proxy.json'), 'utf8'));
    for (const d of ['anthropic.com', 'claude.ai', 'claude.com', 'openai.com', 'chatgpt.com']) {
      assert.ok(bothProxy.allowDomains.includes(d), `default render-extensions must allow ${d}`);
    }

    // Unknown kit fails closed.
    await assert.rejects(
      () => runSkill(['render-extensions', dir, '--agent-kits', 'claude,bogus'], { repo: REPO }),
      /unknown agent kit|bogus/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
