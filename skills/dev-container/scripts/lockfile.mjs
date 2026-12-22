// `.devcontainer/addons.lock.json`: what the choices in `addons.json` resolved to (image
// digests and copies of the Base, Toolchain and Kit definitions), plus a hash of the inputs
// the files were generated from. Reading, checking, hashing and serialising; no writing.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ManifestError, validateManifest } from './addons/index.mjs';
import { validateKit } from './kit-loader.mjs';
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

/**
 * The lockfile is committed to the project, so it is checked like any other input: every
 * definition must still pass the Kit and manifest rules (INV-1, INV-3, INV-6).
 */
function lockProblems(lock) {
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
  } else problems.push(...validateManifest(toolchain.manifest).map((p) => `toolchain.manifest: ${p}`));
  problems.push(...validateManifest(lock.base).map((p) => `base: ${p}`));
  if (!isObject(lock.kits)) problems.push('"kits" must be an object');
  else {
    for (const [name, kit] of Object.entries(lock.kits)) {
      problems.push(...validateKit(kit, `kits.${name}`));
      if (kit?.name !== name) problems.push(`kits.${name}: "name" does not match its key`);
      if (kit?.image !== undefined && !isPinned(kit.image)) problems.push(`kits.${name}.image must be digest-pinned`);
    }
  }
  return problems;
}

/** Throws a ManifestError when `lock` breaks a rule, each problem named after `file`. */
export function checkLock(lock, file) {
  const problems = lockProblems(lock);
  if (problems.length) throw new ManifestError(problems.map((p) => `${file}: ${p}`));
}

/** The project's checked lockfile, or null when it has none. Throws a ManifestError on a bad one. */
export function readLock(project) {
  const file = join(project, LOCK_FILE);
  if (!existsSync(file)) return null;
  let lock;
  try {
    lock = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${file}: not valid JSON: ${err.message}`]);
  }
  checkLock(lock, file);
  return lock;
}

/** The file's exact text: fixed top-level order, so an unchanged lock produces no diff. */
export function serializeLock({ inputHash: hash, images, gatewayUrl, base, toolchain, kits }) {
  const doc = { version: LOCK_VERSION, inputHash: hash, images, ...(gatewayUrl ? { gatewayUrl } : {}), base, toolchain, kits };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
