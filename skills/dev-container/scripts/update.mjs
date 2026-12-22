// `update`: the newest verified images and this checkout's Base, Toolchain and Kit definitions for
// a project with a lockfile. Also what `update` and `migrate` share: describing the difference
// between two assemblies, and applying exactly the one that was previewed.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ManifestError } from './addons/index.mjs';
import { lockfileHint, prepareAssembly, readManifest, renderFromDisk, writeAssembly } from './assembler.mjs';
import { listKits } from './kit-loader.mjs';
import { LOCK_FILE, readLock, serializeLock } from './lockfile.mjs';
import { canon, extensionIdentity } from './manifests.mjs';
import { kitNames } from './project-render.mjs';
import { listToolchains } from './project.mjs';
import { verifyImage, verifySignedImage } from './registry.mjs';

// ---------- What changes ----------

/** Every image a lockfile pins: name -> reference. */
export const lockedImages = (lock) => ({
  ...lock.images,
  ...Object.fromEntries(Object.entries(lock.kits).flatMap(([name, kit]) => (kit.image ? [[`Kit ${name}`, kit.image]] : []))),
});

/** The tag of a digest-pinned reference that has one, else null. */
export const tagOf = (ref) => ref?.match(/:([^:/@]+)@sha256:/)?.[1] ?? null;

function imageChangesBetween(from, to) {
  const [before, after] = [lockedImages(from), lockedImages(to)];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((name) => before[name] !== after[name]).map((name) => {
    const [was, is] = [tagOf(before[name]), tagOf(after[name])];
    return { name, from: before[name] ?? null, to: after[name] ?? null, ...(was || is ? { version: { from: was, to: is } } : {}) };
  });
}

const namesDiff = (from, to) => ({ added: to.filter((x) => !from.includes(x)), removed: from.filter((x) => !to.includes(x)) });

/** What a sidecar runs, in one string: its image, or the base and packages it is built from. */
const sidecarRuns = ({ image, build }) => image ?? [build.base, ...Object.entries(build.npm).map(([name, version]) => `${name}@${version}`)].join(' + ');
const changedFields = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => canon(a[k] ?? null) !== canon(b[k] ?? null));

function sidecarChanges(from, to) {
  const find = (list, service) => list.find((s) => s.service === service);
  return {
    added: to.filter((s) => !find(from, s.service)).map((s) => ({ service: s.service, runs: sidecarRuns(s) })),
    removed: from.filter((s) => !find(to, s.service)).map((s) => ({ service: s.service, runs: sidecarRuns(s) })),
    changed: to.flatMap((s) => {
      const was = find(from, s.service);
      const fields = was ? changedFields(was, s) : [];
      return fields.length ? [{ service: s.service, from: sidecarRuns(was), to: sidecarRuns(s), fields }] : [];
    }),
  };
}

const plainEntry = ({ layer: _layer, requiresKit: _requiresKit, ...entry }) => entry;

function addonChanges(from, to) {
  const left = from.map(plainEntry);
  const take = (pred) => {
    const i = left.findIndex(pred);
    return i < 0 ? null : left.splice(i, 1)[0];
  };
  const pending = to.map(plainEntry).filter((want) => !take((e) => canon(e) === canon(want)));
  const added = [];
  const changed = [];
  for (const want of pending) {
    const was = take((e) => extensionIdentity(e) === extensionIdentity(want));
    if (was) changed.push({ from: was, to: want });
    else added.push(want);
  }
  return { added, removed: left, changed };
}

/** The fields of each Base, Toolchain and Kit definition that differ, so that nothing changes unnamed. Images are listed apart. */
function definitionChanges(from, to) {
  const all = (lock) => ({ Base: lock.base, Toolchain: lock.toolchain, ...Object.fromEntries(Object.entries(lock.kits).map(([name, kit]) => [`Kit ${name}`, kit])) });
  const [before, after] = [all(from), all(to)];
  return Object.keys(after).flatMap((name) => {
    const fields = before[name] ? changedFields(before[name], after[name]).filter((f) => f !== 'image') : [];
    return fields.length ? [{ name, fields }] : [];
  });
}

/** Every Secret: the Egress Proxy's, and the declared ones a Kit does not fill in with a fixed value. */
const secretNamesOf = ({ plan, secrets }) => [...new Set([...secrets.filter((name) => !(name in plan.devEnv)), ...Object.keys(plan.egressProxyEnv)])];

/**
 * What differs between two assemblies of a project. Names, references and add-on entries only.
 * @param {{lock: object, plan: object, params: object, secrets: string[]}} from
 * @param {{lock: object, plan: object, params: object, secrets: string[]}} to
 */
export function assemblyChanges(from, to) {
  const values = ({ params }) => Object.entries(params).flatMap(([kit, own]) => Object.entries(own).map(([name, value]) => ({ kit, name, value })));
  const valueIn = (list, p) => list.find((x) => x.kit === p.kit && x.name === p.name)?.value ?? null;
  const [before, after] = [values(from), values(to)];
  return {
    images: imageChangesBetween(from.lock, to.lock),
    egress: namesDiff(from.plan.allowDomains, to.plan.allowDomains),
    secrets: namesDiff(secretNamesOf(from), secretNamesOf(to)),
    sidecars: sidecarChanges(from.plan.sidecars, to.plan.sidecars),
    addons: addonChanges(from.plan.mergedAddons.addons, to.plan.mergedAddons.addons),
    params: [...after, ...before.filter((p) => valueIn(after, p) === null)]
      .map((p) => ({ kit: p.kit, name: p.name, from: valueIn(before, p), to: valueIn(after, p) }))
      .filter((p) => p.from !== p.to),
    definitions: definitionChanges(from.lock, to.lock),
  };
}

// ---------- Preview, then apply ----------

/** Identifies a prepared assembly: the text of every file it writes, and the text it writes over. */
function previewId({ project, written }) {
  const onDisk = Object.keys(written).map((file) => (existsSync(join(project, file)) ? readFileSync(join(project, file), 'utf8') : null));
  return createHash('sha256').update(JSON.stringify([written, onDisk])).digest('hex').slice(0, 16);
}

/**
 * Without `apply`: `doc` with the id of this preview, and nothing written. With it: writes the
 * assembly when it is still the previewed one, else refuses and returns the new preview.
 */
export function previewOrApply(command, prepared, apply, doc) {
  const id = previewId(prepared);
  const { project, changed, written } = prepared;
  const deletes = changed.filter((file) => written[file] === null);
  const files = { files: changed.filter((file) => written[file] !== null), ...(deletes.length ? { deletes } : {}) };
  const preview = { applied: false, id, apply: `${command} ${project} --apply ${id}`, ...doc, ...files };
  if (apply === undefined) return { ok: true, dir: project, ...preview };
  if (apply !== id) {
    return { ok: false, dir: project, error: `this is no longer what preview ${JSON.stringify(apply)} showed, so nothing was written; review the new preview below`, ...preview };
  }
  const { warnings = [] } = writeAssembly(prepared);
  return { ok: true, dir: project, applied: true, ...doc, ...files, ...(warnings.length || doc.warnings ? { warnings: [...new Set([...(doc.warnings ?? []), ...warnings])] } : {}) };
}

/** Runs `fn(project)`; a ManifestError becomes `ok: false` with its problems and nothing written. */
export function orProblems(dir, fn) {
  const project = resolve(dir);
  try {
    return { doc: fn(project) };
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return { doc: { ok: false, dir: project, applied: false, error: 'nothing was written', problems: err.problems } };
  }
}

// ---------- update ----------

/** The `update` subcommand: a read-only preview, or with `--apply <id>` that preview written. */
export function update([dir], { apply }, { repo, kitsDir, resolveImage = verifySignedImage, verifyImage: verify = verifyImage }) {
  return orProblems(dir, (project) => {
    const lock = readLock(project);
    if (!lock) throw new ManifestError([`${join(project, LOCK_FILE)} is missing; ${lockfileHint(project)}`]);
    const current = renderFromDisk(project);
    if (current.inputHash !== current.lockedHash) {
      throw new ManifestError([`the project's inputs changed since it was generated; run "assemble ${project}" first, so that the update shows only what it changes itself`]);
    }
    const toolchain = lock.toolchain.name;
    if (!listToolchains(repo).some((t) => t.name === toolchain)) throw new ManifestError([`Toolchain "${toolchain}" is not in this dev-setups checkout`]);

    const verified = verify([toolchain], { current: lock.images.toolchain }, { repo }).doc;
    const image = {
      from: lock.images.toolchain,
      to: verified.image ?? null,
      ...(verified.revision ? { revision: verified.revision } : {}),
      ...(verified.changes ? { versions: verified.changes.versions, log: verified.changes.log } : {}),
      ...(verified.changes?.logNote ? { note: verified.changes.logNote } : verified.current?.error ? { note: `the current image could not be read, so its versions are unknown: ${verified.current.error}` } : {}),
    };
    if (!verified.ok) {
      const { failed, error, detail } = verified;
      return { ok: false, dir: project, applied: false, failed, error: `Toolchain image: ${error}; nothing was written`, ...(detail ? { detail } : {}), toolchain: image };
    }
    if (!verified.upToDate && verified.changes?.newer === false) {
      return { ok: false, dir: project, applied: false, error: 'the published Toolchain image is older than the one this project uses; nothing was written', toolchain: image };
    }

    // A Kit the catalogue dropped keeps its locked definition: one withdrawn Kit must not hold back every other update.
    const manifest = readManifest(project);
    const known = listKits(repo, { kitsDir });
    const kept = kitNames(manifest).filter((name) => !known.includes(name));
    const prepared = prepareAssembly({
      repo, kitsDir, projectDir: project, image: verified.image, manifest, resolveImage,
      pins: { gatewayUrl: lock.gatewayUrl, kits: Object.fromEntries(kept.map((name) => [name, lock.kits[name]])) },
    });

    const drifted = current.differing.map((d) => d.file);
    const warnings = [
      ...kept.map((name) => `Kit "${name}" is no longer in the catalog: it keeps its locked definition and image, and gets no more updates`),
    ];
    if (serializeLock(prepared.lock) === serializeLock(lock)) {
      return { ok: true, dir: project, applied: false, upToDate: true, toolchain: image, ...(warnings.length ? { warnings } : {}) };
    }
    if (drifted.length) warnings.push(`edited by hand, and overwritten by this update: ${drifted.join(', ')}`);
    return previewOrApply('update', prepared, apply, {
      upToDate: false,
      toolchain: image,
      changes: assemblyChanges({ lock, ...current }, { lock: prepared.lock, ...prepared.rendered }),
      ...(warnings.length ? { warnings } : {}),
    });
  });
}
