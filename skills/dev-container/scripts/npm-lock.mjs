// Dependency locks for the npm packages a project's containers install themselves: a locally built
// sidecar's, and each stdio MCP server's in the MCP Gateway. A pinned version alone leaves its
// indirect dependencies open. The lock is a pnpm-lock.yaml with a checksum for every package,
// resolved once under the ADR-0001 policy, kept in addons.lock.json and installed frozen.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManifestError } from './addons/index.mjs';
import { yamlMap, yamlNodes } from './yaml-lines.mjs';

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

/** The packages in a dependency lock, as "name@version". For listing them, not for trusting it. */
export const packagesIn = (text) => Object.keys(yamlMap(yamlNodes(text), 'packages'));

// ---------- What a dependency lock may look like ----------

// A lock arrives in a committed addons.lock.json, so it is hostile until shown otherwise, and pnpm
// reads all of YAML. Only the lines pnpm itself writes for registry packages are accepted: what a
// reader here could take for something else than pnpm does is refused, not interpreted.

const NAME = String.raw`(?:@[A-Za-z0-9~-][\w.~-]*\/)?[A-Za-z0-9-][\w.~-]*`;
const VERSION = String.raw`\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?`;
/** The peers a package was resolved with, which pnpm puts after its version. */
const PEERS = String.raw`(?:\([\w@/.~+=()-]*\))?`;
const QUOTED = String.raw`'(?:[^']|'')*'`;
/** A one-line unquoted value. */
const PLAIN = String.raw`(?![\s'"&*!|>%@${'`'}{}\[\],#?:-])(?:(?!: | #).)*(?<![\s:])`;
const IN_FLOW = String.raw`(?:${QUOTED}|(?![^,{}]*[\[\]])(?![\s'"&*!|>%@${'`'}#?:-])(?:(?!: | #)[^,{}])+)`;

const whole = (pattern) => new RegExp(`^(?:${pattern})$`);
const SCALAR = whole(`${QUOTED}|${PLAIN}`);
const TRUE = /^true$/;
/** The version of a dependency, or `name@version` when it is installed under another name. */
const REF = whole(`'(?:${NAME}@)?${VERSION}${PEERS}'|(?!@)(?:${NAME}@)?${VERSION}${PEERS}`);
const PLATFORMS = whole(String.raw`\[(?:[a-z0-9_]+|'![a-z0-9_]+')(?:, (?:[a-z0-9_]+|'![a-z0-9_]+'))*\]`);
const ENGINES_FORM = whole(String.raw`\{[\w.-]+: ${IN_FLOW}(?:, [\w.-]+: ${IN_FLOW})*\}`);
const ENGINES = {
  test: (value) => {
    const keys = [...value.matchAll(/(?:^\{|, )([\w.-]+): /g)].map((m) => m[1]);
    return ENGINES_FORM.test(value) && new Set(keys).size === keys.length;
  },
};

// A shape is a `test` for a value on the key's line, `{ item }` for a list, `{ fields }` for a
// mapping with those keys, or `{ name, of }` for a mapping with any keys that match `name`.
const named = (of) => ({ name: whole(NAME), of });
const NAMES = { item: whole(NAME) };
const DEPENDENCIES = named(REF);
const PACKAGE = {
  mayBeEmpty: true, // then refused for its missing resolution
  fields: {
    resolution: /^\{.*\}$/, // checked for its exact form below, to name the package
    engines: ENGINES,
    cpu: PLATFORMS,
    os: PLATFORMS,
    libc: PLATFORMS,
    deprecated: SCALAR,
    hasBin: TRUE,
    bundledDependencies: { ...NAMES, orTrue: true },
    peerDependencies: named(SCALAR),
    peerDependenciesMeta: named({ fields: { optional: TRUE } }),
  },
};
const SNAPSHOT = {
  emptyAsBraces: true,
  fields: { dependencies: DEPENDENCIES, optionalDependencies: DEPENDENCIES, transitivePeerDependencies: NAMES, optional: TRUE },
};
const LOCK = {
  fields: {
    lockfileVersion: /^'9\.0'$/,
    settings: { fields: { autoInstallPeers: TRUE, excludeLinksFromLockfile: /^false$/ } },
    importers: { fields: { '.': { fields: { dependencies: named({ fields: { specifier: whole(VERSION), version: whole(`${VERSION}${PEERS}`) } }) } } } },
    packages: { name: whole(`${NAME}@${VERSION}`), of: PACKAGE },
    snapshots: { name: whole(`${NAME}@${VERSION}${PEERS}`), of: SNAPSHOT },
  },
};

/** Tabs, carriage returns and everything else that is, or may be read as, more than text. */
const UNPRINTABLE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\ufeff]/;
const ENTRY = /^(?:'([^'\\]*)'|([^\s'"\\@][^\s'"\\]*)):(?: (.+))?$/;

/** The lock as Maps, lists and value texts; or the number of the first line that is not accepted. */
function parseLock(text) {
  const root = new Map();
  const open = [{ shape: LOCK, value: root }]; // the blocks the next line can belong to, by depth
  const blocks = [];
  for (const [i, line] of text.split('\n').entries()) {
    const number = i + 1;
    if (!line) continue;
    const [, spaces, body] = line.match(/^( *)(.*)$/s);
    const depth = spaces.length / 2;
    if (UNPRINTABLE.test(line) || !body || !Number.isInteger(depth) || depth >= open.length) return number;
    open.length = depth + 1;
    const { shape, value } = open[depth];
    if (shape.item) {
      const item = body.match(/^- (?:'([^'\\]*)'|([^\s'"@][^\s'"]*))$/);
      const name = item?.[1] ?? item?.[2];
      if (!name || !shape.item.test(name)) return number;
      value.push(name);
      continue;
    }
    const entry = body.match(ENTRY);
    if (!entry) return number;
    const key = entry[1] ?? entry[2];
    const said = entry[3];
    const child = shape.fields ? Object.hasOwn(shape.fields, key) && shape.fields[key] : shape.name.test(key) && shape.of;
    if (!child || value.has(key)) return number;
    if (child.test) {
      if (said === undefined || !child.test(said)) return number;
      value.set(key, said);
    } else if (said === undefined) {
      const block = child.item ? [] : new Map();
      value.set(key, block);
      open.push({ shape: child, value: block });
      if (!child.mayBeEmpty) blocks.push({ block, number });
    } else if (child.emptyAsBraces && said === '{}') value.set(key, new Map());
    else if (child.orTrue && said === 'true') value.set(key, said);
    else return number;
  }
  return blocks.find(({ block }) => !(block.size ?? block.length))?.number ?? root;
}

const unquotedRef = (ref) => ref.replace(/^'(.*)'$/, '$1');
const withoutPeers = (id) => id.replace(/\(.*$/, '');

/**
 * What makes a dependency lock unacceptable: it is not written as pnpm writes one, it is not for
 * the packages of its key, a package in it does not come from the npm registry with a checksum, or
 * its sections do not match each other.
 */
export function lockTextProblems(key, text) {
  if (typeof text !== 'string') return ['must be the text of a pnpm-lock.yaml'];
  const lock = parseLock(text);
  if (typeof lock === 'number') return [`is not a lockfile as pnpm writes it (line ${lock})`];
  const missing = Object.keys(LOCK.fields).filter((section) => !lock.has(section));
  if (missing.length) return [`is not a lockfile as pnpm writes it (no ${missing.join(', ')})`];

  const problems = [];
  const packages = lock.get('packages');
  const snapshots = lock.get('snapshots');
  /** A dependency must be a package of this lock: `link:`, `file:` and the like never get here. */
  const refers = (name, ref) => {
    const id = whole(`${VERSION}${PEERS}`).test(ref) ? `${name}@${ref}` : ref;
    if (!snapshots.has(id)) problems.push(`${name} depends on ${id}, which is not in snapshots`);
  };

  const direct = [...lock.get('importers').get('.')?.get('dependencies') ?? []];
  const said = direct.map(([name, dependency]) => `${name}@${dependency.get('specifier')}`);
  if (said.sort().join(' ') !== key.split(' ').sort().join(' ')) problems.push(`is for "${said.join(' ')}"`);
  for (const [name, dependency] of direct) {
    const version = dependency.get('version') ?? '';
    if (withoutPeers(version) !== dependency.get('specifier')) problems.push(`${name} is locked to another version than it asks for`);
    else refers(name, version);
  }

  for (const [id, pkg] of packages) {
    if (!/^\{integrity: sha512-[A-Za-z0-9+/]+=*\}$/.test(pkg.get('resolution') ?? '')) {
      problems.push(`${id} is not pinned to an npm registry package by checksum`);
    }
  }
  for (const id of key.split(' ')) if (!packages.has(id)) problems.push(`${id} is missing`);

  const resolved = new Set();
  for (const [id, snapshot] of snapshots) {
    resolved.add(withoutPeers(id));
    if (!packages.has(withoutPeers(id))) problems.push(`${id} is in snapshots but not in packages`);
    for (const section of ['dependencies', 'optionalDependencies']) {
      for (const [name, ref] of snapshot.get(section) ?? []) refers(name, unquotedRef(ref));
    }
  }
  for (const id of packages.keys()) if (!resolved.has(id)) problems.push(`${id} is in packages but not in snapshots`);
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
