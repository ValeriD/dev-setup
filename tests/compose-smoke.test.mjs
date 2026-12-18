// Tier 2/3 scoped Compose smoke test for Ticket 02 (ADR-0006).
// Boots ONE shared 2-container Compose stack (egress-proxy + dev on --internal
// internal-net) and verifies INV-1, INV-2, INV-3, INV-4, INV-5, INV-6, and INV-9.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runSkill } from '../skills/dev-container/scripts/commands.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_PAT = 'ghp_REAL_SECRET_TEST_TOKEN_1234567890';
const DUMMY_DIGEST = 'sha256:' + 'a'.repeat(64);
const DEV_IMAGE = process.env.DEV_SETUP_TEST_IMAGE || 'dev-setup-node:smoke';
const PROXY_IMAGE = process.env.DEV_SETUP_EGRESS_PROXY_IMAGE || 'dev-setup-egress-proxy:smoke';
const EXT_BUILDER_IMAGE = process.env.DEV_SETUP_EXT_BUILDER_IMAGE || 'dev-setup-addon-builder:smoke';
const CLAUDE_KIT_IMAGE = process.env.DEV_SETUP_CLAUDE_KIT_IMAGE || 'dev-setup-kit-claude:smoke';
const CODEX_KIT_IMAGE = process.env.DEV_SETUP_CODEX_KIT_IMAGE || 'dev-setup-kit-codex:smoke';
const PROJECT_NAME = `devsetup-smoke-${process.pid}`;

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
let proxyId;

function compose(args, extraEnv = {}) {
  return sh('docker', ['compose', '-p', PROJECT_NAME, '-f', composeFile, ...args], {
    cwd: projectDir,
    env: {
      ...process.env,
      DEV_SETUP_GITHUB_PAT: FAKE_PAT,
      GIT_AUTHOR_NAME: 'Smoke Tester',
      GIT_AUTHOR_EMAIL: 'smoke@example.com',
      ...extraEnv,
    },
  });
}

function devExec(script, opts = {}) {
  return sh('docker', ['exec', '-i', devId, 'sh', '-c', script], opts);
}

function devOk(script, opts = {}) {
  const r = devExec(script, opts);
  assert.equal(r.code, 0, `dev exec failed: ${script}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

before(async () => {
  // Build images unless pre-built tags were supplied via env.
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
  }
  if (!process.env.DEV_SETUP_CODEX_KIT_IMAGE) {
    must('docker', ['build', '-t', CODEX_KIT_IMAGE, join(REPO, 'catalog/kits/codex')]);
  }

  projectDir = mkdtempSync(join(tmpdir(), 'dev-setup-smoke-'));
  chmodSync(projectDir, 0o777); // CI runner is UID 1001 while container `node` is UID 1000
  must('git', ['init', '-q'], { cwd: projectDir });
  mkdirSync(join(projectDir, '.git/hooks'), { recursive: true });
  mkdirSync(join(projectDir, '.vscode'), { recursive: true });

  // Assemble the real .devcontainer/ files (ADR-0009), then point Dockerfile/Compose refs at local test builds.
  const DUMMY_PROXY_DIGEST = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
  const DUMMY_BUILDER_DIGEST = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;
  const pinnedKits = makePinnedKitsDir(REPO);
  try {
    const assembled = await runSkill(
      [
        'assemble', 'node', projectDir,
        '--image', `ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`,
        '--egress-proxy-image', DUMMY_PROXY_DIGEST,
        '--addon-builder-image', DUMMY_BUILDER_DIGEST,
        '--github-repo', 'ValeriD/demo-repo',
      ],
      { repo: REPO, kitsDir: pinnedKits },
    );
    assert.equal(assembled.code, 0, JSON.stringify(assembled.doc));

    const claudeOverlay = JSON.parse(readFileSync(join(pinnedKits, 'claude/kit.json'), 'utf8')).image;
    const codexOverlay = JSON.parse(readFileSync(join(pinnedKits, 'codex/kit.json'), 'utf8')).image;
    const dockerfilePath = join(projectDir, '.devcontainer/Dockerfile');
    writeFileSync(
      dockerfilePath,
      readFileSync(dockerfilePath, 'utf8')
        .replaceAll(`ghcr.io/valerid/dev-setup/node@${DUMMY_DIGEST}`, DEV_IMAGE)
        .replaceAll(DUMMY_BUILDER_DIGEST, EXT_BUILDER_IMAGE)
        .replaceAll(claudeOverlay, CLAUDE_KIT_IMAGE)
        .replaceAll(codexOverlay, CODEX_KIT_IMAGE),
    );
    const composePath = join(projectDir, '.devcontainer/docker-compose.yml');
    writeFileSync(
      composePath,
      readFileSync(composePath, 'utf8').replaceAll(DUMMY_PROXY_DIGEST, PROXY_IMAGE),
    );
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }

  composeFile = join(projectDir, '.devcontainer/docker-compose.yml');

  const up = compose(['up', '-d', '--build', '--wait']);
  if (up.code !== 0) {
    const logs = compose(['logs', 'egress-proxy']);
    assert.equal(up.code, 0, `compose up failed\nstdout: ${up.out}\nstderr: ${up.err}\negress-proxy logs:\n${logs.out}${logs.err}`);
  }

  devId = compose(['ps', '-q', 'dev']).out.trim();
  proxyId = compose(['ps', '-q', 'egress-proxy']).out.trim();
  assert.ok(devId, 'dev container running');
  assert.ok(proxyId, 'egress-proxy container running');
});

after(() => {
  if (composeFile) {
    compose(['down', '-v', '--remove-orphans']);
  }
  if (projectDir) {
    rmSync(projectDir, { recursive: true, force: true });
  }
});

test('INV-1: dev is exclusively on internal internal-net with no direct internet, IPv6, raw IP, or raw DNS', () => {
  const devInspect = JSON.parse(must('docker', ['inspect', devId]))[0];
  const devNets = Object.keys(devInspect.NetworkSettings.Networks);
  assert.equal(devNets.length, 1, `dev must be on exactly 1 network, got ${devNets}`);
  const netInspect = JSON.parse(must('docker', ['network', 'inspect', devNets[0]]))[0];
  assert.equal(netInspect.Internal, true, 'internal-net must be internal: true');

  // Direct IPv4, IPv6, UDP DNS, and non-proxy HTTPS must all fail.
  const directIPv4 = devExec(
    `node -e "const s=require('net').connect({host:'1.1.1.1',port:443,timeout:3000});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));s.on('timeout',()=>process.exit(1));"`,
  );
  assert.notEqual(directIPv4.code, 0, 'direct IPv4 connect must fail');

  const directIPv6 = devExec(
    `node -e "const s=require('net').connect({host:'2606:4700:4700::1111',port:443,timeout:3000});s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));s.on('timeout',()=>process.exit(1));"`,
  );
  assert.notEqual(directIPv6.code, 0, 'direct IPv6 connect must fail');

  const rawDns = devExec(
    `node -e "const s=require('dgram').createSocket('udp4');const q=Buffer.from('123401000001000000000000076578616d706c6503636f6d0000010001','hex');s.on('message',()=>process.exit(0));s.on('error',()=>process.exit(1));s.send(q,53,'1.1.1.1');setTimeout(()=>process.exit(1),2000);"`,
  );
  assert.notEqual(rawDns.code, 0, 'raw UDP DNS to 1.1.1.1 must fail');

  const noProxyHttps = devExec('HTTPS_PROXY= HTTP_PROXY= curl -fsS --max-time 3 https://github.com/ >/dev/null 2>&1');
  assert.notEqual(noProxyHttps.code, 0, 'direct non-proxy HTTPS must fail');
});

test('INV-2: egress-proxy blocks plaintext port 80, raw IPs, non-allowlisted hosts, and SNI mismatches', () => {
  // Plaintext HTTP via proxy -> 405 Method Not Allowed.
  assert.equal(devOk('curl -sS -o /dev/null -w "%{http_code}" -x http://egress-proxy:3128 http://github.com/'), '405');

  // CONNECT to port 80, raw IP, and non-allowlisted domain -> 403 Forbidden.
  const connectStatus = (target) => devOk(`node -`, {
    input: `
      const net = require('net');
      const s = net.connect(3128, 'egress-proxy', () => {
        s.write('CONNECT ${target} HTTP/1.1\\r\\nHost: ${target}\\r\\n\\r\\n');
      });
      let buf = '';
      s.on('data', (d) => { buf += d.toString(); if (buf.includes('\\r\\n')) { console.log(buf.split('\\r\\n')[0]); s.destroy(); } });
      s.on('error', (e) => { console.error(e); process.exit(1); });
    `,
  }).trim();

  assert.match(connectStatus('github.com:80'), /^HTTP\/1\.1 403\b/);
  assert.match(connectStatus('1.1.1.1:443'), /^HTTP\/1\.1 403\b/);
  assert.match(connectStatus('example.com:443'), /^HTTP\/1\.1 403\b/);

  // SNI mismatch: CONNECT github.com:443 must return 200, then TLS ClientHello with SNI=evil.example.com must be aborted.
  const sniMismatch = devExec('node -', {
    input: `
      const net = require('net');
      const tls = require('tls');
      const s = net.connect(3128, 'egress-proxy', () => {
        s.write('CONNECT github.com:443 HTTP/1.1\\r\\nHost: github.com:443\\r\\n\\r\\n');
      });
      s.on('error', () => process.exit(1));
      let buf = '';
      s.on('data', function onData(chunk) {
        buf += chunk.toString();
        if (!buf.includes('\\r\\n\\r\\n')) return;
        s.removeListener('data', onData);
        const statusLine = buf.split('\\r\\n')[0];
        if (!/^HTTP\\/1\\.1 200\\b/.test(statusLine)) {
          console.error('unexpected CONNECT status:', statusLine);
          process.exit(1);
        }
        const t = tls.connect({ socket: s, servername: 'evil.example.com', rejectUnauthorized: false }, () => {
          console.error('HANDSHAKE_SUCCEEDED');
          process.exit(3);
        });
        t.on('error', () => process.exit(42));
        t.on('close', () => process.exit(42));
        setTimeout(() => process.exit(4), 3000);
      });
    `,
  });
  assert.equal(sniMismatch.code, 42, `SNI mismatch must abort after CONNECT 200 (got code ${sniMismatch.code}: ${sniMismatch.err})`);
});

test('INV-3: DEV_SETUP_GITHUB_PAT is proxy-managed in dev and real PAT exists only in egress-proxy', () => {
  assert.equal(devOk('printenv DEV_SETUP_GITHUB_PAT').trim(), 'proxy-managed');
  assert.doesNotMatch(devOk('env'), new RegExp(FAKE_PAT));

  const proxyInspect = JSON.parse(must('docker', ['inspect', proxyId]))[0];
  assert.ok(proxyInspect.Config.Env.includes(`DEV_SETUP_GITHUB_PAT=${FAKE_PAT}`), 'egress-proxy must hold real PAT');
});

test('INV-4: git routes GitHub through egress-proxy:8080/github; foreign repo and Gist return 403', () => {
  const origin = devOk('git config --show-origin --get url.http://egress-proxy:8080/github/.insteadOf').trim();
  assert.match(origin, /^file:\/etc\/dev-setup\/gitconfig\s+https:\/\/github\.com\/$/);
  assert.equal(devOk('git config --get-all credential.helper || true').trim(), '');
  assert.notEqual(devExec('test -w /etc/dev-setup/gitconfig').code, 0);

  // Foreign repo and Gist are blocked (403) by egress-proxy path regex.
  assert.equal(
    devOk('curl -sS -o /dev/null -w "%{http_code}" "http://egress-proxy:8080/github/ValeriD/other-repo.git/info/refs?service=git-upload-pack"'),
    '403',
  );
  assert.equal(
    devOk('curl -sS -o /dev/null -w "%{http_code}" "http://egress-proxy:8080/github/gists"'),
    '403',
  );

  // Configured repo passes path regex and is forwarded over verified TLS to upstream https://github.com.
  const upstreamResp = devOk('curl -isS "http://egress-proxy:8080/github/ValeriD/demo-repo.git/info/refs?service=git-upload-pack"');
  assert.doesNotMatch(upstreamResp, /path not allowed for route/);
  assert.match(upstreamResp, /server:\s*github\.com|x-github-request-id:/i, 'configured repo must reach upstream GitHub through egress-proxy');

  // git itself rewrites https://github.com/ -> http://egress-proxy:8080/github/ without leaking the real PAT.
  const gitTrace = devExec('GIT_CURL_VERBOSE=1 GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/ValeriD/demo-repo.git 2>&1 || true');
  assert.match(gitTrace.out, /GET \/github\/ValeriD\/demo-repo\.git\/info\/refs\?service=git-upload-pack/);
  assert.doesNotMatch(gitTrace.out, /path not allowed for route/);
  assert.doesNotMatch(gitTrace.out, new RegExp(FAKE_PAT));

  // Foreign repo via git itself gets 403 from egress-proxy.
  const foreignGit = devExec('GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/ValeriD/other-repo.git 2>&1');
  assert.notEqual(foreignGit.code, 0);
  assert.match(foreignGit.out + foreignGit.err, /403/);
});

test('INV-5: dev has zero root capabilities, no sudo, no setuid, no dnsmasq/nftables', () => {
  assert.equal(devOk('whoami').trim(), 'node');
  assert.notEqual(devOk('id -u').trim(), '0');
  const status = devOk('cat /proc/self/status');
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^CapBnd:\s+0+$/m);
  assert.match(status, /^CapPrm:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);

  assert.notEqual(devExec('command -v sudo').code, 0);
  assert.notEqual(devExec('command -v dnsmasq').code, 0);
  assert.notEqual(devExec('command -v nft').code, 0);
  assert.equal(devOk('find / -xdev -type f \\( -perm -4000 -o -perm -2000 \\) 2>/dev/null; true').trim(), '');

  const hc = JSON.parse(must('docker', ['inspect', devId, '--format', '{{json .HostConfig}}']));
  assert.equal(hc.Privileged, false);
  assert.deepEqual(hc.CapDrop, ['ALL']);
  assert.equal(hc.CapAdd ?? null, null);

  // post-start.sh runs cleanly as node (scrubber + check-secrets).
  devOk('sh /usr/local/share/dev-setup/post-start.sh');
});

test('INV-6: no host Docker socket in dev or egress-proxy', () => {
  for (const id of [devId, proxyId]) {
    const inspect = JSON.parse(must('docker', ['inspect', id]))[0];
    const binds = inspect.HostConfig.Binds ?? [];
    const mounts = inspect.Mounts ?? [];
    assert.ok(!binds.some((b) => b.includes('docker.sock')), `docker.sock in Binds of ${id}`);
    assert.ok(!mounts.some((m) => String(m.Source).includes('docker.sock') || String(m.Destination).includes('docker.sock')), `docker.sock in Mounts of ${id}`);
  }
  assert.notEqual(devExec('test -e /var/run/docker.sock || test -e /run/docker.sock').code, 0);
});

test('INV-9: 4 read-only bind overlays are enforced while workspace source edits succeed', () => {
  for (const cmd of [
    'touch /workspace/.git/hooks/pre-commit',
    'echo x >> /workspace/.git/config',
    'touch /workspace/.devcontainer/evil',
    'touch /workspace/.vscode/tasks.json',
  ]) {
    assert.notEqual(devExec(cmd).code, 0, `expected read-only failure: ${cmd}`);
  }
  devOk('echo ok > /workspace/hello.txt && rm /workspace/hello.txt');
});

test('host credential scrubbing, git identity, and absence of host secrets in dev', () => {
  // Simulated VS Code bridges are scrubbed in both interactive and login shells.
  const bridgeEnv =
    'SSH_AUTH_SOCK=/tmp/vscode-ssh-auth-x.sock VSCODE_IPC_HOOK_CLI=/tmp/vscode-ipc-y.sock VSCODE_GIT_IPC_HANDLE=/tmp/vscode-git-z.sock GIT_ASKPASS=/x/askpass.sh VSCODE_GIT_ASKPASS_NODE=/x VSCODE_GIT_ASKPASS_MAIN=/y BROWSER=/x/browser.sh';
  for (const shell of ['bash -ic', 'bash -lc']) {
    const out = devOk(`${bridgeEnv} ${shell} 'echo "[$SSH_AUTH_SOCK$VSCODE_IPC_HOOK_CLI$VSCODE_GIT_IPC_HANDLE$GIT_ASKPASS$VSCODE_GIT_ASKPASS_NODE$VSCODE_GIT_ASKPASS_MAIN$BROWSER]"' 2>/dev/null`);
    assert.equal(out.trim(), '[]', shell);
  }
  // Leftover VS Code sockets in /tmp are removed by post-start.sh.
  devOk(`node -e "const s=require('net').createServer().listen('/tmp/vscode-ipc-smoke.sock',()=>process.exit(0));" && test -S /tmp/vscode-ipc-smoke.sock`);
  devOk('sh /usr/local/share/dev-setup/post-start.sh');
  assert.equal(devOk('ls /tmp/vscode-*.sock 2>/dev/null | wc -l').trim(), '0');

  // Host ~/.ssh, ~/.npmrc, ~/.aws, ~/.gitconfig are absent.
  assert.equal(devOk('ls -d ~/.ssh ~/.npmrc ~/.aws ~/.gitconfig 2>/dev/null | wc -l').trim(), '0');

  // Git commits use host identity passed via compose env.
  devOk('cd /tmp && rm -rf idrepo && git init -q idrepo && cd idrepo && git commit -q --allow-empty -m x');
  assert.equal(devOk('cd /tmp/idrepo && git log -1 --format=%an,%ae,%cn,%ce'), 'Smoke Tester,smoke@example.com,Smoke Tester,smoke@example.com\n');
});

test('ADR-0001: effective pnpm and npm supply-chain policy is enforced from the image', () => {
  const cfg = JSON.parse(devOk('cd /tmp && pnpm config list'));
  assert.equal(cfg.trustPolicy, 'no-downgrade');
  assert.equal(cfg.minimumReleaseAge, 10080);
  assert.equal(cfg.minimumReleaseAgeStrict, true);
  assert.equal(cfg.strictDepBuilds, true);
  assert.equal(cfg.blockExoticSubdeps, true);
  assert.equal(devOk('npm config get min-release-age').trim(), '7');
  assert.equal(devOk('npm config get ignore-scripts').trim(), 'true');
});
