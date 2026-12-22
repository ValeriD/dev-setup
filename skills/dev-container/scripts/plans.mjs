// Read-only Preset and Kit listing, and removal/disallow planning subcommands.
//
// Removal plans describe changes to the project manifest; `assemble` then regenerates every
// other file. They read the manifest, the Kit definitions in the lockfile and the names in
// the generated `remoteEnv` and compose files, never fetched content: an entry's egress is its own, and the top-level egress
// is what the project itself needs, which removal keeps. The Base and Toolchain layers come
// from the pinned image when it is local (otherwise the plan says they are unknown). The
// container stops receiving a Secret with its last declaration (an MCP entry, the
// top-level `secrets`, a Kit, or a Base or Toolchain layer). The agent makes the edits;
// nothing here writes.
import { join, resolve } from 'node:path';
import { CONTAINER_WIDE, describeEntry, ManifestError } from './addons/index.mjs';
import { detectInputs } from './assembler.mjs';
import { UsageError } from './errors.mjs';
import { DEFAULT_AGENT_KITS, listKits, loadKit, resolveKitParams } from './kit-loader.mjs';
import { readLock } from './lockfile.mjs';
import { kitsWithout, listPresets } from './presets.mjs';
import { kitItem, kitNames, selectKits } from './project-render.mjs';
import { PROJECT, projectLayers } from './image-layers.mjs';
import {
  allowing, composeEnvName, countTags, covers, egressDeclarations, egressGoing, localEnvName,
  readProjectManifest, readRemoteEnv, secretDeclarations, secretsGoing, secretsNeededBy, TOP_LEVEL_EGRESS,
} from './manifests.mjs';

export function presets(_, { name }, { repo, kitsDir }) {
  const all = listPresets(repo, { kitsDir });
  if (!name) return { doc: { ok: true, dir: join(repo, 'catalog/presets'), presets: all } };
  const one = all.find((p) => p.name === name);
  if (!one) return { doc: { ok: false, error: `no Preset "${name}" (catalog/presets/${name}.json); known: ${all.map((p) => p.name).join(', ') || 'none'}` } };
  return { doc: { ok: one.problems.length === 0, preset: one } };
}

/** Every Kit of the catalog with what a choice needs: what it is for, and what the user has to supply. */
export function kits(_, __, { repo, kitsDir }) {
  return {
    doc: {
      ok: true,
      kits: listKits(repo, { kitsDir }).map((name) => {
        try {
          const kit = loadKit(repo, name, { kitsDir });
          return {
            name,
            type: kit.type,
            description: kit.description,
            default: DEFAULT_AGENT_KITS.includes(name),
            requiresToolchain: kit.requiresToolchain ?? [],
            requiredParams: Object.entries(kit.params ?? {}).filter(([, spec]) => spec.default === undefined)
              .map(([param, { description, detectFrom }]) => ({ name: param, description, ...(detectFrom ? { detectFrom } : {}) })),
            secrets: (kit.secrets ?? []).map((s) => s.name),
            problems: [],
          };
        } catch (err) {
          if (!(err instanceof ManifestError)) throw err;
          return { name, problems: err.problems };
        }
      }),
    },
  };
}

/**
 * What else goes in the manifest, and on the host, once a Secret is declared no more: its
 * `hostEnv` mapping (`removeHostEnv`), and the host variable the user no longer needs to
 * export (`unsetOnHost`). Nothing while something still declares it.
 */
function afterLastDeclaration(project, manifest, name, stillDeclaredBy, { fromKit = false } = {}) {
  if (stillDeclaredBy.length) return {};
  // A Kit's Secret reaches the Egress Proxy only, so it has no remoteEnv line.
  const hostVar = localEnvName(readRemoteEnv(project), name) ?? (fromKit ? composeEnvName(project, 'egress-proxy', name) : null);
  return {
    ...(Object.hasOwn(manifest.hostEnv ?? {}, name) ? { removeHostEnv: true } : {}),
    ...(hostVar ? { unsetOnHost: hostVar } : {}),
  };
}

/**
 * The project's Kits as its lockfile defines them, with their params filled in where that is
 * possible. A Kit not assembled yet is left out: nothing of it is in the generated files.
 */
function lockedKits(project, manifest) {
  const lock = readLock(project);
  if (!lock) return [];
  const orNull = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (!(err instanceof ManifestError)) throw err;
      return null;
    }
  };
  const detected = orNull(() => detectInputs({ projectDir: project, manifest, lock }))?.params ?? {};
  return [...selectKits(manifest)].flatMap(([name, chosen]) => {
    const kit = lock.kits[name];
    if (!kit) return [];
    return [orNull(() => resolveKitParams(kit, { explicitParams: { ...detected[name], ...chosen } }).kit) ?? kit];
  });
}

/** Kits as egress layers, so their domains are found like the Base's and the Toolchain's. */
const kitLayers = (kitList) => kitList.map(({ name, addons = [], egress = [] }) => ({ layer: `Kit ${name}`, manifest: { addons, egress } }));

/** The egress layers of the project's assembled Kits; none when its lockfile cannot be read (`validate` reports that). */
export function kitEgressLayers(project, manifest) {
  try {
    return kitLayers(lockedKits(project, manifest));
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return [];
  }
}

/** The Secrets the given Kits declare: name -> declarers. A variable a Kit fills in itself is none. */
function kitSecretDeclarers(kitList) {
  const by = new Map();
  for (const { name: kitName, addons = [], secrets = [], devEnv = {} } of kitList) {
    const filledIn = [...Object.keys(devEnv), ...secrets.map((s) => s.baseUrlEnv)];
    const declared = [...secretDeclarations([{ manifest: { addons } }]).filter(({ name }) => !filledIn.includes(name)), ...secrets.map(({ name }) => ({ name, neededBy: ['egress-proxy'] }))];
    for (const { name, neededBy } of declared) by.set(name, [...(by.get(name) ?? []), ...neededBy.map((n) => `Kit ${kitName}: ${n}`)]);
  }
  return by;
}

/** The image layers' state for a plan's output: read, or unknown with the reason. */
const layersDoc = (image) => (image.known ? { known: true, image: image.image } : { known: false, image: image.image, reason: image.reason });

const unknownLayersNote = (image) =>
  `the Base and Toolchain layers could not be checked (${image.reason}); one of them may still allow a dropped domain or declare a dropped secret, which the container then still receives`;

/**
 * The egress and Secrets that go with the `addons` at `indexes` and the Kits in `going`, each
 * with what still needs it.
 */
function whatGoes(project, manifest, indexes, imageLayers, { staying, going = [] }) {
  const stayingSecrets = kitSecretDeclarers(staying);
  const goingSecrets = kitSecretDeclarers(going);
  return {
    egress: egressGoing(manifest, indexes, [...imageLayers, ...kitLayers(staying)], kitLayers(going)),
    secrets: secretsGoing(manifest, indexes, imageLayers, [...goingSecrets.keys()]).map(({ name, stillDeclaredBy }) => {
      const still = [...stillDeclaredBy, ...(stayingSecrets.get(name) ?? [])];
      return { name, stillDeclaredBy: still, ...afterLastDeclaration(project, manifest, name, still, { fromKit: goingSecrets.has(name) }) };
    }),
  };
}

/** What leaves the stack with a Kit, next to its egress and Secrets. */
const kitParts = (kit) => ({
  sidecars: [kit.sidecar, ...(kit.extraSidecars ?? [])].filter(Boolean).map((x) => x.service),
  addons: (kit.addons ?? []).map(describeEntry),
});

/** Splits the project's assembled Kits by whether `kitsAfter` still selects them. */
function splitKits(project, manifest, kitsAfter) {
  const after = kitNames({ kits: kitsAfter });
  const before = kitNames(manifest);
  const all = lockedKits(project, manifest);
  const returning = after.filter((name) => !before.includes(name));
  return {
    after,
    staying: all.filter((k) => after.includes(k.name)),
    going: all.filter((k) => !after.includes(k.name)),
    // With the last listed Agent Kit gone, the default ones come (back).
    ...(returning.length ? { note: `Agent Kit ${returning.join(', ')} comes in: without an Agent Kit in "kits", every default one is assembled` } : {}),
  };
}

const neededBy = (manifest, name, removed = []) =>
  manifest.addons.flatMap((e, i) => (e.requiresKit === name && !removed.includes(i) ? [describeEntry(e, i)] : []));

export function planRemovePreset([dir, name]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { file: mfFile, manifest } = read;

  const entries = manifest.addons;
  const tags = countTags(manifest);
  if (!tags[name]) return { doc: { ok: false, error: `no entry in ${mfFile} is tagged "preset": "${name}"`, presets: tags } };
  const indexes = entries.flatMap((e, index) => (e.preset === name ? [index] : []));
  const { image } = projectLayers(project, manifest);
  const imageLayers = image.known ? image.layers : [];
  const kitIndexes = (manifest.kits ?? []).flatMap((k, index) => (kitItem(k).preset === name ? [index] : []));
  const { kits: kitsAfter, removed } = kitsWithout(manifest.kits ?? [], kitIndexes, (kit) => neededBy(manifest, kit, indexes));
  const { after, staying, going, note } = splitKits(project, manifest, kitsAfter);
  const goes = whatGoes(project, manifest, indexes, imageLayers, { staying, going });
  return {
    doc: {
      ok: true,
      dir: project,
      preset: name,
      layers: layersDoc(image),
      remove: indexes.map((index) => ({ index, entry: describeEntry(entries[index], index) })),
      kits: removed.map(({ name: kitName, keptBy }) => {
        const kit = going.find((k) => k.name === kitName);
        const stays = after.includes(kitName);
        return { name: kitName, goes: !stays, ...(stays ? { keptBy: keptBy.length ? keptBy : ['it is a default Agent Kit'] } : {}), ...(kit ? kitParts(kit) : {}) };
      }),
      ...(kitIndexes.length ? { kitsAfter } : {}),
      ...(note ? { kitsNote: note } : {}),
      dropsWithEntries: goes.egress,
      secretsWithEntries: goes.secrets,
      ...(image.known ? {} : { note: unknownLayersNote(image) }),
    },
  };
}

/**
 * Removing one Kit, whoever listed it: every `kits[]` entry of that name goes. Refused, naming
 * what to do instead, for a Kit that would stay as a default Agent Kit or that an add-on needs.
 */
export function planRemoveKit([dir, name]) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, ...read } };
  const { manifest } = read;
  const head = { dir: project, kit: name };
  const selected = kitNames(manifest);
  if (!selected.includes(name)) return { doc: { ok: false, ...head, error: `the project has no Kit "${name}"`, kits: selected } };
  const items = manifest.kits ?? [];
  const kitsAfter = items.filter((k) => kitItem(k).name !== name);
  if (kitNames({ kits: kitsAfter }).includes(name)) {
    return { doc: { ok: false, ...head, error: `"${name}" is a default Agent Kit, assembled while "kits" lists no Agent Kit; to drop it, list the Agent Kit to keep (${DEFAULT_AGENT_KITS.filter((n) => n !== name).join(', ')}) in "kits"` } };
  }
  const needers = neededBy(manifest, name);
  if (needers.length) return { doc: { ok: false, ...head, error: `${needers.join(', ')} needs Kit "${name}"; remove that first`, neededBy: needers } };

  const { image } = projectLayers(project, manifest);
  const { staying, going, note } = splitKits(project, manifest, kitsAfter);
  const goes = whatGoes(project, manifest, [], image.known ? image.layers : [], { staying, going });
  const from = items.map(kitItem).filter((k) => k.name === name && k.preset).map((k) => `"${k.preset}"`);
  const [kit] = going;
  return {
    doc: {
      ok: true,
      ...head,
      layers: layersDoc(image),
      ...(kit ? kitParts(kit) : { notAssembled: true }),
      kitsAfter,
      ...(note ? { kitsNote: note } : {}),
      dropsWithKit: goes.egress,
      secretsWithKit: goes.secrets,
      ...(image.known ? {} : { note: unknownLayersNote(image) }),
      ...(from.length ? { presetNote: `this Kit was copied from Preset ${from.join(', ')}; removing it alone leaves the project out of sync with that Preset` } : {}),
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
  const goes = whatGoes(project, manifest, [i], image.known ? image.layers : [], { staying: lockedKits(project, manifest) });
  return {
    doc: {
      ok: true,
      dir: project,
      layers: layersDoc(image),
      remove: { index: i, entry: describeEntry(entry, i), ...(entry.preset ? { preset: entry.preset } : {}) },
      dropsWithEntry: goes.egress,
      secretsWithEntry: goes.secrets,
      ...(image.known ? {} : { note: unknownLayersNote(image) }),
      ...(entry.preset ? { presetNote: `this entry was copied from Preset "${entry.preset}"; removing it alone leaves the project out of sync with that Preset` } : {}),
    },
  };
}

/**
 * Disallowing a domain removes it from the project's top-level `egress`, the only place the
 * user's own domains live. Refused, naming the needer, when anything else would keep it
 * allowed: the Base or Toolchain layer (read from the pinned image), a Kit, or an entry's own `egress`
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
  const declarations = egressDeclarations([...layers, ...kitLayers(lockedKits(project, manifest))]);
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
      ...(image.known ? {} : { note: `the Base and Toolchain layers could not be checked (${image.reason}); one of them may still allow ${host}` }),
    },
  };
}

/**
 * Removing a Secret of the whole container: its name leaves the top-level `secrets` and, unless
 * a Kit or the Base or Toolchain layer (read from the pinned image) declares it too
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
    ...(kitSecretDeclarers(lockedKits(project, manifest)).get(name) ?? []),
  ];
  return {
    doc: {
      ok: true, ...head, layers: layersDoc(image),
      remove: { from: 'top-level secrets', name },
      stillDeclaredBy,
      ...afterLastDeclaration(project, manifest, name, stillDeclaredBy),
      ...(image.known ? {} : { note: `the Base and Toolchain layers could not be checked (${image.reason}); if one of them declares ${name}, the container still receives it` }),
    },
  };
}
