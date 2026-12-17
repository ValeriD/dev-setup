// The pin check rejects unpinned Actions and base images (ticket 10 / modular-sandbox 08).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(root, 'scripts/check-pins.sh');

const sha = 'a'.repeat(40);
const digest = 'sha256:' + 'b'.repeat(64);

function runCheck(files) {
  return spawnSync('sh', [script, ...files], { cwd: root, encoding: 'utf8' });
}

function withFixture(name, content, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'check-pins-'));
  try {
    const file = join(dir, name);
    writeFileSync(file, content);
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('accepts SHA-pinned actions, local actions, expressions on image, digest-pinned images, scratch, and multi-stage aliases', () => {
  const wf = [
    `- uses: actions/checkout@${sha} # v7`,
    '- uses: ./local-action',
    '      image: ${{ env.IMAGE }}@${{ steps.digest.outputs.digest }}',
    '      image: ${{ steps.diff.outputs.image }}',
    `      image: ghcr.io/example/tool:v1@${digest}`,
    '',
  ].join('\n');
  withFixture('w.yml', wf, (file) => {
    const res = runCheck([file]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /pins ok \(1 files\)/);
  });

  const df = [
    `FROM --platform=linux/amd64 golang:1.23@${digest} AS build`,
    'FROM build AS runtime',
    'FROM scratch',
    `FROM node:24@${digest}`,
    '',
  ].join('\n');
  withFixture('Dockerfile', df, (file) => {
    const res = runCheck([file]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /pins ok \(1 files\)/);
  });
});

test('rejects tag-pinned actions, literal unpinned workflow images, and unpinned Dockerfile FROM', () => {
  withFixture('w.yml', '- uses: actions/checkout@v4\n', (file) => {
    const res = runCheck([file]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /action not pinned to a full commit SHA/);
  });

  withFixture('w.yml', '      image: ubuntu:24.04\n', (file) => {
    const res = runCheck([file]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /image not pinned to a digest/);
  });

  withFixture('Dockerfile', 'FROM node:24-slim AS build\nFROM build\n', (file) => {
    const res = runCheck([file]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /base image not pinned to a digest: node:24-slim/);
  });
});

test('auto-discovers repo workflows, variants, egress-proxy, and mcp-gateway Dockerfiles', () => {
  const res = runCheck([]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /pins ok \(([4-9]|[1-9][0-9]+) files\)/);
});
