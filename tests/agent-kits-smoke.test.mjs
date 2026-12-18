// Tier 2 scoped Compose smoke test for Ticket 05 (Claude-only Agent Kit).
// Boots ONE shared 2-container Compose stack (`egress-proxy` + Claude-only `dev`)
// and proves `claude` works, `codex` is absent, and `openai.com`/`chatgpt.com`
// are blocked by `egress-proxy`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY_DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = process.env.DEV_SETUP_TEST_IMAGE || 'dev-setup-node:pure-smoke';
const PROXY_IMAGE = process.env.DEV_SETUP_EGRESS_PROXY_IMAGE || 'dev-setup-egress-proxy:smoke';
const EXT_BUILDER_IMAGE = process.env.DEV_SETUP_EXT_BUILDER_IMAGE || 'dev-setup-addon-builder:smoke';
const CLAUDE_KIT_IMAGE = process.env.DEV_SETUP_CLAUDE_KIT_IMAGE || 'dev-setup-kit-claude:smoke';
const CODEX_KIT_IMAGE = process.env.DEV_SETUP_CODEX_KIT_IMAGE || 'dev-setup-kit-codex:smoke';
const DUMMY_PROXY_DIGEST = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
const DUMMY_BUILDER_DIGEST = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
const PROJECT_NAME = `devsetup-agentkits-${process.pid}`;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 16 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

let projectDir;
let composeFile;
let devId;

function compose(args) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      DEV_SETUP_GITHUB_PAT: 'ghp_AGENT_KIT_SMOKE_PAT',
      GIT_AUTHOR_NAME: 'Smoke Tester',
      GIT_AUTHOR_EMAIL: 'smoke@example.com',
    },
  });
}

function devExec(script) {
  return sh('docker', ['exec', '-i', devId, 'sh', '-c', script]);
}

function devOk(script) {
  const r = devExec(script);
  assert.equal(r.code, 0, `dev exec failed: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

before(async () => {
  if (!process.env.DEV_SETUP_EGRESS_PROXY_IMAGE) {
    must('docker', ['build', '-t', PROXY_IMAGE, join(REPO, 'core/egress-proxy')]);
  }
  if (!process.env.DEV_SETUP_TEST_IMAGE) {
    must('docker', ['build', '-t', DEV_IMAGE, '-f', join(REPO, 'catalog/toolchains/node/Dockerfile'), REPO]);
  }
  if (!process.env.DEV_SETUP_EXT_BUILDER_IMAGE) {
    must('docker', ['build', '-t', EXT_BUILDER_IMAGE, '-f', join(REPO, 'core/addon-builder/Dockerfile'), REPO]);
  }
  if (!process.env.DEV_SETUP_CLAUDE_KIT_IMAGE) {
    must('docker', ['build', '-t', CLAUDE_KIT_IMAGE, join(REPO, 'catalog/kits/claude')]);
    must('sh', [join(REPO, 'scripts/check-kit-image.sh'), CLAUDE_KIT_IMAGE, 'claude']);
  }
  if (!process.env.DEV_SETUP_CODEX_KIT_IMAGE) {
    must('docker', ['build', '-t', CODEX_KIT_IMAGE, join(REPO, 'catalog/kits/codex')]);
    must('sh', [join(REPO, 'scripts/check-kit-image.sh'), CODEX_KIT_IMAGE, 'codex']);
  }

  projectDir = mkdtempSync(join(tmpdir(), 'dev-setup-claude-only-'));
  chmodSync(projectDir, 0o777); // CI runner is UID 1001 while container `node` is UID 1000
  must('git', ['init', '-q'], { cwd: projectDir });
  mkdirSync(join(projectDir, '.git/hooks'), { recursive: true });
  mkdirSync(join(projectDir, '.vscode'), { recursive: true });

  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const assembled = await runSkill(
      [
        'assemble', 'node', projectDir,
        '--image', `ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`,
        '--egress-proxy-image', DUMMY_PROXY_DIGEST,
        '--addon-builder-image', DUMMY_BUILDER_DIGEST,
        '--kits', 'claude',
        '--github-repo', 'ValeriD/demo-repo',
      ],
      { repo: REPO, kitsDir: pinnedKits },
    );
    assert.equal(assembled.code, 0, JSON.stringify(assembled.doc));

    const claudeKit = JSON.parse(readFileSync(join(pinnedKits, 'claude/kit.json'), 'utf8'));
    const dockerfilePath = join(projectDir, '.devcontainer/Dockerfile');
    writeFileSync(
      dockerfilePath,
      readFileSync(dockerfilePath, 'utf8')
        .replaceAll(`ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`, DEV_IMAGE)
        .replaceAll(DUMMY_BUILDER_DIGEST, EXT_BUILDER_IMAGE)
        .replaceAll(claudeKit.image, CLAUDE_KIT_IMAGE),
    );
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }

  composeFile = join(projectDir, '.devcontainer/docker-compose.yml');
  writeFileSync(
    composeFile,
    readFileSync(composeFile, 'utf8').replaceAll(DUMMY_PROXY_DIGEST, PROXY_IMAGE),
  );

  const up = compose(['up', '-d', '--build', '--wait']);
  if (up.code !== 0) {
    const logs = compose(['logs', 'egress-proxy']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\negress-proxy logs:\n${logs.out}${logs.err}`);
  }

  devId = compose(['ps', '-q', 'dev']).out.trim();
  assert.ok(devId, 'dev container running');
});

after(() => {
  if (composeFile) {
    compose(['down', '-v', '--remove-orphans']);
  }
  if (projectDir) {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('Claude-only container has working claude CLI, claude-yolo wrapper, managed policy, and login volume', () => {
  const claudeKit = JSON.parse(readFileSync(join(REPO, 'catalog/kits/claude/kit.json'), 'utf8'));
  const ver = devOk('claude --version');
  assert.ok(ver.includes(claudeKit.version), `expected claude ${claudeKit.version}, got: ${ver}`);

  const yolo = devOk('cat /usr/local/bin/claude-yolo');
  assert.match(yolo, /claude --dangerously-skip-permissions/);
  devOk('test -x /usr/local/bin/claude-yolo');

  const policy = JSON.parse(devOk('cat /etc/claude-code/managed-settings.json'));
  assert.equal(policy.allowManagedHooksOnly, true);
  assert.equal(policy.env?.DISABLE_AUTOUPDATER, '1');

  devOk('test -d /home/node/.claude && test -w /home/node/.claude');
});

test('Claude-only container has zero Codex binaries, wrappers, config, or login directory', () => {
  assert.notEqual(devExec('command -v codex').code, 0, 'codex binary must be absent');
  assert.notEqual(devExec('command -v codex-yolo').code, 0, 'codex-yolo wrapper must be absent');
  assert.notEqual(devExec('test -e /usr/local/bin/codex-yolo').code, 0, '/usr/local/bin/codex-yolo must be absent');
  assert.notEqual(devExec('test -e /etc/codex').code, 0, '/etc/codex must be absent');
  assert.notEqual(devExec('test -e /home/node/.codex').code, 0, '/home/node/.codex must be absent');
});

test('egress-proxy blocks openai.com and chatgpt.com while allowing anthropic.com for Claude-only project', () => {
  // CONNECT to api.openai.com and chatgpt.com must be rejected with 403 by egress-proxy.
  for (const host of ['api.openai.com', 'chatgpt.com']) {
    const res = devExec(`curl -sS -v --max-time 5 https://${host}/ 2>&1 || true`);
    assert.match(
      res.out,
      /CONNECT tunnel failed, response 403|HTTP\/1\.1 403/,
      `egress-proxy must reject ${host} with 403, got:\n${res.out}`,
    );
  }

  // CONNECT to api.anthropic.com must NOT be rejected with 403 by egress-proxy.
  const anthropic = devExec('curl -sS -v --max-time 10 https://api.anthropic.com/ 2>&1 || true');
  assert.doesNotMatch(
    anthropic.out,
    /CONNECT tunnel failed, response 403/,
    `egress-proxy must allow CONNECT to api.anthropic.com, got:\n${anthropic.out}`,
  );
  assert.match(
    anthropic.out,
    /CONNECT tunnel established|HTTP\/1\.1 200 Connection Established/i,
    `egress-proxy must establish CONNECT tunnel to api.anthropic.com, got:\n${anthropic.out}`,
  );
});

test('slim base hardening holds: non-root node user, zero setuid/setgid binaries, git proxy config', () => {
  assert.equal(devOk('id -un').trim(), 'node');
  assert.equal(devExec('find / -xdev -type f \\( -perm -4000 -o -perm -2000 \\) 2>/dev/null').out.trim(), '');
  assert.equal(
    devOk('git config --global --get url.http://egress-proxy:8080/github/.insteadOf').trim(),
    'https://github.com/',
  );
});

test('claude and codex overlays run on Node-free debian:bookworm-slim and bare catalog/toolchains/node ships zero Agents', () => {
  assert.notEqual(sh('docker', ['run', '--rm', DEV_IMAGE, 'sh', '-c', 'command -v claude || command -v codex']).code, 0);
  const probeDir = mkdtempSync(join(tmpdir(), 'dev-setup-nonode-'));
  const probeTag = `dev-setup-agents-nonode:${process.pid}`;
  try {
    writeFileSync(
      join(probeDir, 'Dockerfile'),
      `FROM debian:bookworm-slim\nCOPY --from=${CLAUDE_KIT_IMAGE} / /\nCOPY --from=${CODEX_KIT_IMAGE} / /\n`,
    );
    must('docker', ['build', '-t', probeTag, probeDir]);
    assert.match(must('docker', ['run', '--rm', probeTag, 'claude', '--version']), /\d+\.\d+\.\d+/);
    assert.match(must('docker', ['run', '--rm', probeTag, 'codex', '--version']), /\d+\.\d+\.\d+/);
  } finally {
    sh('docker', ['rmi', '-f', probeTag]);
    rmSync(probeDir, { recursive: true, force: true });
  }
});
