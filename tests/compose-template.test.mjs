// Tier 1 contract tests for the Compose Node Template, base git routing, and
// rootless devcontainer hardening (Ticket 02: static security & shell-syntax guards).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../skills/dev-container/scripts/commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;

test('templates/node renders Compose hardening, Base allowlist sync, and repo-scoped GitHub route', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-setup-tpl-'));
  try {
    const res = await run(
      ['render-template', 'node', dir, '--image', IMAGE, '--option', 'patEnvVar=MY_REPO_PAT', '--option', 'githubRepo=ValeriD/demo-app'],
      { repo: REPO },
    );
    assert.equal(res.code, 0, JSON.stringify(res.doc));

    const compose = readFileSync(join(dir, '.devcontainer/docker-compose.yml'), 'utf8');
    const dc = readFileSync(join(dir, '.devcontainer/devcontainer.json'), 'utf8');
    const proxyCfgText = readFileSync(join(dir, '.devcontainer/generated/egress-proxy.json'), 'utf8');

    assert.doesNotMatch(proxyCfgText, /\$\{templateOption:/, 'egress-proxy.json has unrendered placeholder');

    // devcontainer.json targets Compose service `dev` with no real secrets.
    assert.match(dc, /"dockerComposeFile"\s*:\s*"docker-compose\.yml"/);
    assert.match(dc, /"service"\s*:\s*"dev"/);
    assert.doesNotMatch(dc, /MY_REPO_PAT|DEV_SETUP_GITHUB_PAT/);

    // Networks: sandbox-net is internal: true; egress-net is external-facing.
    assert.match(compose, /sandbox-net:\s*\n\s+internal:\s*true/);
    assert.match(compose, /egress-net:\s*\n\s+internal:\s*false/);

    // Per-service secret isolation: real PAT only in egress-proxy, placeholder in dev.
    const [proxySection, devSection] = compose.split(/\n  dev:\n/);
    assert.ok(proxySection && devSection, 'compose must define egress-proxy and dev services');
    assert.match(proxySection, /DEV_SETUP_GITHUB_PAT:\s*\$\{MY_REPO_PAT:-\}/);
    assert.doesNotMatch(devSection, /MY_REPO_PAT/);
    assert.match(devSection, /DEV_SETUP_GITHUB_PAT:\s*proxy-managed/);

    // dev hardening: user node, cap_drop ALL, no-new-privileges, limits, proxy env, 4 RO mounts, no docker.sock.
    assert.match(devSection, /user:\s*node/);
    assert.match(devSection, /cap_drop:\s*\[\s*ALL\s*\]/);
    assert.match(devSection, /no-new-privileges:true/);
    assert.match(devSection, /mem_limit:\s*8g/);
    assert.match(devSection, /pids_limit:\s*2048/);
    assert.match(devSection, /HTTPS_PROXY:\s*http:\/\/egress-proxy:3128/);
    assert.match(devSection, /HTTP_PROXY:\s*http:\/\/egress-proxy:3128/);
    assert.match(devSection, /NO_PROXY:.*egress-proxy/);
    assert.match(devSection, /condition:\s*service_healthy/);
    for (const overlay of ['.git/hooks', '.git/config', '.devcontainer', '.vscode']) {
      assert.ok(devSection.includes(`../${overlay}:/workspace/${overlay}:ro`), `missing RO overlay for ${overlay}`);
    }
    for (const mount of [
      './generated/claude:/etc/claude-code:ro',
      './generated/codex:/etc/codex:ro',
      './generated/marketplaces:/opt/dev-setup/marketplaces:ro',
      './generated/hooks:/opt/dev-setup/hooks:ro',
      './generated/secrets:/etc/dev-setup/secrets:ro',
    ]) {
      assert.ok(devSection.includes(mount), `missing RO extension mount: ${mount}`);
    }
    assert.doesNotMatch(compose, /docker\.sock/);

    // Starter generated/ extension tree is world-readable and stays synced with base/ policy files.
    assert.equal(statSync(join(dir, '.devcontainer/generated')).mode & 0o777, 0o755);
    assert.equal(statSync(join(dir, '.devcontainer/generated/claude/managed-settings.json')).mode & 0o777, 0o644);
    assert.equal(statSync(join(dir, '.devcontainer/generated/codex/config.toml')).mode & 0o777, 0o644);
    assert.equal(statSync(join(dir, '.devcontainer/generated/marketplaces/host/.claude-plugin/marketplace.json')).mode & 0o777, 0o644);
    const starterClaude = JSON.parse(readFileSync(join(dir, '.devcontainer/generated/claude/managed-settings.json'), 'utf8'));
    const baseClaude = JSON.parse(readFileSync(join(REPO, 'kits/claude/managed-settings.json'), 'utf8'));
    for (const [k, v] of Object.entries(baseClaude)) {
      assert.deepEqual(starterClaude[k], v, `starter claude managed-settings.json drifted from kits/claude/ on key "${k}"`);
    }
    assert.equal(
      readFileSync(join(dir, '.devcontainer/generated/codex/config.toml'), 'utf8'),
      readFileSync(join(REPO, 'kits/codex/config.toml'), 'utf8'),
      'starter codex/config.toml drifted from kits/codex/config.toml',
    );

    // Starter egress-proxy.json stays synced with Base + Agent Kits (claude, codex) allowDomains and scopes GitHub inject route.
    const proxyCfg = JSON.parse(proxyCfgText);
    const baseManifest = JSON.parse(readFileSync(join(REPO, 'extensions/base.json'), 'utf8'));
    const claudeKit = JSON.parse(readFileSync(join(REPO, 'kits/claude/kit.json'), 'utf8'));
    const codexKit = JSON.parse(readFileSync(join(REPO, 'kits/codex/kit.json'), 'utf8'));
    assert.deepEqual(
      [...proxyCfg.allowDomains].sort(),
      [...new Set([...baseManifest.egress, ...claudeKit.egress, ...codexKit.egress])].sort(),
    );
    assert.equal(proxyCfg.injectRoutes.length, 1);
    const gh = proxyCfg.injectRoutes[0];
    assert.equal(gh.id, 'github');
    assert.equal(gh.upstream, 'https://github.com');
    assert.deepEqual(gh.auth, { type: 'basic', username: 'x-access-token', passwordEnv: 'DEV_SETUP_GITHUB_PAT' });
    const re = new RegExp(gh.allowedPathRegex);
    assert.ok(re.test('/ValeriD/demo-app.git/info/refs'));
    assert.ok(re.test('/ValeriD/demo-app/git-receive-pack'));
    assert.ok(!re.test('/ValeriD/other-repo.git/info/refs'));
    assert.ok(!re.test('/gists'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('base scripts pass sh -n and static guards keep rootless dev + git proxy routing', () => {
  for (const rel of ['base/install.sh', 'base/post-start.sh']) {
    const r = spawnSync('sh', ['-n', join(REPO, rel)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
  }

  const gitconfig = readFileSync(join(REPO, 'base/git/gitconfig'), 'utf8');
  assert.match(gitconfig, /\[url "http:\/\/egress-proxy:8080\/github\/"\]/);
  assert.match(gitconfig, /insteadOf\s*=\s*https:\/\/github\.com\//);
  assert.doesNotMatch(gitconfig, /git-credential-dev-setup/);

  const variantDc = readFileSync(join(REPO, 'variants/node/devcontainer.json'), 'utf8');
  assert.doesNotMatch(variantDc, /"containerUser"\s*:\s*"root"/);
  assert.doesNotMatch(variantDc, /"capAdd"/);

  // Ticket 04: installer/ and pnpm/node build-time extension install are completely removed from base/install.sh and variants/node/Dockerfile.
  const baseInstall = readFileSync(join(REPO, 'base/install.sh'), 'utf8');
  const nodeDockerfile = readFileSync(join(REPO, 'variants/node/Dockerfile'), 'utf8');
  assert.doesNotMatch(baseInstall, /\/opt\/dev-setup\/installer|pnpm install|cli\.mjs|--installer-dir/);
  assert.doesNotMatch(nodeDockerfile, /source=installer|--installer-dir/);
});
