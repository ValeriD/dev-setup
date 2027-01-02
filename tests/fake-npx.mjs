// Test-only: keeps Tier 1 tests off the network. Puts an `npx` first on PATH that answers
// `pnpm install --lockfile-only` with a small, valid pnpm-lock.yaml for the package.json in the
// current directory, and passes every other call on to the real `npx`.
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);

/** The lock of `deps`: each package, plus one indirect dependency of it at `depVersion`. */
export function fakeLock(deps, depVersion = '1.0.0') {
  const checksum = (id) => createHash('sha512').update(id).digest('base64');
  const entries = Object.entries(deps);
  const dependency = (name) => `dep-of-${name.replace(/^@|\//g, '')}`;
  const ids = entries.flatMap(([name, version]) => [`${name}@${version}`, `${dependency(name)}@${depVersion}`]);
  return [
    "lockfileVersion: '9.0'", '', 'settings:', '  autoInstallPeers: true', '  excludeLinksFromLockfile: false', '',
    'importers:', '', '  .:', '    dependencies:',
    ...entries.flatMap(([name, version]) => [`      '${name}':`, `        specifier: ${version}`, `        version: ${version}`]),
    '', 'packages:', '',
    ...ids.flatMap((id) => [`  '${id}':`, `    resolution: {integrity: sha512-${checksum(id)}}`, '']),
    'snapshots:', '',
    ...entries.flatMap(([name, version]) => [
      `  '${name}@${version}':`, '    dependencies:', `      ${dependency(name)}: ${depVersion}`, '', `  '${dependency(name)}@${depVersion}': {}`, '',
    ]),
  ].join('\n');
}

/**
 * Installs the fake for this test process. In `control`, `fail` makes every resolution fail with
 * that line, and `depVersion` sets the version of the indirect dependencies.
 * @returns {{calls: () => string[], control: (c: {fail?: string, depVersion?: string}) => void, remove: () => void}}
 */
export function useFakeNpx() {
  const dir = mkdtempSync(join(tmpdir(), 'dc-fake-npx-'));
  const saved = process.env.PATH;
  writeFileSync(join(dir, 'npx'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(SELF)} ${JSON.stringify(dir)} "$@"\n`);
  chmodSync(join(dir, 'npx'), 0o755);
  writeFileSync(join(dir, 'real-path'), saved);
  process.env.PATH = `${dir}${delimiter}${saved}`;
  const log = join(dir, 'calls');
  return {
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
    control: (c) => writeFileSync(join(dir, 'control'), JSON.stringify(c)),
    remove: () => {
      process.env.PATH = saved;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] === SELF) {
  const [dir, ...args] = process.argv.slice(2);
  if (!args.includes('--lockfile-only')) {
    const r = spawnSync('npx', args, { stdio: 'inherit', env: { ...process.env, PATH: readFileSync(join(dir, 'real-path'), 'utf8') } });
    process.exit(r.status ?? 1);
  }
  const { dependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
  appendFileSync(join(dir, 'calls'), `${Object.entries(dependencies).map(([n, v]) => `${n}@${v}`).join(' ')}\n`);
  const control = existsSync(join(dir, 'control')) ? JSON.parse(readFileSync(join(dir, 'control'), 'utf8')) : {};
  if (control.fail) {
    process.stdout.write(`${control.fail}\n`);
    process.exit(1);
  }
  writeFileSync('pnpm-lock.yaml', fakeLock(dependencies, control.depVersion));
}
