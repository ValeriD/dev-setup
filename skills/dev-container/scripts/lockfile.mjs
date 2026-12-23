// `.devcontainer/addons.lock.json`: what the choices in `addons.json` resolved to (image
// digests, copies of the Base, Toolchain and Kit definitions, and the dependency locks of the npm
// packages the containers install), plus a hash of the inputs the files were generated from.
// Reading, checking, hashing and serialising; no writing.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManifestError, validateManifest } from './addons/index.mjs';
import { validateKit } from './kit-loader.mjs';
import { lockTextProblems } from './npm-lock.mjs';
import { DIGEST_REF } from './registry.mjs';

export const LOCK_FILE = '.devcontainer/addons.lock.json';
export const LOCK_VERSION = 1;

const ZERO_DIGEST = /@sha256:0{64}$/;
const USER_NAME = /^[a-z_][a-z0-9_-]*$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const isPinned = (ref) => typeof ref === 'string' && DIGEST_REF.test(ref) && !ZERO_DIGEST.test(ref);

/**
 * The hash of the project inputs: the manifest (whitespace does not count, order does),
 * the repository detected from `.git/config` and the Kit params detected from project files.
 * @param {{githubRepo: string|null, params: Record<string, Record<string, string>>}} detected
 */
export function inputHash(manifest, detected) {
  const inputs = JSON.stringify({ manifest, githubRepo: detected.githubRepo ?? null, params: detected.params ?? {} });
  return `sha256:${createHash('sha256').update(inputs).digest('hex')}`;
}

/** What makes a lockfile unusable even to `update`: its version, its structure and its digest pins. */
function structureProblems(lock) {
  if (!isObject(lock) || lock.version !== LOCK_VERSION) return [`"version" must be ${LOCK_VERSION}`];
  const problems = [];
  if (!isObject(lock.images)) problems.push('"images" must be an object');
  else {
    for (const [name, ref] of Object.entries(lock.images)) {
      if (!isPinned(ref)) problems.push(`images.${name} must be digest-pinned`);
    }
    for (const name of ['toolchain', 'egressProxy', 'addonBuilder']) {
      if (!lock.images[name]) problems.push(`images.${name} is missing`);
    }
  }
  const { toolchain } = lock;
  if (!isObject(toolchain) || typeof toolchain.name !== 'string' || !USER_NAME.test(toolchain.remoteUser ?? '')) {
    problems.push('"toolchain" must have "name", "remoteUser" and "manifest"');
  }
  if (!isObject(lock.kits)) problems.push('"kits" must be an object');
  else {
    for (const [name, kit] of Object.entries(lock.kits)) {
      if (!isObject(kit) || kit.name !== name) problems.push(`kits.${name}: "name" does not match its key`);
      else if (kit.image !== undefined && !isPinned(kit.image)) problems.push(`kits.${name}.image must be digest-pinned`);
    }
  }
  if (lock.packages !== undefined && !isObject(lock.packages)) problems.push('"packages" must be an object');
  return problems;
}

/**
 * The lockfile is committed to the project, so it is checked like any other input: every
 * definition must still pass the Kit and manifest rules (INV-1, INV-3, INV-6), and every
 * dependency lock the registry rule. For a lockfile without structure problems.
 */
export const ruleProblems = (lock) => [
  ...validateManifest(lock.toolchain.manifest).map((p) => `toolchain.manifest: ${p}`),
  ...validateManifest(lock.base).map((p) => `base: ${p}`),
  ...Object.entries(lock.kits).flatMap(([name, kit]) => validateKit(kit, `kits.${name}`)),
  ...Object.entries(lock.packages ?? {}).flatMap(([key, text]) => lockTextProblems(key, text).map((p) => `packages["${key}"]: ${p}`)),
];

const refuse = (file, problems) => {
  if (problems.length) throw new ManifestError(problems.map((p) => `${file}: ${p}`));
};

/** Throws a ManifestError when `lock` breaks a rule, each problem named after `file`. */
export function checkLock(lock, file) {
  refuse(file, structureProblems(lock));
  refuse(file, ruleProblems(lock));
}

/**
 * The project's checked lockfile, or null when it has none. Throws a ManifestError on a bad one.
 * `anyRules`: for `update`, which replaces the definitions and dependency locks, so that rules
 * that became stricter since they were written do not stop the command that fixes them.
 */
export function readLock(project, { anyRules = false } = {}) {
  const file = join(project, LOCK_FILE);
  if (!existsSync(file)) return null;
  let lock;
  try {
    lock = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${file}: not valid JSON: ${err.message}`]);
  }
  refuse(file, structureProblems(lock));
  const broken = anyRules ? [] : ruleProblems(lock);
  if (broken.length) refuse(file, [...broken, `run "update ${project}", which replaces what today's rules refuse`]);
  return lock;
}

/** The file's exact text: fixed top-level order, so an unchanged lock produces no diff. */
export function serializeLock({ inputHash: hash, images, gatewayUrl, base, toolchain, kits, packages = {} }) {
  const doc = {
    version: LOCK_VERSION, inputHash: hash, images, ...(gatewayUrl ? { gatewayUrl } : {}), base, toolchain, kits,
    ...(Object.keys(packages).length ? { packages } : {}),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
