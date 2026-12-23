// Dependency locks for the npm packages a project's containers install themselves: a locally built
// sidecar's, and each stdio MCP server's in the MCP Gateway. A pinned version alone leaves its
// indirect dependencies open. The lock is a pnpm-lock.yaml with a checksum for every package,
// resolved once under the ADR-0001 policy, kept in addons.lock.json and installed frozen.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManifestError } from './addons/index.mjs';
import { yamlMap, yamlNodes, yamlValue } from './yaml-lines.mjs';

export const PNPM_VERSION = '11.0.0';
/** ADR-0001, for the installs dev-setups generates. */
export const PNPM_POLICY = {
  pnpm_config_minimum_release_age: '10080',
  pnpm_config_minimum_release_age_strict: 'true',
  pnpm_config_trust_policy: 'no-downgrade',
  pnpm_config_strict_dep_builds: 'true',
  pnpm_config_block_exotic_subdeps: 'true',
};

const sorted = (npm) => Object.entries(npm).sort(([a], [b]) => (a < b ? -1 : 1));

/** The key of a set of packages in the lockfile's `packages`: "name@version", space-separated. */
export const lockKey = (npm) => sorted(npm).map(([name, version]) => `${name}@${version}`).join(' ');

/** The package.json a dependency lock belongs to. */
export const packageJson = (npm) => JSON.stringify({ private: true, dependencies: Object.fromEntries(sorted(npm)) });

/** Every set of packages the containers of an assembly plan install: key -> { name: version }. */
export function neededLocks(plan) {
  const sets = [
    ...plan.sidecars.flatMap(({ build }) => (build ? [build.npm] : [])),
    ...plan.mergedAddons.addons.flatMap((e) => (e.kind === 'mcp' ? [{ [e.source.npm]: e.source.version }] : [])),
  ];
  return Object.fromEntries(sets.map((npm) => [lockKey(npm), npm]));
}

/** The packages in a dependency lock, as "name@version". */
export const packagesIn = (text) => Object.keys(yamlMap(yamlNodes(text), 'packages'));

/**
 * What makes a dependency lock unacceptable: it is not for the packages of its key, or a package
 * in it does not come from the npm registry with a checksum.
 */
export function lockTextProblems(key, text) {
  if (typeof text !== 'string') return ['must be the text of a pnpm-lock.yaml'];
  const nodes = yamlNodes(text);
  const direct = Object.keys(yamlMap(nodes, 'importers', '.', 'dependencies'))
    .map((name) => `${name}@${yamlValue(nodes, 'importers', '.', 'dependencies', name, 'specifier')}`);
  const problems = direct.sort().join(' ') === key.split(' ').sort().join(' ') ? [] : [`is for "${direct.join(' ')}"`];
  for (const name of packagesIn(text)) {
    if (!/^\{integrity: sha512-[A-Za-z0-9+/]+=*\}$/.test(yamlValue(nodes, 'packages', name, 'resolution') ?? '')) {
      problems.push(`${name} is not pinned to an npm registry package by checksum`);
    }
  }
  for (const pkg of key.split(' ')) if (!packagesIn(text).includes(pkg)) problems.push(`${pkg} is missing`);
  return problems;
}

/** Resolves one set of packages with pnpm on the host. Nothing is installed and no script runs. */
function resolveLock(key, npm) {
  const dir = mkdtempSync(join(tmpdir(), 'dc-npm-lock-'));
  try {
    writeFileSync(join(dir, 'package.json'), packageJson(npm));
    const r = spawnSync('npx', [
      '-y', `pnpm@${PNPM_VERSION}`, 'install', '--lockfile-only', '--ignore-scripts', '--ignore-workspace', '--registry=https://registry.npmjs.org/',
    ], { cwd: dir, env: { ...process.env, ...PNPM_POLICY }, encoding: 'utf8', maxBuffer: 64 << 20 });
    const file = join(dir, 'pnpm-lock.yaml');
    if (r.status !== 0 || !existsSync(file)) {
      const said = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').map((l) => l.trim());
      const why = said.find((l) => /ERR_PNPM|\[ERR/.test(l)) ?? said.filter(Boolean).at(-1) ?? r.error?.message ?? 'pnpm failed';
      throw new ManifestError([`the dependencies of ${key} could not be locked: ${why}`]);
    }
    const text = readFileSync(file, 'utf8');
    const problems = lockTextProblems(key, text);
    if (problems.length) throw new ManifestError(problems.map((p) => `the dependencies of ${key}: ${p}`));
    return text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The dependency locks an assembly plan needs: those in `have`, the others resolved now. */
export const lockPackages = (plan, have = {}) => Object.fromEntries(Object.entries(neededLocks(plan))
  .sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, npm]) => [key, have[key] ?? resolveLock(key, npm)]));
