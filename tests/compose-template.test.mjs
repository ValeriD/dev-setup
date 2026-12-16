// Tier 1 contract tests for the Compose Node Template, base git routing, and
// rootless devcontainer hardening (Ticket 02: INV-1..INV-6, INV-9 static contracts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../skills/dev-container/scripts/commands.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IMAGE = `ghcr.io/valerid/dev-setup/node@${DIGEST}`;

function renderNodeTemplate(options = []) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-setup-tpl-'));
  const argv = ['render-template', 'node', dir, '--image', IMAGE, ...options.flatMap((o) => ['--option', o])];
  return run(argv, { repo: REPO }).then((res) => ({ dir, res }));
}

test('templates/node renders a 2-container Compose stack with internal sandbox-net and zero real secrets in dev', async () => {
  const { dir, res } = await renderNodeTemplate([
    'patEnvVar=MY_REPO_PAT',
    'githubRepo=ValeriD/demo-app',
  ]);
  try {
    assert.equal(res.code, 0, JSON.stringify(res.doc));
    assert.deepEqual(res.doc.files.sort(), [
      '.devcontainer/devcontainer.json',
      '.devcontainer/docker-compose.yml',
      '.devcontainer/extensions.json',
      '.devcontainer/generated/egress-proxy.json',
    ]);

    const compose = readFileSync(join(dir, '.devcontainer/docker-compose.yml'), 'utf8');
    const dc = readFileSync(join(dir, '.devcontainer/devcontainer.json'), 'utf8');
    const proxyCfgText = readFileSync(join(dir, '.devcontainer/generated/egress-proxy.json'), 'utf8');

    // No unrendered templateOption placeholders in any rendered file.
    for (const [name, text] of [['docker-compose.yml', compose], ['devcontainer.json', dc], ['egress-proxy.json', proxyCfgText]]) {
      assert.doesNotMatch(text, /\$\{templateOption:/, `${name} has unrendered placeholder`);
    }

    // devcontainer.json targets Compose service `dev` with no real secrets.
    assert.match(dc, /"dockerComposeFile"\s*:\s*"docker-compose\.yml"/);
    assert.match(dc, /"service"\s*:\s*"dev"/);
    assert.match(dc, /"workspaceFolder"\s*:\s*"\/workspace"/);
    assert.doesNotMatch(dc, /MY_REPO_PAT/);
    assert.doesNotMatch(dc, /DEV_SETUP_GITHUB_PAT/);

    // Networks: sandbox-net is internal: true; egress-net is external-facing.
    assert.match(compose, /sandbox-net:\s*\n\s+internal:\s*true/);
    assert.match(compose, /egress-net:\s*\n\s+internal:\s*false/);

    // Real PAT goes ONLY to egress-proxy via host env expansion; dev gets placeholder.
    assert.match(compose, /DEV_SETUP_GITHUB_PAT:\s*\$\{MY_REPO_PAT:-\}/);
    assert.match(compose, /DEV_SETUP_GITHUB_PAT:\s*proxy-managed/);

    // dev container hardening: user node, cap_drop ALL, no-new-privileges, limits, proxy env, 4 RO mounts.
    assert.match(compose, /image:\s*ghcr\.io\/valerid\/dev-setup\/node@sha256:a{64}/);
    assert.match(compose, /user:\s*node/);
    assert.match(compose, /cap_drop:\s*\[\s*ALL\s*\]/);
    assert.match(compose, /no-new-privileges:true/);
    assert.match(compose, /mem_limit:\s*8g/);
    assert.match(compose, /pids_limit:\s*2048/);
    assert.match(compose, /HTTPS_PROXY:\s*http:\/\/egress-proxy:3128/);
    assert.match(compose, /HTTP_PROXY:\s*http:\/\/egress-proxy:3128/);
    assert.match(compose, /NO_PROXY:.*egress-proxy/);
    assert.match(compose, /condition:\s*service_healthy/);
    for (const overlay of ['.git/hooks', '.git/config', '.devcontainer', '.vscode']) {
      assert.ok(compose.includes(`../${overlay}:/workspace/${overlay}:ro`), `missing RO overlay for ${overlay}`);
    }
    assert.doesNotMatch(compose, /docker\.sock/);

    // Starter egress-proxy.json has Base allowDomains and repo-scoped GitHub inject route.
    const proxyCfg = JSON.parse(proxyCfgText);
    const baseManifest = JSON.parse(readFileSync(join(REPO, 'extensions/base.json'), 'utf8'));
    assert.deepEqual(proxyCfg.allowDomains, baseManifest.egress);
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

    // validate command accepts the rendered Compose project.
    const v = await run(['validate', dir], { repo: REPO });
    assert.equal(v.code, 0, JSON.stringify(v.doc));
    assert.equal(v.doc.image, IMAGE);
    assert.equal(v.doc.variant, 'node');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('base/ and variants/node/ drop root startup, capabilities, dnsmasq, nftables, and git-credential-dev-setup', () => {
  // Removed files/directories must not exist.
  assert.equal(existsSync(join(REPO, 'base/egress')), false, 'base/egress must be removed');
  assert.equal(existsSync(join(REPO, 'base/bin/git-credential-dev-setup')), false, 'git-credential-dev-setup must be removed');
  assert.equal(existsSync(join(REPO, 'variants/node/.devcontainer/features/egress')), false, 'egress feature must be removed');

  // base/install.sh no longer installs dnsmasq-base or nftables or references egress/git-credential-dev-setup.
  const installSh = readFileSync(join(REPO, 'base/install.sh'), 'utf8');
  assert.doesNotMatch(installSh, /dnsmasq-base|nftables|\/usr\/local\/share\/egress|git-credential-dev-setup/);

  // base/post-start.sh keeps dev-setup-scrub.sh and check-secrets.sh, drops wait-ready.sh.
  const postStart = readFileSync(join(REPO, 'base/post-start.sh'), 'utf8');
  assert.doesNotMatch(postStart, /wait-ready\.sh|egress/);
  assert.match(postStart, /dev-setup-scrub\.sh/);
  assert.match(postStart, /check-secrets\.sh/);

  // Shell syntax check on base scripts.
  for (const rel of ['base/install.sh', 'base/post-start.sh']) {
    const r = spawnSync('sh', ['-n', join(REPO, rel)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`);
  }

  // base/git/gitconfig rewrites https://github.com/ through egress-proxy:8080/github/ with no credential helper.
  const gitconfig = readFileSync(join(REPO, 'base/git/gitconfig'), 'utf8');
  assert.match(gitconfig, /\[url "http:\/\/egress-proxy:8080\/github\/"\]/);
  assert.match(gitconfig, /insteadOf\s*=\s*https:\/\/github\.com\//);
  assert.doesNotMatch(gitconfig, /git-credential-dev-setup/);

  // variants/node/devcontainer.json drops containerUser: root, features, and capAdd.
  const variantDc = readFileSync(join(REPO, 'variants/node/devcontainer.json'), 'utf8');
  assert.doesNotMatch(variantDc, /"containerUser"\s*:\s*"root"/);
  assert.doesNotMatch(variantDc, /"capAdd"/);
  assert.doesNotMatch(variantDc, /features\/egress/);
});
