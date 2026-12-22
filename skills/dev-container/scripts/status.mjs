// `status`: what a Consuming Project runs and what is out of date, as one JSON
// document. Read-only: it writes nothing, and reports host environment variables
// by name and whether they are set, never their values.
//
// Live state only, no cache: the project's files, the Presets in this checkout,
// committer dates of Pinned Refs (fetched with the installer's fetchBySha into a
// fresh temp directory and only read), npm publish times, the registry (through
// verify-image), the Base and Variant layers in the pinned image (image-layers.mjs:
// copied out of a never-started container, never pulled), and the running container
// (found by its devcontainer label).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_GIT_BASE, describeEntry, fetchBySha, repoUrl } from './addons/index.mjs';
import { copyFileFromContainer, docker } from './docker.mjs';
import { addonsPatVarNeeded, lockfileHint } from './assembler.mjs';
import { envPresence, shadowWarnings } from './secret-provider.mjs';
import { lastObject, npmView } from './inspect.mjs';
import { PROJECT, projectLayers } from './image-layers.mjs';
import { LOCK_FILE } from './lockfile.mjs';
import {
  allowing, canon, composeBuildPatEnv, composeEnvExpressionsHash, composeEnvPassed, countTags, ENV_EXPRESSIONS_LABEL, egressCoverage, egressDeclarations, extensionIdentity, localEnvName, PAT_ENV, readProjectManifest, readRemoteEnv, secretDeclarations, secretSource,
} from './manifests.mjs';
import { kitsWithout, listPresets, tagKit } from './presets.mjs';
import { kitEgressLayers } from './plans.mjs';
import { kitItem } from './project-render.mjs';
import { validate } from './project.mjs';
import { verifyImage } from './registry.mjs';

/** Hash of the project manifest applied at container start, or "none" (used for pendingRecreate detection). */
export const APPLIED_HASH_PATH = '/run/dev-setup/applied-manifest';
/** Host variables commits inside the container need (design: "Host git identity"). */
export const GIT_IDENTITY = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL'];
/** The container variable mapped to the host PAT variable (`--pat-env-var`). */
export { PAT_ENV };
const DAY = 86400e3;

const gitBase = () => process.env.DEV_SETUP_GIT_BASE || DEFAULT_GIT_BASE;
const ageDays = (iso) => (iso ? Math.floor((Date.now() - Date.parse(iso)) / DAY) : null);
const sha256 = (buf) => `sha256:${createHash('sha256').update(buf).digest('hex')}`;

/**
 * `ctx` carries `repo` (and optional `validate` / `verifyImage` overrides for tests).
 */
export function status([dir], { 'skip-image-check': skipImage, domain }, ctx) {
  const project = resolve(dir);
  const read = readProjectManifest(project);
  if (read.error) return { doc: { ok: false, dir: project, ...read } };
  const { manifest } = read;
  const runValidate = ctx.validate ?? validate;
  const validated = runValidate([project], {}, ctx).doc;
  const remoteEnv = readRemoteEnv(project);
  const { image, layers } = projectLayers(project, manifest);

  return {
    doc: {
      ok: true,
      dir: project,
      problems: validated.problems,
      ...(existsSync(join(project, LOCK_FILE)) ? {} : { noLockfile: `the project has no ${LOCK_FILE}, so it cannot be regenerated or updated; ${lockfileHint(project)}` }),
      image: imageStatus(validated, skipImage, ctx),
      presets: presetStatus(ctx, manifest),
      addons: addonAges(manifest.addons),
      layers: layersDoc(image),
      egress: egressStatus(image, [...layers, ...kitEgressLayers(project, manifest)], domain),
      env: hostEnv(project, validated.secrets ?? [], image, remoteEnv, buildPat(project, ctx)),
      container: containerStatus(project, validated.image, remoteEnv),
    },
  };
}

// ---------- Layers and egress coverage ----------

/** Which layers were read from the pinned image, or why they are unknown. */
function layersDoc(image) {
  if (!image.known) return { known: false, image: image.image, reason: image.reason };
  return { known: true, image: image.image, read: image.layers.map(({ layer, toolchain }) => ({ layer, ...(toolchain ? { toolchain } : {}) })) };
}

/**
 * Every egress domain of the three layers and the project's Kits with who declares it and which parent domains
 * already allow it. With `domain`: whether that host is already allowed, and by what;
 * `allowed: null` when nothing in the project allows it and the image layers are unknown,
 * and a `note` whenever they are unknown.
 */
function egressStatus(image, layers, domain) {
  const declarations = egressDeclarations(layers);
  const doc = { domains: egressCoverage(declarations) };
  if (domain) {
    const host = domain.toLowerCase();
    const allowedBy = allowing(declarations, host);
    doc.check = {
      domain: host,
      allowed: allowedBy.length ? true : image.known ? false : null,
      allowedBy,
      ...(image.known ? {} : { note: `Base coverage could not be checked: ${image.reason}` }),
    };
  }
  return doc;
}

// ---------- Image ----------

function imageStatus(validated, skip, ctx) {
  const doc = { current: validated.image ?? null, toolchain: validated.toolchain ?? null };
  if (skip) return { ...doc, latest: null, newerVerified: null, note: 'registry not checked (--skip-image-check)' };
  if (!doc.toolchain) return { ...doc, latest: null, newerVerified: null, note: 'the image is not one of this repository\'s Toolchains; nothing to compare with' };
  const runVerifyImage = ctx.verifyImage ?? verifyImage;
  const r = runVerifyImage([doc.toolchain], { current: doc.current }, ctx).doc;
  if (!r.ok) return { ...doc, latest: { ok: false, failed: r.failed, error: r.error, ...(r.image ? { image: r.image } : {}) }, newerVerified: null };
  const newer = r.changes?.newer ?? null;
  return {
    ...doc,
    latest: {
      ok: true, verified: true, image: r.image, revision: r.revision, upToDate: r.upToDate ?? null, newer, versions: r.changes?.versions ?? null,
      ...(r.changes?.logNote ? { note: r.changes.logNote } : r.current?.error ? { note: `the current image could not be read: ${r.current.error}` } : {}),
    },
    // true only when the verified image is a later revision; null when that cannot be told.
    newerVerified: r.upToDate ? false : newer,
  };
}

// ---------- Presets ----------

const untagged = ({ preset, ...rest }) => rest;

/**
 * Per adopted Preset (by tag): whether the project's tagged entries and Kits still equal the
 * Preset file, the per-entry diff (an entry's egress is part of it), and exactly what a
 * resync writes. Kits compare by name: their `params` are the project's to change.
 */
function presetStatus({ repo, kitsDir }, manifest) {
  const presets = new Map(listPresets(repo, { kitsDir }).map((p) => [p.name, p]));
  const names = Object.keys(countTags(manifest));
  return names.map((name) => {
    const tagged = manifest.addons.flatMap((e, index) => (e.preset === name ? [{ index, entry: untagged(e) }] : []));
    const p = presets.get(name);
    const base = { name, entries: tagged.length, indexes: tagged.map((t) => t.index) };
    if (!p) return { ...base, state: 'missing', note: `catalog/presets/${name}.json no longer exists; the project keeps its copies` };
    if (p.problems.length) return { ...base, state: 'invalid', problems: p.problems, note: `catalog/presets/${name}.json has problems; fix the Preset before resyncing` };

    const left = [...tagged];
    const take = (pred) => {
      const i = left.findIndex(pred);
      return i < 0 ? null : left.splice(i, 1)[0];
    };
    // Exact copies first, then the same extension at another Pinned Ref or with other fields.
    const pending = p.addons.filter((want) => !take((t) => canon(t.entry) === canon(want)));
    const added = [];
    const changed = [];
    for (const want of pending) {
      const hit = take((t) => extensionIdentity(t.entry) === extensionIdentity(want));
      if (hit) changed.push({ index: hit.index, from: hit.entry, to: want, describe: describeEntry(want, hit.index) });
      else added.push(want);
    }
    const removed = left.map((t) => ({ index: t.index, entry: t.entry, describe: describeEntry(t.entry, t.index) }));
    const kits = kitDrift(manifest, p);
    const drifted = added.length + changed.length + removed.length > 0 || kits !== null;
    return {
      ...base,
      state: drifted ? 'drifted' : 'in-sync',
      ...(drifted ? {
        diff: { added, changed, removed, ...(kits ? { kits: kits.diff } : {}) },
        // Replace the entries at `indexes` with these, in this order. A Preset carries egress
        // only on its entries, so this carries every egress change too. `kits`, when there, is
        // the project's whole new `kits` array.
        resync: { entries: p.addons.map((e) => ({ ...e, preset: name })), ...(kits ? { kits: kits.resync } : {}) },
      } : {}),
    };
  });
}

/** The Kits a Preset gained or lost since the project copied it: null when none. */
function kitDrift(manifest, preset) {
  const kits = manifest.kits ?? [];
  const wanted = preset.kits.map((k) => kitItem(k).name);
  const tagged = kits.flatMap((k, index) => (k.preset === preset.name ? [{ index, name: k.name }] : []));
  const added = preset.kits.filter((k) => !tagged.some((t) => t.name === kitItem(k).name));
  const removed = tagged.filter((t) => !wanted.includes(t.name));
  if (!added.length && !removed.length) return null;
  const staying = [...manifest.addons.filter((e) => e.preset !== preset.name), ...preset.addons];
  const neededBy = (name) => staying.filter((e) => e.requiresKit === name).map(describeEntry);
  return {
    diff: { added: added.map((k) => kitItem(k).name), removed: removed.map((t) => t.name) },
    resync: [...kitsWithout(kits, removed.map((t) => t.index), neededBy).kits, ...added.map((k) => tagKit(k, preset.name))],
  };
}

// ---------- Pinned Ref ages ----------

/** Commit date of `sha` in `ownerRepo`, fetched by SHA into a temp directory and read with git: { date } or { error }. */
function commitDate(ownerRepo, sha, cache) {
  const key = `${ownerRepo}@${sha}`;
  if (!cache.has(key)) {
    let r;
    try {
      const co = fetchBySha(repoUrl(ownerRepo, gitBase()), sha);
      try {
        const out = spawnSync('git', ['--git-dir', join(co.dir, '.git'), 'show', '-s', '--format=%cI', sha], { encoding: 'utf8' });
        r = out.status === 0 ? { date: out.stdout.trim() } : { error: `cannot read the committer date: ${out.stderr.trim()}` };
      } finally {
        co.cleanup();
      }
    } catch (err) {
      r = { error: err.message };
    }
    cache.set(key, r);
  }
  return cache.get(key);
}

/** npm publish time of an exact version: { date } or { error }. */
function publishDate(pkg, version, cache) {
  if (!cache.has(pkg)) cache.set(pkg, npmView([pkg, 'time']));
  const t = cache.get(pkg);
  if (t.error) return { error: `cannot read publish times of ${pkg}: ${t.error}` };
  const date = lastObject(t.value)?.[version];
  return date ? { date } : { error: `${pkg} has no publish time for ${version}` };
}

function addonAges(addons) {
  const commits = new Map();
  const times = new Map();
  return addons.map((e, index) => {
    const s = e.source ?? {};
    const doc = { index, entry: describeEntry(e, index), kind: e.kind, agents: e.agents, ...(e.preset ? { preset: e.preset } : {}) };
    let pinned = null;
    let when = {};
    if (s.sha) {
      pinned = { type: 'sha', value: s.sha };
      when = commitDate(s.github ?? s.marketplace, s.sha, commits);
    } else if (s.npm) {
      pinned = { type: 'version', value: s.version };
      when = publishDate(s.npm, s.version, times);
    }
    if (!pinned) return { ...doc, pinnedRef: null, note: 'no Pinned Ref: a remote MCP server declares its egress domains instead (node-devcontainer D2)' };
    return { ...doc, pinnedRef: pinned, date: when.date ?? null, ageDays: ageDays(when.date), ...(when.error ? { error: when.error } : {}) };
  });
}

// ---------- Host environment ----------

/**
 * Which host variables the container expects and whether each is set on this host: the
 * Named Secrets of the Base and Variant layers (from the image) and of the project, then
 * git identity. Names only: a value is never read into the output.
 */
function hostEnv(project, projectSecrets, image, remoteEnv, addonsPat) {
  const vars = { ...projectHostVars(project, remoteEnv), addonsPatVar: addonsPat?.hostEnv ?? null };
  const layerSecrets = (image.known ? secretDeclarations(image.layers) : []).map((s) => ({ ...s, source: secretSource(project, remoteEnv, s.name) }));
  // Every host variable this status looks at, asked of the Secret Provider once.
  const presence = envPresence(project, hostNames(remoteEnv, [], [...layerSecrets.map((s) => s.source), ...projectSecrets], vars));
  const isSet = (name) => presence.set[name];
  /** A source from `secretSource` with whether its host variable is set. A fixed compose value needs none. */
  const withSet = (source) => ({ ...source, set: source.hostEnv ? isSet(source.hostEnv) : Boolean(source.via) });
  const passed = (source, name) => ({
    ...withSet(source),
    ...(source.hostEnv || source.via ? {} : { note: `devcontainer.json has no remoteEnv "${name}" host reference and no compose service provides it, so the container does not receive it` }),
  });
  const secretDocs = [
    ...layerSecrets.map(({ name, layer, neededBy, source }) => ({ name, layer, neededBy, ...passed(source, name) })),
    ...projectSecrets.map((s) => ({ name: s.name, layer: PROJECT, neededBy: s.neededBy, ...withSet({ hostEnv: s.hostEnv, ...(s.via ? { via: s.via } : {}) }) })),
    ...vars.kitSecrets.map((s) => ({ ...s, layer: KIT_LAYER, neededBy: 'egress-proxy', set: isSet(s.hostEnv) })),
  ];
  const gitDocs = GIT_IDENTITY.map((name) => {
    const hostVar = vars.gitVars[name] ?? null;
    return { name, hostEnv: hostVar, set: hostVar ? isSet(hostVar) : false, ...(hostVar ? {} : { note: `the dev service's compose environment has no ${name}: \${${name}:-}` }) };
  });
  // Unknown (null) is not reported as missing: the provider could not be asked.
  const addonsDoc = addonsPatStatus(addonsPat, isSet);
  const missing = [...new Set([...secretDocs, ...gitDocs, ...(addonsDoc ? [addonsDoc] : [])].filter((d) => d.set === false).map((d) => d.hostEnv ?? d.name))];
  const { shadowed } = presence;
  return {
    provider: presence.provider,
    secrets: secretDocs, gitIdentity: gitDocs, missing, pat: patStatus(vars.patVar, isSet), addonsPat: addonsDoc,
    ...(shadowed.length ? { warnings: shadowWarnings(presence.provider.name, shadowed) } : {}),
  };
}

/** `layer` of a Kit Secret in `env.secrets`: a name only the `egress-proxy` service receives (kit-loader renders it as `NAME: ${NAME:-}`). */
const KIT_LAYER = 'kit';

/** Read compose-derived host variable bindings once per status/up check: git identity, Kit Secrets, and the PAT. */
function projectHostVars(project, remoteEnv) {
  const devPassed = composeEnvPassed(project, 'dev');
  const proxyPassed = composeEnvPassed(project, 'egress-proxy');
  const gitVars = Object.fromEntries(devPassed.map((x) => [x.name, x.hostEnv]));
  const patVar = localEnvName(remoteEnv, PAT_ENV) ?? proxyPassed.find((x) => x.name === PAT_ENV)?.hostEnv ?? null;
  const kitSecrets = proxyPassed.filter((s) => s.name !== PAT_ENV && s.hostEnv !== patVar);
  return { gitVars, kitSecrets, patVar };
}

/**
 * The one collector of host variable names a status looks at: git identity, the remoteEnv lines named in
 * `remoteNames`, the sources of declared Secrets, Kit Secrets and the PAT. Deduplicated, falsy entries dropped.
 */
const hostNames = (remoteEnv, remoteNames, sources, vars) => [...new Set([
  ...GIT_IDENTITY.map((n) => vars.gitVars[n] ?? null),
  ...remoteNames.map((n) => localEnvName(remoteEnv, n)),
  ...sources.map((s) => s.hostEnv),
  ...vars.kitSecrets.map((s) => s.hostEnv),
  vars.patVar,
  vars.addonsPatVar,
].filter(Boolean))];

/**
 * The PAT host variable, by name only. An unset one is a note, not a `missing` entry:
 * only `git push` needs it. null without such a line.
 */
function patStatus(hostVar, isSet) {
  if (!hostVar) return null;
  const set = isSet(hostVar);
  return { name: PAT_ENV, hostEnv: hostVar, set, ...(set === false ? { note: `${hostVar} unset: \`git push\` from the container will fail` } : {}) };
}

/**
 * The host variable the image build takes the add-ons PAT from, or null without private add-ons.
 * With a lockfile it is what `up` asks for; without one, what the compose file passes, which in
 * files from before the separate PAT is the repository PAT's (`shared`).
 */
function buildPat(project, { repo, kitsDir }) {
  if (existsSync(join(project, LOCK_FILE))) {
    const hostEnv = addonsPatVarNeeded({ repo, kitsDir, projectDir: project });
    return hostEnv ? { hostEnv } : null;
  }
  const hostEnv = composeBuildPatEnv(project);
  return hostEnv ? { hostEnv, shared: hostEnv === PAT_ENV, hint: lockfileHint(project) } : null;
}

/** The add-ons PAT host variable, by name only. */
function addonsPatStatus(pat, isSet) {
  if (!pat) return null;
  const set = isSet(pat.hostEnv);
  const note = pat.shared
    ? `these files still use the repository PAT for private add-ons; to give them a separate one, ${pat.hint}`
    : set === false ? `${pat.hostEnv} unset: \`up\` stops, because private add-ons cannot be fetched` : null;
  return { hostEnv: pat.hostEnv, set, ...(note ? { note } : {}) };
}

/** Shadow warnings for `H up`: names behind the project's remoteEnv `${localEnv:…}` lines, git identity, Kit Secrets and the PAT, set both on the host and by the provider. */
export function shadowWarningsFor(project) {
  const remoteEnv = readRemoteEnv(project);
  const vars = { ...projectHostVars(project, remoteEnv), addonsPatVar: composeBuildPatEnv(project) };
  const { provider, shadowed } = envPresence(project, hostNames(remoteEnv, Object.keys(remoteEnv ?? {}), [], vars));
  return shadowWarnings(provider.name, shadowed);
}

// ---------- Container ----------

/** The applied hash of a running container, read as `node`, or null. */
function execRead(id) {
  const r = docker(['exec', '-u', 'node', id, 'cat', APPLIED_HASH_PATH]);
  return r.code === 0 ? r.out : null;
}

const layers = (ref) => {
  const r = docker(['image', 'inspect', ref, '--format', '{{json .RootFS.Layers}}']);
  return r.code === 0 ? JSON.parse(r.out) : null;
};

/**
 * The project's container, found by its devcontainer.local_folder label, and whether
 * it runs the current config: the applied manifest hash written by the start-up step,
 * the image (the CLI may run a derived `vsc-…-uid` image, so its layers must start
 * with the configured image's), the remoteEnv it was created with (Secrets), and the compose environment expressions (git identity, the PAT) it was created from.
 */
function containerStatus(project, configured, remoteEnv) {
  const ps = docker(['ps', '-a', '--filter', `label=devcontainer.local_folder=${project}`, '--format', '{{.ID}}\t{{.State}}']);
  if (ps.code !== 0) return { found: null, pendingRecreate: null, reasons: [], error: `cannot list containers: ${ps.err}` };
  const rows = ps.out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  if (!rows.length) return { found: false, pendingRecreate: null, reasons: [], note: 'no container for this project; the next start creates one from the current config' };
  const [id, state] = rows[0];
  const doc = { found: true, id, state, ...(rows.length > 1 ? { note: `${rows.length} containers carry this folder's label; showing the first` } : {}) };

  const manifestFile = join(project, '.devcontainer/addons.json');
  const manifestHash = existsSync(manifestFile) ? sha256(readFileSync(manifestFile)) : 'none';
  const reasons = [];
  const unknown = [];

  const info = docker(['inspect', id, '--format', '{{json .Config.Labels}}\t{{.Image}}']);
  const [labelsJson, imageId] = info.code === 0 ? info.out.split('\t') : ['null', null];
  const labels = JSON.parse(labelsJson || 'null') ?? {};

  // Image: the configured image's layers must be a prefix of the container image's.
  const have = imageId ? layers(imageId) : null;
  const want = configured ? layers(configured) : null;
  if (!configured || !have) unknown.push('the container image could not be compared');
  else if (!want) reasons.push(`devcontainer.json names ${configured}, which is not in the local image store, so it is not the image the container runs (a recreate pulls it)`);
  else if (want.some((l, i) => have[i] !== l)) reasons.push(`devcontainer.json names ${configured}, which is not the image the container runs`);

  // remoteEnv: the CLI records the config's own properties as the last metadata entry.
  let meta = null;
  try {
    meta = JSON.parse(labels['devcontainer.metadata'] ?? 'null');
  } catch { /* unknown below */ }
  if (Array.isArray(meta) && meta.length) {
    const was = meta.at(-1)?.remoteEnv ?? null;
    if (canon(was) !== canon(remoteEnv)) reasons.push('remoteEnv in devcontainer.json changed since the container was created (secrets)');
  } else unknown.push('the container has no devcontainer metadata to compare remoteEnv with');

  // Compose environment: a hash of the `${NAME:-}` expressions on the dev container's own label. Never Config.Env, which holds values.
  const exprWas = labels[ENV_EXPRESSIONS_LABEL];
  const exprNow = composeEnvExpressionsHash(project);
  if (!exprWas || !exprNow) unknown.push('the container has no record of its compose environment expressions to compare (created before they were recorded); recreate to compare');
  else if (exprWas !== exprNow) reasons.push('the compose environment of dev or egress-proxy (git identity, the PAT) changed since the container was created');

  // Running: read as node. Stopped: copy the file out (a start would re-apply the manifest).
  const appliedHash = state === 'running' ? execRead(id) : copyFileFromContainer(id, APPLIED_HASH_PATH);
  if (appliedHash === null) unknown.push(`${APPLIED_HASH_PATH} cannot be read from the ${state} container (an image from before the applied hash existed, or a container that never finished starting); recreate to compare`);
  else if (appliedHash !== manifestHash) reasons.push('.devcontainer/addons.json changed after the container started');
  const pendingRecreate = reasons.length ? true : unknown.length ? null : false;
  return { ...doc, manifestHash, appliedHash, pendingRecreate, reasons, unknown };
}

