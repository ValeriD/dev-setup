// `migrate`: gives a project assembled before the lockfile existed (up to 257bdf6) its
// `addons.json` choices and its lockfile. It reads them back from the generated files, keeps the
// image digests (but the MCP Gateway's: an older gateway refuses the dependency locks), and lists by name and place whatever those files hold that the choices do not
// explain. It never prints a value, never runs `git`, and writes only with `--apply`.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import { DEFAULT_MCP_GATEWAY_URL, describeEntry, ManifestError, renderMcpGatewayConfig, schema } from './addons/index.mjs';
import { draftLock, detectInputs, isOlderProject, lockfileHint, MANIFEST_FILE, prepareAssembly, readManifest } from './assembler.mjs';
import { compareDockerfile, compareNodes, itemName, jsonNodes, withoutHashLabels } from './compare-files.mjs';
import { renderComposeYaml } from './compose-render.mjs';
import { renderDevDockerfile } from './dockerfile-render.mjs';
import { detectGithubRepo } from './git-origin.mjs';
import { DEFAULT_AGENT_KITS, detectParamFromProject, listKits, loadKit } from './kit-loader.mjs';
import { isPinned, readLock } from './lockfile.mjs';
import {
  ADDONS_PAT_ENV, canon, COMPOSE_ENV_REF, composeBuildPatEnv, extensionIdentity, LOCAL_ENV_REF, PAT_ENV,
  readDockerfileFinalFrom, readJson, readJsonc,
} from './manifests.mjs';
import { neededLocks } from './npm-lock.mjs';
import { listPresets } from './presets.mjs';
import { kitItem, planProject, renderProject } from './project-render.mjs';
import { toolchainOfImage } from './project.mjs';
import { repositoryOf, verifySignedImage } from './registry.mjs';
import { assemblyChanges, lockedImages, orProblems, previewOrApply, tagOf } from './update.mjs';
import { yamlMap, yamlNodes, yamlValue } from './yaml-lines.mjs';

const HOST_VAR = new RegExp(schema.definitions.hostVarName.pattern);
/** What the old assembler wrote as the repository when it was not given one. */
const PLACEHOLDER_REPO = 'owner/repo';

/** The `playwright` Kit as it was at 257bdf6: an official image with its own MCP server. */
const OLD_PLAYWRIGHT = {
  name: 'playwright',
  type: 'service',
  version: '1.0.0',
  params: { version: { type: 'string', detectFrom: 'package.json:@playwright/test' } },
  sidecar: {
    service: 'playwright',
    image: 'mcr.microsoft.com/playwright:v${param:version}-noble',
    command: ['npx', '-y', 'playwright@${param:version}', 'run-server', '--port', '3000', '--host', '0.0.0.0'],
    networks: ['internal-net'],
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    init: true,
    shm_size: '1gb',
  },
  devEnv: { PW_TEST_CONNECT_WS_ENDPOINT: 'ws://playwright:3000/' },
  egress: [],
  addons: [{ kind: 'mcp', name: 'playwright', agents: ['claude', 'codex'], source: { npm: '@playwright/mcp', version: '0.0.28' }, env: ['PW_TEST_CONNECT_WS_ENDPOINT'] }],
};

const OLD_CLOUDFLARE_MCP = {
  kind: 'mcp', name: 'cloudflare', agents: ['claude', 'codex'],
  source: { npm: '@cloudflare/mcp-server-cloudflare', version: '0.2.0' }, env: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_BASE_URL'],
};

/**
 * Kits whose definition changed since 257bdf6 in what was generated from it: the definition the
 * old files were written from, or null when this project's files were not written from it.
 */
const OLD_KITS = {
  playwright: (_today, old) => (old.serviceImage(OLD_PLAYWRIGHT.sidecar.service) !== undefined ? OLD_PLAYWRIGHT : null),
  cloudflare: (today, old) => (/\/kits\/cloudflare[:@]/.test(old.dockerfile) && old.resolved.addons.some((e) => e.source?.npm === OLD_CLOUDFLARE_MCP.source.npm)
    ? { ...today, addons: [OLD_CLOUDFLARE_MCP] }
    : null),
};

// ---------- Reading the old choices back ----------

const inFile = (name) => `.devcontainer/${name}`;

/** The old generated files, parsed. Throws when one the migration depends on is missing or broken. */
function readOldFiles(project) {
  const problems = [];
  const path = (name) => join(project, inFile(name));
  const parsed = (name, read) => {
    if (!existsSync(path(name))) return problems.push(`${inFile(name)} is missing`) && null;
    const { value, error, errors } = read(path(name));
    if (error || errors?.length) return problems.push(`${inFile(name)}: ${error ? 'not valid JSON' : errors.join('; ')}`) && null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return problems.push(`${inFile(name)} must be a JSON object`) && null;
    return value;
  };
  const text = (name) => (existsSync(path(name)) ? readFileSync(path(name), 'utf8') : problems.push(`${inFile(name)} is missing`) && '');
  const old = {
    dockerfile: text('Dockerfile'),
    compose: yamlNodes(text('docker-compose.yml')),
    devcontainer: parsed('devcontainer.json', readJsonc),
    devcontainerText: text('devcontainer.json'),
    egressProxy: parsed('egress-proxy.json', readJson),
    resolved: parsed('addons.resolved.json', readJson),
    gateway: existsSync(path('mcp-gateway.json')) ? parsed('mcp-gateway.json', readJson) : null,
  };
  if (old.resolved && !Array.isArray(old.resolved.addons)) problems.push(`${inFile('addons.resolved.json')}: "addons" must be an array`);
  if (!existsSync(path('addons.json'))) problems.push(`${MANIFEST_FILE} is missing`);
  if (problems.length) throw new ManifestError([...new Set(problems)]);
  old.manifest = readManifest(project);
  const at = (...keys) => yamlValue(old.compose, ...keys);
  old.serviceImage = (service) => at('services', service, 'image');
  old.hasService = (service) => at('services', service) !== undefined;
  /** The `NAME: value` pairs of a service's `environment`. */
  old.env = (service) => yamlMap(old.compose, 'services', service, 'environment');
  const remoteEnv = old.devcontainer.remoteEnv ?? {};
  if (typeof remoteEnv !== 'object' || Array.isArray(remoteEnv)) throw new ManifestError([`${inFile('devcontainer.json')}: "remoteEnv" must be an object`]);
  old.remoteEnv = remoteEnv;
  return old;
}

/** The digest-pinned `ref` when it is an image of `catalogRef`'s repository, else null: only those were verified. */
const ownImage = (ref, catalogRef) => (isPinned(ref) && catalogRef && repositoryOf(ref) === repositoryOf(catalogRef) ? ref : null);

/** The Kits the old files were assembled from, with the image digest of each and the params that show in its sidecar. */
function recoverKits(old, { repo, kitsDir }) {
  const finalStage = old.dockerfile.split(/^(?=FROM )/m).at(-1);
  const images = new Map([...finalStage.matchAll(/^COPY --from=(\S+\/kits\/([a-z0-9-]+)[:@]\S+) \/ \/\s*$/gm)].map(([, ref, name]) => [name, ref]));
  const known = listKits(repo, { kitsDir });
  const kits = [];
  const unknown = [...images.keys()].filter((name) => !known.includes(name));
  for (const name of [...images.keys(), ...known.filter((n) => !images.has(n))]) {
    if (unknown.includes(name)) continue;
    const definition = loadKit(repo, name, { kitsDir });
    const older = OLD_KITS[name]?.(definition, old);
    if (!images.has(name) && !older && !(definition.sidecar && old.hasService(definition.sidecar.service))) continue;
    const then = older ?? definition;
    kits.push({ name, definition, then, image: tagOf(images.get(name)) && ownImage(images.get(name), definition.image), params: sidecarParams(then, old) });
  }
  return { kits, unknown };
}

/** The params a Kit's sidecar image tag was made from, read back out of it. */
function sidecarParams({ sidecar }, old) {
  const names = [];
  if (!sidecar?.image) return {};
  const pattern = sidecar.image.split(/(\$\{param:[^}]+\})/).map((part) => {
    const param = part.match(/^\$\{param:([^}]+)\}$/)?.[1];
    if (!param) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    names.push(param);
    return '([A-Za-z0-9.+-]+?)';
  }).join('');
  const found = old.serviceImage(sidecar.service)?.match(new RegExp(`^${pattern}(?:@sha256:[0-9a-f]{64})?$`));
  return found ? Object.fromEntries(names.map((name, i) => [name, found[i + 1]])) : {};
}

/** The params to record: those the project would not give by itself. */
function chosenParams({ definition, params }, project) {
  return Object.fromEntries(Object.entries(params).filter(([key, value]) => {
    const spec = definition.params?.[key];
    if (!spec) return false;
    try {
      return value !== ((spec.detectFrom ? detectParamFromProject(spec.detectFrom, project) : null) ?? spec.default);
    } catch (err) {
      if (err instanceof ManifestError) return true; // the project disagrees with itself: keep what ran
      throw err;
    }
  }));
}

function manifestKits(manifest, kits, project) {
  const listed = (manifest.kits ?? []).map(kitItem).filter((k) => kits.some(({ name }) => name === k.name));
  const bothDefaults = DEFAULT_AGENT_KITS.every((name) => kits.some((k) => k.name === name)) && !listed.some((k) => DEFAULT_AGENT_KITS.includes(k.name));
  const added = kits.filter(({ name }) => !listed.some((k) => k.name === name) && !(bothDefaults && DEFAULT_AGENT_KITS.includes(name))).map(({ name }) => ({ name }));
  return [...listed, ...added].map((item) => {
    const params = { ...item.params, ...chosenParams(kits.find((k) => k.name === item.name), project) };
    return { ...item, ...(Object.keys(params).length ? { params } : {}) };
  });
}

/** `owner/repo` of the old GitHub route, or null when there is none it can be read from. */
function routedRepo({ injectRoutes }) {
  const route = (Array.isArray(injectRoutes) ? injectRoutes : []).find((r) => r?.id === 'github');
  const slug = String(route?.allowedPathRegex ?? '').match(/^\^\/((?:[A-Za-z0-9_-]|\\\.)+\/(?:[A-Za-z0-9_-]|\\\.)+)\(\\\.git\)\?\//)?.[1];
  return slug?.replace(/\\\./g, '.') ?? null;
}

/**
 * Sorts the old `remoteEnv` lines and the Egress Proxy's variables into `hostEnv` and `secrets`.
 * A line for a name nothing declares is kept as a Secret of the whole container, so that the container
 * goes on receiving it; the ones that cannot be kept are returned in `lost`.
 */
function recoverSecrets(old, manifest, plan) {
  const hostEnv = { ...manifest.hostEnv };
  const offered = [];
  const lost = [];
  const lose = (name, why) => lost.push({ file: inFile('devcontainer.json'), at: `remoteEnv.${name}`, was: 'added', why });

  const proxyVars = new Set([manifest.patEnvVar ?? PAT_ENV]);
  for (const name of Object.keys(plan.egressProxyEnv)) {
    if (name === PAT_ENV) continue;
    const host = old.env('egress-proxy')[name]?.match(COMPOSE_ENV_REF)?.[1];
    if (host && host !== name && HOST_VAR.test(host)) hostEnv[name] = host;
    proxyVars.add(hostEnv[name] ?? name);
  }
  for (const [name, value] of Object.entries(old.remoteEnv)) {
    const host = typeof value === 'string' ? value.match(LOCAL_ENV_REF)?.[1] : undefined;
    const declared = plan.secrets.includes(name);
    if (host && plan.devEnv[name] === `\${${host}:-}`) continue; // the dev service passes it itself
    if (name in plan.egressProxyEnv) lose(name, 'the Egress Proxy holds this Secret; the container gets a placeholder');
    else if (name in plan.devEnv) lose(name, 'dev-setups sets this variable itself');
    else if (!host) lose(name, declared ? `a value in the file; the Secret is now read from the host variable ${name}` : 'a value in the file, not a reference to a host variable');
    else if (!HOST_VAR.test(name) || !HOST_VAR.test(host)) lose(name, 'only upper-case variable names can be declared');
    else if (proxyVars.has(host) || host === (manifest.addonsPatEnvVar ?? ADDONS_PAT_ENV)) lose(name, `the host variable ${host} holds a token the container must not receive`);
    else {
      if (host !== name) hostEnv[name] = host;
      if (!declared) offered.push({ name, hostEnv: host });
    }
  }
  return { hostEnv, offered, lost };
}

/** The proposed manifest: the project's own, plus the choices read back from the generated files. */
function recoverChoices(project, old, ctx) {
  const lost = [];
  const { kits, unknown } = recoverKits(old, ctx);
  for (const name of unknown) lost.push({ file: inFile('Dockerfile'), at: `Kit ${name}`, was: 'added', why: 'this Kit is no longer in the catalog' });
  const image = readDockerfileFinalFrom(join(project, inFile('Dockerfile')));
  const toolchain = toolchainOfImage(ctx.repo, image);
  if (!toolchain) throw new ManifestError([`${inFile('Dockerfile')}: its last FROM is not the image of a Toolchain in this checkout, so the project cannot be migrated`]);
  for (const { name } of (old.manifest.kits ?? []).map(kitItem)) {
    if (!kits.some((k) => k.name === name)) lost.push({ file: MANIFEST_FILE, at: `kits: ${name}`, was: 'added', why: 'listed, but the old container was not assembled with it' });
  }
  if (old.manifest.toolchain && old.manifest.toolchain !== toolchain) lost.push({ file: MANIFEST_FILE, at: 'toolchain', was: 'changed', why: `the old container runs ${toolchain}` });

  const { $schema, description, notes, toolchain: _toolchain, kits: _kits, addons, ...rest } = structuredClone(old.manifest);
  const kitList = manifestKits(old.manifest, kits, project);
  const manifest = {
    $schema: $schema ?? schema.$id, ...(description ? { description } : {}), ...(notes ? { notes } : {}),
    toolchain, ...(kitList.length ? { kits: kitList } : {}), addons, ...rest,
  };

  const repo = routedRepo(old.egressProxy);
  if (repo && repo !== PLACEHOLDER_REPO) {
    if (repo === detectGithubRepo(project).repo) delete manifest.githubRepo;
    else manifest.githubRepo = repo;
  }
  const patVar = old.env('egress-proxy')[PAT_ENV]?.match(COMPOSE_ENV_REF)?.[1] ?? (typeof old.remoteEnv[PAT_ENV] === 'string' ? old.remoteEnv[PAT_ENV].match(LOCAL_ENV_REF)?.[1] : undefined);
  if (patVar && patVar !== PAT_ENV && HOST_VAR.test(patVar)) manifest.patEnvVar = patVar;
  const buildVar = composeBuildPatEnv(project);
  const ownBuildVar = buildVar && buildVar !== patVar && HOST_VAR.test(buildVar) ? buildVar : null;
  if (ownBuildVar && ownBuildVar !== ADDONS_PAT_ENV) manifest.addonsPatEnvVar = ownBuildVar;

  // The Secrets the new assembly declares decide what each remoteEnv line was for.
  const draft = { ...draftLock({ repo: ctx.repo, kitsDir: ctx.kitsDir, manifest, previous: null }), images: {} };
  const { plan, secrets } = planProject({ manifest: { ...manifest, hostEnv: {} }, lock: draft, detected: detectInputs({ projectDir: project, manifest, lock: draft }) });
  const found = recoverSecrets(old, manifest, { ...plan, secrets });
  if (Object.keys(found.hostEnv).length) manifest.hostEnv = found.hostEnv;
  if (found.offered.length) manifest.secrets = [...(manifest.secrets ?? []), ...found.offered.map((s) => s.name)];
  return { manifest, kits, image, repo, patVar, ownBuildVar, offered: found.offered, lost: [...lost, ...found.lost] };
}

/** The part of a lockfile the old files pin. An image from elsewhere, or by tag only, is left to be resolved. */
function recoverPins(old, { kits, image }, ctx) {
  const core = JSON.parse(readFileSync(join(ctx.repo, 'core/images.json'), 'utf8'));
  const images = {
    toolchain: isPinned(image) ? image : null,
    egressProxy: ownImage(old.serviceImage('egress-proxy'), core.egressProxy),
    addonBuilder: ownImage(old.dockerfile.match(/^FROM (\S+) AS addon-builder\s*$/m)?.[1], core.addonBuilder),
    mcpGateway: ownImage(old.serviceImage('mcp-gateway'), core.mcpGateway),
  };
  const { gatewayUrl } = old.resolved;
  return {
    images: Object.fromEntries(Object.entries(images).filter(([, ref]) => ref)),
    ...(typeof gatewayUrl === 'string' && gatewayUrl !== DEFAULT_MCP_GATEWAY_URL ? { gatewayUrl } : {}),
    // Today's definition around the image that runs, so its version is that image's.
    kits: Object.fromEntries(kits.filter((k) => k.image).map(({ name, definition, image: ref }) => [name, { ...definition, version: tagOf(ref), image: ref }])),
  };
}

// ---------- What the old choices explain ----------

/**
 * The old assembly, rebuilt from the recovered choices: what `assemble` at 257bdf6 would have
 * written with them, given today's definitions of the Kits that kept their shape.
 */
function rebuildOld(old, { manifest, kits, repo, patVar, ownBuildVar }, pins, lock) {
  const then = {
    ...lock,
    images: { ...lock.images, ...pins.images, mcpGateway: pins.images.mcpGateway ?? lock.images.mcpGateway ?? 'unknown' },
    // Applied to the locked definition, which has the image the old files name.
    kits: Object.fromEntries(Object.entries(lock.kits).map(([name, kit]) => [name, OLD_KITS[name]?.(kit, old) ?? kit])),
  };
  const { githubRepo: _repo, secrets: _secrets, ...choices } = manifest;
  const manifestThen = {
    ...choices,
    ...(repo ? { githubRepo: repo } : {}),
    ...(old.manifest.secrets ? { secrets: old.manifest.secrets } : {}),
    hostEnv: Object.fromEntries(Object.entries(manifest.hostEnv ?? {}).filter(([name]) => name !== PAT_ENV)),
  };
  const params = Object.fromEntries(kits.map((k) => [k.name, { ...Object.fromEntries(Object.keys(k.then.params ?? {}).map((key) => [key, '0.0.0'])), ...k.params }]));
  // The old containers had no dependency locks, so empty ones stand in: rendering needs them.
  const detected = { githubRepo: null, params };
  then.packages = Object.fromEntries(Object.keys(neededLocks(planProject({ manifest: manifestThen, lock: then, detected }).plan)).map((key) => [key, '']));
  const rendered = renderProject({ manifest: manifestThen, lock: then, detected });
  // One variable held both tokens, unless the user had already split them.
  const plan = { ...rendered.plan, addonsPatEnvVar: ownBuildVar ?? patVar ?? PAT_ENV };
  return { lock: then, rendered, plan, compose: renderComposeYaml(plan), dockerfile: renderDevDockerfile(plan) };
}

const OLD_FILES = ['Dockerfile', 'docker-compose.yml', 'devcontainer.json', 'addons.json', 'addons.resolved.json', 'egress-proxy.json', 'mcp-gateway.json'];

/** Everything in the old `.devcontainer/` that the rebuilt old assembly does not explain. */
function handEdits(project, old, rebuilt, { written }) {
  const { files } = rebuilt.rendered;
  const without = ({ remoteEnv: _remoteEnv, ...rest }) => rest;
  const comments = [];
  visit(old.devcontainerText, { onComment: (_offset, _length, line) => comments.push({ file: inFile('devcontainer.json'), at: 'comment', line: line + 1, was: 'added' }) });
  const { addons, ...resolved } = old.resolved;
  const { addons: _addons, ...resolvedThen } = JSON.parse(files[inFile('addons.resolved.json')]);
  // A dependency lock is derived, not chosen: a project that lost its lockfile has one per server.
  const unlocked = (gateway) => (Array.isArray(gateway.servers)
    ? { ...gateway, servers: gateway.servers.map(({ lockfile: _lockfile, ...server }) => server) }
    : gateway);
  const gatewayThen = renderMcpGatewayConfig(addons ?? []);
  return [
    ...compareNodes(inFile('docker-compose.yml'), withoutHashLabels(yamlNodes(rebuilt.compose)), withoutHashLabels(old.compose), { whole: true }),
    ...compareDockerfile(inFile('Dockerfile'), rebuilt.dockerfile, old.dockerfile),
    ...compareNodes(inFile('devcontainer.json'), jsonNodes(without(JSON.parse(files[inFile('devcontainer.json')]))), jsonNodes(without(old.devcontainer))),
    ...comments,
    ...compareNodes(inFile('egress-proxy.json'), jsonNodes(JSON.parse(files[inFile('egress-proxy.json')])), jsonNodes(old.egressProxy)),
    ...compareNodes(inFile('addons.resolved.json'), jsonNodes(resolvedThen), jsonNodes(resolved)),
    ...(old.gateway ? compareNodes(inFile('mcp-gateway.json'), jsonNodes(gatewayThen), jsonNodes(unlocked(old.gateway))) : []),
    ...readdirSync(join(project, '.devcontainer')).filter((name) => !OLD_FILES.includes(name) && !(typeof written[inFile(name)] === 'string' && readFileSync(join(project, inFile(name)), 'utf8') === written[inFile(name)])).map((name) => ({
      file: inFile(name),
      at: 'the whole file',
      was: 'added',
      why: written[inFile(name)] === null ? 'deleted' : inFile(name) in written ? 'overwritten' : 'left where it is, but no generated file uses it',
    })),
  ];
}

// ---------- Presets ----------

/** The Presets the project's add-ons come from: by their tag, or untagged copies by what they are. */
function presetsUsed({ repo, kitsDir }, { addons }) {
  return listPresets(repo, { kitsDir }).filter((p) => !p.problems.length).flatMap((p) => {
    const tagged = addons.some((e) => e.preset === p.name);
    const ids = p.addons.map(extensionIdentity);
    const untagged = addons.flatMap((e, index) => (!e.preset && ids.includes(extensionIdentity(e)) ? [{ index, entry: describeEntry(e, index) }] : []));
    return tagged || untagged.length ? [{ name: p.name, description: p.description, kits: p.kits.map((k) => kitItem(k).name), adopted: tagged, untagged }] : [];
  });
}

// ---------- migrate ----------

/** The `migrate` subcommand: a read-only preview, or with `--apply <id>` that preview written. */
export function migrate([dir], { apply }, ctx) {
  return orProblems(dir, (project) => {
    if (readLock(project)) throw new ManifestError([`${project} already has a lockfile; "update ${project}" moves it to newer versions`]);
    if (!isOlderProject(project)) throw new ManifestError([`${project} has no .devcontainer/ generated by an earlier dev-setups; ${lockfileHint(project)}`]);

    const old = readOldFiles(project);
    const choices = recoverChoices(project, old, ctx);
    const pins = recoverPins(old, choices, ctx);
    const { mcpGateway: _oldGateway, ...keptImages } = pins.images;
    const prepared = prepareAssembly({
      repo: ctx.repo, kitsDir: ctx.kitsDir, projectDir: project, manifest: choices.manifest, pins: { ...pins, images: keptImages },
      image: pins.images.toolchain, resolveImage: ctx.resolveImage ?? verifySignedImage,
    });
    const { manifest, lock, rendered } = prepared;
    const rebuilt = rebuildOld(old, choices, pins, lock);

    // The differences are taken from what the old files say, not from what they should say.
    const oldDomains = Array.isArray(old.egressProxy.allowDomains) ? old.egressProxy.allowDomains.filter((d) => itemName('allowDomains', String(d))) : [];
    const from = {
      ...rebuilt.rendered,
      lock: rebuilt.lock,
      plan: { ...rebuilt.plan, allowDomains: oldDomains, mergedAddons: { addons: old.resolved.addons ?? [] } },
    };
    if (!pins.images.mcpGateway) delete from.lock.images.mcpGateway;
    from.lock.packages = lock.packages; // what the old containers installed is not known, so no package is shown
    const kept = [...Object.values(keptImages), ...Object.values(pins.kits).map((k) => k.image)];
    const images = lockedImages(lock);
    const tokenVar = rendered.plan.hasPrivateAddons ? rendered.plan.addonsPatEnvVar : null;
    const warnings = [
      ...(tokenVar && tokenVar !== choices.ownBuildVar
        ? [`private add-ons: one variable, ${choices.patVar ?? PAT_ENV}, held both GitHub tokens; the add-ons PAT now has its own, ${tokenVar}, which must be set before the next "up"`]
        : []),
      ...(choices.repo === PLACEHOLDER_REPO
        ? [`the old GitHub route was for the placeholder ${PLACEHOLDER_REPO} and never worked; ${rendered.githubRepo ? `the new one is for ${rendered.githubRepo}, from the origin remote` : 'the project has no GitHub origin, so there is none now'}`]
        : []),
    ];
    return previewOrApply('migrate', prepared, apply, {
      addonsJson: manifest,
      images: Object.entries(images).map(([name, ref]) => ({ name, image: ref, kept: kept.includes(ref) })),
      githubRepo: rendered.githubRepo,
      addonsPatEnvVar: tokenVar,
      undeclaredSecrets: choices.offered,
      changes: assemblyChanges(from, { lock, ...rendered }),
      notCarriedOver: [...choices.lost, ...handEdits(project, old, rebuilt, prepared)],
      presets: presetsUsed(ctx, manifest),
      ...(warnings.length ? { warnings } : {}),
    });
  });
}
