// Presets: reading and checking `catalog/presets/*.json`, copying them into a project's
// `addons.json` (ADR-0005), and what happens to a project's `kits[]` when entries leave it.
// Only `adoptPresets` writes, and only `addons.json`; `assemble` generates everything else.
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describeEntry, ManifestError, schema, writeAtomic } from './addons/index.mjs';
import { draftLock, isOlderProject, lockfileHint, MANIFEST_FILE, newManifest, readManifest } from './assembler.mjs';
import { listKits, mergeAssembly } from './kit-loader.mjs';
import { LOCK_FILE, readLock } from './lockfile.mjs';
import { ADDONS_PAT_ENV, countTags, manifestProblems, readJson } from './manifests.mjs';
import { kitItem, kitNames, requiredKitProblems, selectKits, unknownParams } from './project-render.mjs';

const PRESET_NAME = new RegExp(schema.definitions.presetName.pattern);

/** What a parsed Preset names that the catalog or the Preset itself lacks, one problem each. */
function catalogProblems(preset, repo, kitsDir) {
  const problems = [];
  const { toolchain } = preset;
  if (toolchain && !existsSync(join(repo, 'catalog/toolchains', toolchain, 'toolchain.json'))) problems.push(`unknown Toolchain "${toolchain}"`);
  const known = listKits(repo, { kitsDir });
  for (const { name } of (preset.kits ?? []).map(kitItem)) {
    if (!known.includes(name)) problems.push(`unknown Kit "${name}" (known: ${known.join(', ')})`);
  }
  return [...problems, ...requiredKitProblems(preset)];
}

/** Every catalog/presets/*.json, parsed and checked. A Preset with problems offers nothing to copy. */
export function listPresets(repo, { kitsDir } = {}) {
  const root = join(repo, 'catalog/presets');
  return readdirSync(root)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => {
      const name = f.slice(0, -'.json'.length);
      const file = join(root, f);
      const problems = [];
      if (!PRESET_NAME.test(name)) problems.push(`file name: "${name}" is not a Preset name (${PRESET_NAME.source})`);
      const { value: preset, error } = readJson(file);
      if (error) problems.push(error);
      else {
        const invalid = manifestProblems(preset);
        problems.push(...invalid);
        if (typeof preset?.description !== 'string' || !preset.description.trim()) problems.push('"description" is required: one line saying what the Preset is for');
        // Top-level egress has no owner, so resync and Preset removal could not tell which
        // domains the Preset brought in. A Preset carries egress on its entries only.
        if (preset && typeof preset === 'object' && 'egress' in preset) problems.push('a Preset has no top-level "egress": put each domain on the entry that needs it (its own "egress")');
        // Container-wide secrets are the project's own: a Preset's secrets are on its MCP entries.
        if (preset && typeof preset === 'object' && 'secrets' in preset) problems.push('a Preset has no top-level "secrets": a secret an MCP server needs goes on that entry ("env" or "bearerTokenEnv"); a container-wide one is the project\'s own');
        const tagged = (e, what) => {
          if (e && typeof e === 'object' && 'preset' in e) problems.push(`${what}: a Preset's own entries carry no "preset" tag; the tag is added when they are copied into a project`);
        };
        (Array.isArray(preset?.addons) ? preset.addons : []).forEach((e, i) => tagged(e, describeEntry(e, i)));
        (Array.isArray(preset?.kits) ? preset.kits : []).forEach((k, i) => tagged(k, `kits[${i}]`));
        if (!invalid.length) problems.push(...catalogProblems(preset, repo, kitsDir));
      }
      const doc = { name, file, description: typeof preset?.description === 'string' ? preset.description : null, problems };
      if (!problems.length) Object.assign(doc, { toolchain: preset.toolchain ?? null, kits: preset.kits ?? [], addons: preset.addons });
      return doc;
    });
}

/** A Preset's `kits[]` item as it is copied into a project. */
export function tagKit(item, preset) {
  const { name, params } = kitItem(item);
  return { name, preset, ...(params ? { params } : {}) };
}

/**
 * A project's `kits[]` without the entries at `indexes`. A Kit that stays through another entry
 * keeps the params only the removed entry set, so the running stack does not change. An entry
 * whose Kit is listed nowhere else stays, untagged, while `neededBy(name)` names add-ons.
 * @param {(name: string) => string[]} neededBy the staying add-ons whose `requiresKit` is `name`
 * @returns {{kits: (string|object)[], removed: {index: number, name: string, keptBy: string[]}[]}}
 *   `keptBy` is empty when nothing in the manifest needs the Kit any more
 */
export function kitsWithout(kits, indexes, neededBy) {
  const next = kits.map((k, i) => (indexes.includes(i) ? null : k));
  const removed = indexes.map((index) => {
    const { name, params = {} } = kitItem(kits[index]);
    const others = next.flatMap((k, i) => (k && kitItem(k).name === name ? [i] : []));
    if (others.length) {
      const set = others.flatMap((i) => Object.keys(kitItem(next[i]).params ?? {}));
      const moved = Object.fromEntries(Object.entries(params).filter(([key]) => !set.includes(key)));
      const to = kitItem(next[others[0]]);
      if (Object.keys(moved).length) next[others[0]] = { ...to, params: { ...to.params, ...moved } };
      const keptBy = others.map((i) => kitItem(next[i]).preset).map((preset) => (preset ? `Preset "${preset}"` : 'the project\'s own "kits" entry'));
      return { index, name, keptBy };
    }
    const keptBy = neededBy(name);
    if (keptBy.length) next[index] = { name, ...(Object.keys(params).length ? { params } : {}) };
    return { index, name, keptBy };
  });
  return { kits: next.filter((k) => k !== null), removed };
}

/** One Toolchain for the project, `--toolchain` and every Preset that names one, or a ManifestError. */
function agreedToolchain(existing, option, presets) {
  const wanted = [
    ...(existing?.toolchain ? [['the project uses', existing.toolchain]] : []),
    ...(option ? [['--toolchain is', option]] : []),
    ...presets.filter((p) => p.toolchain).map((p) => [`Preset "${p.name}" needs`, p.toolchain]),
  ];
  const names = [...new Set(wanted.map(([, name]) => name))];
  if (names.length > 1) throw new ManifestError([`a project has one Toolchain, but ${wanted.map(([who, name]) => `${who} "${name}"`).join(', ')}`]);
  if (!names.length) throw new ManifestError(['neither the project nor these Presets name a Toolchain: pass --toolchain NAME']);
  return names[0];
}

/**
 * Copies Presets into the project's `addons.json`, tagged: all of them or, when anything about the
 * result cannot be assembled, none. Kit params are left to `assemble`, which can be given them.
 * Works before the first `assemble` (it creates the file, also next to a dev container that
 * `assemble --replace` is about to replace) and in a project with a lockfile.
 */
function adopt({ repo, kitsDir, project, names, toolchain }) {
  if (!existsSync(project) || !statSync(project).isDirectory()) throw new ManifestError([`${project} is not a directory`]);
  const previous = readLock(project);
  if (isOlderProject(project)) {
    throw new ManifestError([`${project} has no ${LOCK_FILE}, so it cannot be regenerated; ${lockfileHint(project)}`]);
  }
  const existing = readManifest(project);
  const all = listPresets(repo, { kitsDir });
  const tags = existing ? countTags(existing) : {};
  const problems = [];
  const presets = names.flatMap((name) => {
    const preset = all.find((p) => p.name === name);
    if (!preset) problems.push(`no Preset "${name}"; known: ${all.map((p) => p.name).join(', ') || 'none'}`);
    else if (preset.problems.length) problems.push(...preset.problems.map((p) => `Preset "${name}": ${p}`));
    else if (tags[name]) problems.push(`Preset "${name}" is already adopted; resync it to pick up its changes`);
    else return [preset];
    return [];
  });
  if (problems.length) throw new ManifestError(problems);

  const chosen = agreedToolchain(existing, toolchain, presets);
  const manifest = existing ? structuredClone(existing) : newManifest({ toolchain: chosen, kits: presets.flatMap((p) => p.kits) });
  manifest.toolchain = chosen;
  const kits = [...(existing?.kits ?? []), ...presets.flatMap((p) => p.kits.map((k) => tagKit(k, p.name)))];
  if (kits.length) manifest.kits = kits;
  manifest.addons = [...manifest.addons, ...presets.flatMap((p) => p.addons.map((e) => ({ ...e, preset: p.name })))];

  problems.push(...manifestProblems(manifest), ...requiredKitProblems(manifest));
  if (problems.length) throw new ManifestError(problems);
  const lock = draftLock({ repo, kitsDir, manifest, previous });
  problems.push(...[...selectKits(manifest)].flatMap(([name, params]) => unknownParams(name, params, lock.kits[name])));
  if (problems.length) throw new ManifestError(problems);
  const { hasPrivateAddons } = mergeAssembly({
    toolchain: lock.toolchain.name,
    toolchainUser: lock.toolchain.remoteUser,
    baseManifest: lock.base,
    toolchainManifest: lock.toolchain.manifest,
    kits: Object.values(lock.kits),
    projectManifest: manifest,
  });
  writeAtomic(join(project, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

  const have = kitNames(manifest);
  const dropped = kitNames(existing ?? {}).filter((name) => !have.includes(name));
  const token = hasPrivateAddons ? manifest.addonsPatEnvVar ?? ADDONS_PAT_ENV : null;
  const warnings = [
    ...(token ? [`private add-ons: the add-ons PAT must be in ${token} before the first "up"`] : []),
    ...(dropped.length ? [`default Agent Kit ${dropped.join(', ')} goes, because a Preset names another Agent Kit; add it to "kits" to keep it`] : []),
  ];
  return { ok: true, dir: project, adopted: names, toolchain: manifest.toolchain, kits: have, addonsPatEnvVar: token, changed: [MANIFEST_FILE], ...(warnings.length ? { warnings } : {}) };
}

/** The `adopt-presets` subcommand: `list` is comma-separated Preset names. */
export function adoptPresets([dir, list], { toolchain }, { repo, kitsDir }) {
  const project = resolve(dir);
  const names = [...new Set(list.split(',').map((n) => n.trim()).filter(Boolean))];
  try {
    if (!names.length) throw new ManifestError(['name at least one Preset']);
    return { doc: adopt({ repo, kitsDir, project, names, toolchain }) };
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return { doc: { ok: false, dir: project, error: 'nothing was written', problems: err.problems } };
  }
}
