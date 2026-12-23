// Test-only helpers shared by the Docker smoke tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
}

export function must(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  assert.equal(r.code, 0, `${cmd} ${args.join(' ')}\nstdout: ${r.out}\nstderr: ${r.err}`);
  return r.out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const inspect = (id) => JSON.parse(must('docker', ['inspect', id]))[0];

/** The containers, running or not, of a Compose project, or of one of its services. */
export const containerIds = (project, service) => must('docker', [
  'ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${project}`,
  ...(service ? ['--filter', `label=com.docker.compose.service=${service}`] : []),
]).split('\n').filter(Boolean);

/** The id of the healthy container of a service; fails with its log when it exits or stays unhealthy. */
export async function waitHealthy(project, service) {
  let id;
  let state;
  for (let i = 0; i < 90; i++) {
    [id] = containerIds(project, service);
    state = id ? inspect(id).State : undefined;
    if (state?.Health?.Status === 'healthy') return id;
    if (state?.Status === 'exited') break;
    await sleep(1000);
  }
  const log = sh('docker', ['logs', id ?? '']);
  assert.fail(`${service} did not become healthy: ${JSON.stringify(state)}\n${log.out}${log.err}`);
}
