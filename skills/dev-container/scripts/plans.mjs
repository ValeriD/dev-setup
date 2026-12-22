// Read-only Preset listing and removal/disallow planning subcommands.
//
// Removal plans describe changes to the project manifest; `assemble` then regenerates every
// other file. They read the manifest, the Kit definitions in the lockfile and the names in
// devcontainer.json's `remoteEnv`, never fetched content: an entry's egress is its own, and the top-level egress
// is what the project itself needs, which removal keeps. The Base and Variant layers come
// from the pinned image when it is local (otherwise the plan says they are unknown). The
// container stops receiving a Named Secret with its last declaration (an MCP entry, the
// top-level `secrets`, a Kit, or a Base or Variant layer). The agent makes the edits;
// nothing here writes.
import { join, resolve } from 'node:path';
import { CONTAINER_WIDE, describeEntry } from './addons/index.mjs';
import { UsageError } from './errors.mjs';
import { readLock } from './lockfile.mjs';
import { kitNames } from './project-render.mjs';
import { PROJECT, projectLayers } from './image-layers.mjs';
import {
  allowing, countTags, covers, egressDeclarations, egressGoing, listPresets, localEnvName,
  readProjectManifest, readRemoteEnv, secretDeclarations, secretsGoing, secretsNeededBy, TOP_LEVEL_EGRESS,
} from './manifests.mjs';

export function presets(_, { name }, { repo }) {
  const all = listPresets(repo);
  if (!name) return { doc: { ok: true, dir: join(repo, 'catalog/presets'), presets: all } };
  const one = all.find((p) => p.name === name);
  if (!one) return { doc: { ok: false, error: `no Preset "${name}" (catalog/presets/${name}.json); known: ${all.map((p) => p.name).join(', ') || 'none'}` } };
  return { doc: { ok: one.problems.length === 0, preset: one } };
}

/**
 * What else goes in the manifest, and on the host, once a Secret is declared no more: its
 * `hostEnv` mapping (`removeHostEnv`), and the host variable the user no longer needs to
 * export (`unsetOnHost`). Nothing while something still declares it.
 */
export function afterLastDeclaration(project, manifest, name, stillDeclaredBy) {
  if (stillDeclaredBy.length) return {};
  const hostVar = localEnvName(readRemoteEnv(project), name);
  return {
    ...(Object.hasOwn(manifest.hostEnv ?? {}, name) ? { removeHostEnv: true } : {}),
    ...(hostVar ? { unsetOnHost: hostVar } : {}),
  };
}

/** The Secrets the project's Kits declare, from the definitions in its lockfile: name -> declarers. */
function kitSecretDeclarers(project, manifest) {
  const lock = readLock(project);
  const by = new Map();
  for (const kitName of lock ? kitNames(manifest) : []) {
    const { addons = [], secrets = [] } = lock.kits[kitName] ?? {};
    const declared = [...secretDeclarations([{ manifest: { addons } }]), ...secrets.map(({ name }) => ({ name, neededBy: ['egress-proxy'] }))];
    for (const { name, neededBy } of declared) by.set(name, [...(by.get(name) ?? []), ...neededBy.map((n) => `Kit ${kitName}: ${n}`)]);
  }
  return by;
}

/** The image layers' state for a plan's output: read, or unknown with the reason. */
export const layersDoc = (image) => (image.known ? { known: true, image: image.image } : { known: false, image: image.image, reason: image.reason });

export const unknownLayersNote = (image) =>
  `the Base and Variant layers could not be checked (${image.reason}); one of them may still allow a dropped domain or declare a dropped secret, which the container then still receives`;

export const secretsPlan = (project, manifest, indexes, imageLayers) => {
  const byKit = kitSecretDeclarers(project, manifest);
  return secretsGoing(manifest, indexes, imageLayers).map(({ name, stillDeclaredBy }) => {
    const still = [...stillDeclaredBy, ...(byKit.get(name) ?? [])];
    return { name, stillDeclaredBy: still, ...afterLastDeclaration(project, manifest, name, still) };
  });
};

export function planRemovePreset([dir, name]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { file: mfFile, manifest } = read;

  const entries = manifest.addons;
  const tags = countTags(entries);
  if (!tags[name]) return { doc: { ok: false, error: `no entry in ${mfFile} is tagged "preset": "${name}"`, presets: tags } };
  const indexes = entries.flatMap((e, index) => (e.preset === name ? [index] : []));
  const { image } = projectLayers(project, manifest);
  const imageLayers = image.known ? image.layers : [];
  return {
    doc: {
      ok: true,
      dir: project,
      preset: name,
      layers: layersDoc(image),
      remove: indexes.map((index) => ({ index, entry: describeEntry(entries[index], index) })),
      dropsWithEntries: egressGoing(manifest, indexes, imageLayers),
      secretsWithEntries: secretsPlan(project, manifest, indexes, imageLayers),
      ...(image.known ? {} : { note: unknownLayersNote(image) }),
    },
  };
}

export function planRemove([dir, index]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { manifest } = read;
  const entries = manifest.addons;
  const i = Number(index);
  if (!/^\d+$/.test(index) || i >= entries.length) {
    throw new UsageError(`INDEX must be one of: ${entries.map((e, n) => `${n} = ${describeEntry(e, n)}`).join('; ') || '(the manifest has no entries)'}`);
  }
  const entry = entries[i];
  const { image } = projectLayers(project, manifest);
  const imageLayers = image.known ? image.layers : [];
  return {
    doc: {
      ok: true,
      dir: project,
      layers: layersDoc(image),
      remove: { index: i, entry: describeEntry(entry, i), ...(entry.preset ? { preset: entry.preset } : {}) },
      dropsWithEntry: egressGoing(manifest, [i], imageLayers),
      secretsWithEntry: secretsPlan(project, manifest, [i], imageLayers),
      ...(image.known ? {} : { note: unknownLayersNote(image) }),
      ...(entry.preset ? { presetNote: `this entry was copied from Preset "${entry.preset}"; removing it alone leaves the project out of sync with that Preset` } : {}),
    },
  };
}

/**
 * Disallowing a domain removes it from the project's top-level `egress`, the only place the
 * user's own domains live. Refused, naming the needer, when anything else would keep it
 * allowed: the Base or Variant layer (read from the pinned image), or an entry's own `egress`
 * (own or a parent domain). A parent domain in the project's own top-level `egress` does not
 * refuse: the line is redundant, removed, and the plan names the covering domain. Removing a
 * domain an entry needs is removing that entry.
 */
export function planDisallow([dir, domain]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { file: mfFile, manifest } = read;
  const host = domain.toLowerCase();
  const { image, layers } = projectLayers(project, manifest);
  const declarations = egressDeclarations(layers);
  const isThis = (d) => d.layer === PROJECT && d.neededBy === TOP_LEVEL_EGRESS && d.domain === host;
  const allowers = allowing(declarations, host).filter((d) => !isThis(d));
  const isTopParent = (d) => d.layer === PROJECT && d.neededBy === TOP_LEVEL_EGRESS && d.domain !== host;
  const neededBy = allowers.filter((d) => !isTopParent(d));
  const coveredBy = allowers.filter(isTopParent);
  const head = { dir: project, domain: host, layers: layersDoc(image) };

  if (!(manifest.egress ?? []).includes(host)) {
    return {
      doc: {
        ok: false, ...head,
        error: `${host} is not in the top-level "egress" of ${mfFile}; only the project's own domains can be disallowed`,
        allowedBy: neededBy,
      },
    };
  }
  if (neededBy.length) {
    return {
      doc: {
        ok: false, ...head,
        error: `${host} stays allowed while something else needs it; removing it from the top-level "egress" would change nothing`,
        neededBy,
      },
    };
  }
  return {
    doc: {
      ok: true, ...head,
      remove: { from: TOP_LEVEL_EGRESS, domain: host },
      // A project top-level parent domain keeps it reachable: the removed line was redundant.
      ...(coveredBy.length ? { coveredBy, coveredNote: `${host} stays reachable through ${coveredBy.map((d) => d.domain).join(', ')}` } : {}),
      // A subdomain declared elsewhere stays allowed on its own.
      subdomainsStayAllowed: declarations.filter((d) => d.domain !== host && covers(host, d.domain)),
      ...(image.known ? {} : { note: `the Base and Variant layers could not be checked (${image.reason}); one of them may still allow ${host}` }),
    },
  };
}

/**
 * Removing a container-wide Named Secret: its name leaves the top-level `secrets` and, unless
 * a Kit or the Base or Variant layer (read from the pinned image) declares it too
 * (`stillDeclaredBy`), the container stops receiving it. Refused, naming the entries, while an MCP entry still declares it: that is removing the
 * entry. Names only: the `remoteEnv` value is never read beyond its host variable name.
 */
export function planRemoveSecret([dir, name]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { file: mfFile, manifest } = read;
  const declarers = secretsNeededBy(manifest).get(name) ?? [];
  const head = { dir: project, name };
  if (!declarers.length) return { doc: { ok: false, ...head, error: `${name} is not declared in ${mfFile} (an MCP entry or the top-level "secrets")` } };
  const mcp = declarers.filter((d) => d !== CONTAINER_WIDE);
  if (mcp.length) {
    return { doc: { ok: false, ...head, error: `${name} is still declared by ${mcp.join(', ')}; it goes when that entry is removed`, neededBy: mcp } };
  }
  const { image } = projectLayers(project, manifest);
  const stillDeclaredBy = [
    ...(image.known ? secretDeclarations(image.layers) : []).filter((s) => s.name === name).flatMap((s) => s.neededBy.map((by) => `${s.layer}: ${by}`)),
    ...(kitSecretDeclarers(project, manifest).get(name) ?? []),
  ];
  return {
    doc: {
      ok: true, ...head, layers: layersDoc(image),
      remove: { from: 'top-level secrets', name },
      stillDeclaredBy,
      ...afterLastDeclaration(project, manifest, name, stillDeclaredBy),
      ...(image.known ? {} : { note: `the Base and Variant layers could not be checked (${image.reason}); if one of them declares ${name}, the container still receives it` }),
    },
  };
}
