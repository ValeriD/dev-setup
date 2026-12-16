// Read-only Preset listing and removal/disallow planning subcommands.
//
// Removal plans read only the project manifest (and the names in devcontainer.json's
// `remoteEnv`), never fetched content: an entry's egress is its own, and the top-level egress
// is what the project itself needs, which removal keeps. The Base and Variant layers come
// from the pinned image when it is local (otherwise the plan says they are unknown). A Named
// Secret's `remoteEnv` line goes only with its last declaration (an MCP entry, the top-level
// `secrets`, or a Base or Variant layer). The agent makes the edits; nothing here writes.
import { join, resolve } from 'node:path';
import { CONTAINER_WIDE, describeEntry } from '../../../installer/src/index.mjs';
import { UsageError } from './errors.mjs';
import { PROJECT, projectLayers } from './image-layers.mjs';
import {
  allowing, countTags, covers, egressDeclarations, egressGoing, listPresets, localEnvName,
  readProjectManifest, readRemoteEnv, secretDeclarations, secretsGoing, secretsNeededBy, TOP_LEVEL_EGRESS,
} from './manifests.mjs';

export function presets(_, { name }, { repo }) {
  const all = listPresets(repo);
  if (!name) return { doc: { ok: true, dir: join(repo, 'presets'), presets: all } };
  const one = all.find((p) => p.name === name);
  if (!one) return { doc: { ok: false, error: `no Preset "${name}" (presets/${name}.json); known: ${all.map((p) => p.name).join(', ') || 'none'}` } };
  return { doc: { ok: one.problems.length === 0, preset: one } };
}

/**
 * What happens to a secret's `remoteEnv` line once a declaration goes: "keep" while something
 * still declares it, "delete" when this was the last declaration, "none" when there is no
 * line. On "delete", `unsetOnHost` names the host variable the user no longer needs to export.
 */
export function remoteEnvFate(remoteEnv, name, stillDeclared) {
  if (!remoteEnv || !Object.hasOwn(remoteEnv, name)) return { remoteEnv: 'none' };
  if (stillDeclared) return { remoteEnv: 'keep' };
  const hostEnv = localEnvName(remoteEnv, name);
  return { remoteEnv: 'delete', ...(hostEnv ? { unsetOnHost: hostEnv } : {}) };
}

/** The image layers' state for a plan's output: read, or unknown with the reason. */
export const layersDoc = (image) => (image.known ? { known: true, image: image.image } : { known: false, image: image.image, reason: image.reason });

export const unknownLayersNote = (image) =>
  `the Base and Variant layers could not be checked (${image.reason}); one of them may still allow a dropped domain or declare a dropped secret, so its remoteEnv line may still be needed`;

export const secretsPlan = (project, manifest, indexes, imageLayers) => {
  const remoteEnv = readRemoteEnv(project);
  return secretsGoing(manifest, indexes, imageLayers).map((s) => ({ ...s, ...remoteEnvFate(remoteEnv, s.name, s.stillDeclaredBy.length > 0) }));
};

export function planRemovePreset([dir, name]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { file: mfFile, manifest } = read;

  const entries = manifest.extensions;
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
  const entries = manifest.extensions;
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
 * the Base or Variant layer (read from the pinned image) declares it too, its `remoteEnv` line
 * goes. Refused, naming the entries, while an MCP entry still declares it: that is removing the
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
  const keptBy = image.known ? secretDeclarations(image.layers).filter((s) => s.name === name) : [];
  return {
    doc: {
      ok: true, ...head, layers: layersDoc(image),
      remove: { from: 'top-level secrets', name },
      ...remoteEnvFate(readRemoteEnv(project), name, keptBy.length > 0),
      ...(keptBy.length ? { remoteEnvKeptFor: keptBy } : {}),
      ...(image.known ? {} : { note: `the Base and Variant layers could not be checked (${image.reason}); if one of them declares ${name}, its remoteEnv line is still needed` }),
    },
  };
}
