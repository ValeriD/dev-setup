// Host-side Compose Dev Container assembly orchestrator (ADR-0006, ADR-0007, ADR-0008, ADR-0009).
// Records the project's choices in `addons.json`, pins what they resolve to in
// `addons.lock.json`, and writes the files project-render.mjs renders from the two.
// All writes happen here, after everything has been validated and resolved.
// Performs zero host `git` execution: all git-backed Agent Add-ons are fetched and
// rendered at `docker build` time by the `addon-builder` stage.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DEFAULT_MCP_GATEWAY_URL,
  ManifestError,
  schema as addonsSchema,
  skillName,
  validateManifest,
  writeAtomic,
} from './addons/index.mjs';
import { renderComposeYaml, renderDevcontainerJson } from './compose-render.mjs';
import { renderDevDockerfile, renderSidecarFiles, SIDECAR_FILE_RE } from './dockerfile-render.mjs';
import { detectGithubRepo } from './git-origin.mjs';
import {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  detectParamFromProject,
  expandKitSecrets,
  getKitSchema,
  listKits,
  loadKit,
  mergeAssembly,
  resolveKitParams,
  validateKit,
} from './kit-loader.mjs';
import { checkLock, inputHash, isPinned, LOCK_FILE, LOCK_VERSION, readLock, serializeLock } from './lockfile.mjs';
import { ADDONS_PAT_ENV, PAT_ENV, readJson } from './manifests.mjs';
import { lockPackages } from './npm-lock.mjs';
import { kitItem, kitNames, planProject, renderProject, selectKits } from './project-render.mjs';
import { DIGEST_REF } from './registry.mjs';

export {
  DEFAULT_AGENT_KITS,
  DEFAULT_MCP_GATEWAY_IMAGE,
  expandKitSecrets,
  getKitSchema,
  listKits,
  loadKit,
  mergeAssembly,
  renderComposeYaml,
  renderDevDockerfile,
  renderDevcontainerJson,
  renderSidecarFiles,
  renderProject,
  resolveKitParams,
  validateKit,
};

export const MANIFEST_FILE = '.devcontainer/addons.json';

function requireDigestRef(value, flagName, suffix = '') {
  if (!isPinned(value)) {
    throw new ManifestError([`${flagName} must be digest-pinned (…@sha256:<64 hex>, non-zero)${suffix}, got ${JSON.stringify(value)}`]);
  }
  return value;
}

/** A digest ref as it is; a tag resolved and verified through `resolveImage`. */
function pinImage(ref, flagName, resolveImage, suffix = '') {
  if (typeof ref === 'string' && !DIGEST_REF.test(ref) && typeof resolveImage === 'function') {
    const r = resolveImage(ref);
    if (!r || (typeof r === 'object' && !r.ok)) {
      throw new ManifestError([`${flagName}: failed to resolve/verify ${JSON.stringify(ref)}: ${r?.error ?? 'unknown error'}`]);
    }
    return requireDigestRef(typeof r === 'string' ? r : r.image, flagName, suffix);
  }
  return requireDigestRef(ref, flagName, suffix);
}

/** The project's `addons.json`, checked, or null when it has none. */
export function readManifest(project) {
  const file = join(project, MANIFEST_FILE);
  if (!existsSync(file)) return null;
  const { value, error } = readJson(file);
  if (error) throw new ManifestError([`${file}: ${error}`]);
  checkManifest(value, file);
  return value;
}

function checkManifest(manifest, file) {
  const problems = validateManifest(manifest);
  if (problems.length) throw new ManifestError(problems.map((p) => `${file}: ${p}`));
}

/** The Toolchain definition copied into the lockfile, and the image ref it names. */
function toolchainDefinition(repo, name) {
  if (!name) throw new ManifestError([`${MANIFEST_FILE}: "toolchain" is missing`]);
  const dir = join(repo, 'catalog/toolchains', name);
  if (!existsSync(join(dir, 'toolchain.json'))) throw new ManifestError([`unknown Toolchain "${name}"`]);
  const dcFile = join(dir, 'devcontainer.json');
  const user = existsSync(dcFile) ? readFileSync(dcFile, 'utf8').match(/"remoteUser"\s*:\s*"([^"]+)"/) : null;
  return {
    definition: {
      name,
      remoteUser: user?.[1] ?? 'node',
      manifest: JSON.parse(readFileSync(join(dir, 'addons.json'), 'utf8')),
    },
    image: JSON.parse(readFileSync(join(dir, 'toolchain.json'), 'utf8')).image,
  };
}

/**
 * The inputs read from the project itself: its GitHub repository, and the value of every
 * detectable Kit param the manifest does not set. Read-only; never runs `git`.
 * @returns {{githubRepo: string|null, params: Record<string, Record<string, string>>, problem?: string}}
 */
export function detectInputs({ projectDir, manifest, lock }) {
  const { repo: githubRepo, problem } = detectGithubRepo(projectDir);
  const params = {};
  for (const [name, chosen] of selectKits(manifest)) {
    for (const [key, spec] of Object.entries(lock.kits[name]?.params ?? {})) {
      if (!spec.detectFrom || Object.hasOwn(chosen, key)) continue;
      const value = detectParamFromProject(spec.detectFrom, projectDir);
      if (value !== null) (params[name] ??= {})[key] = value;
    }
  }
  return { githubRepo, params, ...(problem ? { problem } : {}) };
}

/** The rendered `files` whose text on disk is not what was rendered. `unexpected`: it must not exist. */
function differingFiles(project, files) {
  return Object.entries(files).flatMap(([file, text]) => {
    const path = join(project, file);
    const have = existsSync(path) ? readFileSync(path, 'utf8') : null;
    if (have === text) return [];
    return [{ file, state: have === null ? 'missing' : text === null ? 'unexpected' : 'different' }];
  });
}

/** Sidecar Dockerfiles and dependency locks on disk that no selected Kit generates any more, as `{ path: null }`. */
function staleSidecarFiles(project, files) {
  const dir = join(project, '.devcontainer');
  if (!existsSync(dir)) return {};
  return Object.fromEntries(readdirSync(dir)
    .filter((name) => SIDECAR_FILE_RE.test(name) && !(`.devcontainer/${name}` in files))
    .map((name) => [`.devcontainer/${name}`, null]));
}

/**
 * What the project's files on disk would be regenerated to, without writing anything or
 * resolving any image. Throws a ManifestError when the project has no lockfile or manifest,
 * or when the lockfile lacks something the manifest now needs. `differing` lists the files
 * on disk that are not what was rendered. `update` gives the lockfile it read itself.
 * @returns {ReturnType<typeof renderProject> & {lockedHash: string, differing: {file: string, state: 'missing'|'unexpected'|'different'}[]}}
 */
export function renderFromDisk(projectDir, given) {
  const project = resolve(projectDir);
  const lock = given ?? readLock(project);
  if (!lock) throw new ManifestError([`${join(project, LOCK_FILE)} is missing`]);
  const manifest = readManifest(project);
  if (!manifest) throw new ManifestError([`${join(project, MANIFEST_FILE)} is missing`]);
  const detected = detectInputs({ projectDir: project, manifest, lock });
  const rendered = renderProject({ manifest, lock, detected });
  const files = { ...rendered.files, ...staleSidecarFiles(project, rendered.files) };
  return { ...rendered, files, lockedHash: lock.inputHash, differing: differingFiles(project, files) };
}

/**
 * The definitions a manifest would be assembled from: the locked ones, and this checkout's for
 * what the lockfile lacks. No image is resolved, so it serves to check a manifest, never to write.
 */
export function draftLock({ repo, kitsDir, manifest, previous }) {
  return {
    base: previous?.base ?? JSON.parse(readFileSync(join(repo, 'core/base/addons.json'), 'utf8')),
    toolchain: manifest.toolchain === previous?.toolchain.name ? previous.toolchain : toolchainDefinition(repo, manifest.toolchain).definition,
    kits: Object.fromEntries(kitNames(manifest).map((name) => [name, previous?.kits[name] ?? loadKit(repo, name, { kitsDir })])),
  };
}

/**
 * The host variable `up` needs a token in before it may build, for a project with a lockfile: the
 * add-ons PAT's when an entry of the Base, Toolchain, Kit or project layer is private. It reads
 * the manifest as it is now, so an edit not yet assembled counts; a Kit or Toolchain the lockfile
 * lacks is read from this checkout. Writes and resolves nothing.
 * @returns {string|null} null also when the project cannot be read or gives both PATs one
 *   variable, which assembling reports
 */
export function addonsPatVarNeeded({ repo, kitsDir, projectDir }) {
  const project = resolve(projectDir);
  try {
    const lock = readLock(project);
    const manifest = lock && readManifest(project);
    if (!manifest) return null;
    const { base, toolchain, kits } = draftLock({ repo, kitsDir, manifest, previous: lock });
    const layers = [base, toolchain.manifest, ...Object.values(kits), manifest];
    if (!layers.some((layer) => layer.addons?.some((e) => e.private === true))) return null;
    const name = manifest.addonsPatEnvVar ?? ADDONS_PAT_ENV;
    return name === (manifest.patEnvVar ?? PAT_ENV) ? null : name;
  } catch (err) {
    if (err instanceof ManifestError) return null;
    throw err;
  }
}

/** `--kits`: exactly these Kits, keeping the existing entries (tags, params) of those that stay. */
function chooseKits(manifest, names) {
  const wanted = [...new Set(names)];
  const items = manifest.kits ?? [];
  const listed = new Set(items.map((i) => kitItem(i).name));
  if (wanted.length === listed.size && wanted.every((n) => listed.has(n))) return;
  const next = [
    ...items.filter((i) => wanted.includes(kitItem(i).name)),
    ...wanted.filter((n) => !listed.has(n)).map((name) => ({ name })),
  ];
  if (next.length) manifest.kits = next;
  else delete manifest.kits;
}

/** Record `--param` values on the `kits[]` entries of the selected Kits that declare them. */
function chooseParams(manifest, params, definitions) {
  for (const name of kitNames(manifest)) {
    for (const key of Object.keys(definitions[name].params ?? {})) {
      const value = params[`${name}.${key}`] ?? params[key];
      if (value === undefined) continue;
      manifest.kits ??= [];
      let own = manifest.kits.filter((i) => kitItem(i).name === name);
      if (!own.length) {
        // A default Agent Kit: list every default, since listing one Agent Kit drops the others.
        const listed = new Set(manifest.kits.map((i) => kitItem(i).name));
        manifest.kits.push(...DEFAULT_AGENT_KITS.filter((n) => !listed.has(n)).map((n) => ({ name: n })));
        own = manifest.kits.filter((i) => kitItem(i).name === name);
      }
      const having = own.filter((i) => Object.hasOwn(kitItem(i).params ?? {}, key));
      for (const item of having.length ? having : own.slice(0, 1)) {
        const at = manifest.kits.indexOf(item);
        const entry = kitItem(item);
        manifest.kits[at] = { ...entry, params: { ...entry.params, [key]: String(value) } };
      }
    }
  }
}

/** A new project's manifest, in a readable key order. */
export function newManifest({ toolchain, kits }) {
  return { $schema: addonsSchema.$id, ...(toolchain ? { toolchain } : {}), ...(kits?.length ? { kits: kits.map((name) => ({ name })) } : {}), addons: [] };
}

/** Kit definitions for the selection: the locked copy, else the catalogue's with its image pinned. */
function lockKits({ repo, kitsDir, manifest, previous, resolveImage }) {
  const kits = {};
  for (const name of kitNames(manifest)) {
    if (previous?.kits?.[name]) {
      kits[name] = previous.kits[name];
      continue;
    }
    const kit = loadKit(repo, name, { kitsDir });
    kits[name] = kit.image ? { ...kit, image: pinImage(kit.image, `kit "${name}" image`, resolveImage) } : kit;
  }
  return kits;
}

function filesUnder(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name), join(prefix, d.name)) : [join(prefix, d.name)]);
}

/** A project generated by `assemble` as it was before the lockfile existed: `migrate` can read it. */
export const isOlderProject = (project) => !existsSync(join(project, LOCK_FILE))
  && ['addons.resolved.json', 'docker-compose.yml'].every((f) => existsSync(join(project, '.devcontainer', f)));

/** The command that gives a project without a lockfile one. */
export function lockfileHint(project) {
  if (isOlderProject(project)) return `run "migrate ${project}", which shows what moves over and writes nothing`;
  const assemble = `run "assemble <toolchain> ${project} --image <ref>`;
  if (!existsSync(join(project, '.devcontainer/devcontainer.json'))) return `${assemble} [options]" once`;
  return `${assemble} --replace", which deletes its dev container and keeps only ${MANIFEST_FILE}`;
}

/**
 * Assemble a Consuming Project's `.devcontainer/`. With `toolchain` and `image` (the first
 * run), the given choices are recorded in `addons.json`; a choice not given keeps what the
 * manifest says. Without them the project is regenerated from its manifest and lockfile.
 * Locked pins and definitions are reused: only what the lockfile lacks is resolved.
 * Fails closed before mutating any file. Never invokes `git` on the host.
 */
export const assembleProject = (options) => writeAssembly(prepareAssembly(options));

/**
 * Everything `assembleProject` does before its first write. `update` and `migrate` give the
 * `manifest` to assemble instead of the one on disk, and in `pins` the part of a lockfile to
 * keep; whatever `pins` lacks is read from this checkout, resolved and verified.
 */
export function prepareAssembly({
  repo,
  kitsDir,
  toolchain,
  projectDir,
  image,
  egressProxyImage,
  mcpGatewayImage,
  addonBuilderImage,
  githubRepo,
  patEnvVar,
  addonsPatEnvVar,
  kits,
  params = {},
  gatewayUrl,
  resolveImage,
  replace = false,
  manifest: givenManifest,
  pins,
}) {
  const project = resolve(projectDir);
  if (!existsSync(project) || !statSync(project).isDirectory()) {
    throw new ManifestError([`${project} is not a directory`]);
  }
  const flagless = toolchain === undefined;
  if (!flagless) requireDigestRef(image, '--image');

  const dcDir = join(project, '.devcontainer');
  if (replace && existsSync(dcDir) && !lstatSync(dcDir).isDirectory()) {
    throw new Error(`${dcDir} is not a directory; nothing was written`);
  }
  const previous = pins ?? (replace ? null : readLock(project));
  if (flagless && !previous) {
    throw new ManifestError([`${join(project, LOCK_FILE)} is missing, so there is nothing to regenerate from; ${lockfileHint(project)}`]);
  }
  if (!previous && !replace && existsSync(join(dcDir, 'devcontainer.json'))) {
    throw new ManifestError([`${project} has a dev container without ${LOCK_FILE}, which this would overwrite; ${lockfileHint(project)}`]);
  }
  const manifestPath = join(project, MANIFEST_FILE);
  const existing = readManifest(project);
  if (flagless && !existing) throw new ManifestError([`${manifestPath} is missing`]);

  // 1. The choices: what the manifest says, changed by the options that were given.
  const manifest = givenManifest ?? existing ? structuredClone(givenManifest ?? existing) : newManifest({ toolchain, kits: kits && [...new Set(kits)] });
  if (toolchain !== undefined) manifest.toolchain = toolchain;
  if (!manifest.toolchain) throw new ManifestError([`${manifestPath}: "toolchain" is missing`]);
  if (kits !== undefined) chooseKits(manifest, kits);
  if (githubRepo !== undefined) {
    if (githubRepo === detectGithubRepo(project).repo) delete manifest.githubRepo;
    else manifest.githubRepo = githubRepo;
  }
  if (patEnvVar !== undefined) {
    if (patEnvVar === PAT_ENV) delete manifest.patEnvVar;
    else manifest.patEnvVar = patEnvVar;
  }
  if (addonsPatEnvVar !== undefined) {
    if (addonsPatEnvVar === ADDONS_PAT_ENV) delete manifest.addonsPatEnvVar;
    else manifest.addonsPatEnvVar = addonsPatEnvVar;
  }

  // 2. What they resolve to.
  const sameToolchain = previous?.toolchain?.name === manifest.toolchain;
  const fromCatalog = sameToolchain ? null : toolchainDefinition(repo, manifest.toolchain);
  const coreImages = () => {
    const file = join(repo, 'core/images.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  };
  const coreImage = (key, override, flagName) => {
    if (override !== undefined) return requireDigestRef(override, flagName);
    return previous?.images?.[key] ?? pinImage(coreImages()[key], flagName, resolveImage);
  };
  const toolchainImage = image !== undefined
    ? requireDigestRef(image, '--image')
    : sameToolchain ? previous.images.toolchain : pinImage(fromCatalog.image, `Toolchain "${manifest.toolchain}" image`, resolveImage);
  const egressProxy = coreImage('egressProxy', egressProxyImage, '--egress-proxy-image');
  const addonBuilder = coreImage('addonBuilder', addonBuilderImage, '--addon-builder-image');
  const gateway = gatewayUrl ?? previous?.gatewayUrl;
  const lock = {
    images: { toolchain: toolchainImage, egressProxy, addonBuilder },
    ...(gateway && gateway !== DEFAULT_MCP_GATEWAY_URL ? { gatewayUrl: gateway } : {}),
    base: previous?.base ?? JSON.parse(readFileSync(join(repo, 'core/base/addons.json'), 'utf8')),
    toolchain: sameToolchain ? previous.toolchain : fromCatalog.definition,
    kits: lockKits({ repo, kitsDir, manifest, previous, resolveImage }),
  };

  chooseParams(manifest, params, lock.kits);
  checkManifest(manifest, manifestPath);
  const detected = detectInputs({ projectDir: project, manifest, lock });

  // The MCP Gateway is pinned only when the merged add-ons need it.
  const { plan } = planProject({ manifest, lock, detected });
  if (plan.hasGateway) {
    const suffix = ' when stdio MCP servers are declared';
    lock.images.mcpGateway = mcpGatewayImage !== undefined
      ? requireDigestRef(mcpGatewayImage, '--mcp-gateway-image', suffix)
      : previous?.images?.mcpGateway ?? pinImage(coreImages().mcpGateway, '--mcp-gateway-image', resolveImage, suffix);
  }

  // The indirect dependencies of what the containers install: locked ones are kept, so that
  // regenerating stays offline; the others are resolved now.
  lock.packages = lockPackages(plan, previous?.packages);

  // 3. Render, then write.
  const rendered = renderProject({ manifest, lock, detected });
  lock.inputHash = inputHash(manifest, detected);
  // What is written must be readable again: nothing regenerates a project whose lockfile is refused.
  checkLock({ version: LOCK_VERSION, ...lock }, LOCK_FILE);

  const manifestText = existing && JSON.stringify(existing) === JSON.stringify(manifest)
    ? readFileSync(manifestPath, 'utf8')
    : `${JSON.stringify(manifest, null, 2)}\n`;
  // The lockfile last: an interrupted run leaves the old input hash, so the next `up` regenerates.
  const written = { [MANIFEST_FILE]: manifestText, ...rendered.files, ...staleSidecarFiles(project, rendered.files), [LOCK_FILE]: serializeLock(lock) };
  const changed = differingFiles(project, written).map((d) => d.file);

  return { project, manifest, lock, rendered, detected, written, changed, replace, firstRun: !flagless && !previous };
}

/** Writes a prepared assembly, the lockfile last, and returns what `assemble` reports. */
export function writeAssembly({ project, manifest, rendered, detected, written, changed, replace, firstRun }) {
  const { plan } = rendered;
  const dcDir = join(project, '.devcontainer');
  let replaced = [];
  if (replace && existsSync(dcDir)) {
    // addons.json stays: it holds the choices this assembly was made from.
    const old = readdirSync(dcDir).filter((name) => name !== 'addons.json');
    replaced = filesUnder(dcDir).filter((rel) => rel !== 'addons.json').map((rel) => join('.devcontainer', rel));
    for (const name of old) rmSync(join(dcDir, name), { recursive: true, force: true });
  }
  mkdirSync(dcDir, { recursive: true });
  for (const [file, text] of Object.entries(written)) {
    if (file === MANIFEST_FILE && !changed.includes(file)) continue;
    if (text === null) rmSync(join(project, file), { force: true });
    else writeAtomic(join(project, file), text);
  }
  // Remove any legacy `.devcontainer/generated/` or `.devcontainer/features/` directories. In a
  // project that has a lockfile, or gets one by migrating, they can only be the user's.
  for (const legacy of firstRun ? ['generated', 'features'] : []) {
    rmSync(join(dcDir, legacy), { recursive: true, force: true });
  }

  const warnings = [];
  if (!rendered.githubRepo) {
    warnings.push(`no GitHub route was written: ${detected.problem ?? 'the project has no GitHub "origin" remote'}. To scope one, add "githubRepo": "<owner>/<repo>" to ${MANIFEST_FILE} and run "assemble ${project}" again`);
  }
  for (const name of rendered.unusedHostEnv) warnings.push(`hostEnv "${name}" names no declared Secret`);

  const entries = plan.mergedAddons.addons;
  return {
    ok: true,
    dir: project,
    toolchain: manifest.toolchain,
    kits: kitNames(manifest),
    agents: plan.activeAgents,
    params: rendered.params,
    githubRepo: rendered.githubRepo,
    sidecars: plan.sidecars.map((s) => s.service),
    kitImages: plan.kitImages,
    injectRoutes: plan.injectRoutes.map((r) => r.id),
    hasGateway: plan.hasGateway,
    hasPrivateAddons: plan.hasPrivateAddons,
    gatewayServers: rendered.gatewayServers,
    mcp: entries.filter((e) => e.kind === 'mcp' || e.kind === 'mcp-remote').map((e) => e.name),
    skills: entries.filter((e) => e.kind === 'skill').map((e) => skillName(e)),
    egress: plan.allowDomains,
    secrets: rendered.secrets,
    files: Object.entries(written).filter(([, text]) => text !== null).map(([file]) => file),
    changed,
    ...(replace ? { replaced } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
