// Thin CLI router for the dev-container helper. Each subcommand returns { doc, code }
// for the entry point to print; domain logic lives in registry.mjs, project.mjs,
// plans.mjs, assembler.mjs, inspect.mjs, and status.mjs.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ManifestError, normalizeWorldReadable, renderHostExtensions, schema } from './extensions/index.mjs';
import { assembleProject, DEFAULT_AGENT_KITS, loadKit } from './assembler.mjs';
import { COSIGN_IMAGE, DEVCONTAINER_CLI } from './docker.mjs';
import { UsageError } from './errors.mjs';
import { pinnedImage } from './image-layers.mjs';
import { inspect } from './inspect.mjs';
import { readJson } from './manifests.mjs';
import { planDisallow, planRemove, planRemovePreset, planRemoveSecret, presets } from './plans.mjs';
import {
  defaultVscodeSettings, firstLockfile, frozenInstall, importLockfile, listVariants, LOCKFILES,
  PLACEHOLDER, projectFacts, requireVariant, resolveTarget, templateManifest, up, validate,
  variantOfImage, variants, VSCODE_SETTINGS, vscodeSettings,
} from './project.mjs';
import { DIGEST_REF, IMAGE_LABELS, imageChanges, imageDigest, imageLabels, SIGNER, verifyImage } from './registry.mjs';
import { status } from './status.mjs';

export {
  COSIGN_IMAGE,
  defaultVscodeSettings,
  DEVCONTAINER_CLI,
  IMAGE_LABELS,
  imageChanges,
  imageLabels,
  LOCKFILES,
  projectFacts,
  SIGNER,
  UsageError,
  VSCODE_SETTINGS,
};

const USAGE = `usage: dev-container.mjs <command> [args]
  check                                         verify the skill link and checkout
  variants [--dir DIR]                          list Variants; with --dir, propose one
  resolve-target TARGET [--projects-root DIR]   URL, local folder or new name -> project path and facts
  image-digest VARIANT [--ref IMAGE]            registry digest of the Variant image, UNVERIFIED: never write it to a project
  verify-image VARIANT [--ref IMAGE] [--current IMAGE]
                                                resolve, verify signature + provenance, read labels; with
                                                --current, the version and git-log changes since that image
  render-template VARIANT DIR --image REF@sha256:... [--option NAME=VALUE]... [--replace]
                                                --replace deletes an existing .devcontainer/ first (migrate)
  assemble VARIANT DIR --image REF@sha256:... [--kits LIST] [--agent-kits LIST] [--param KEY=VALUE]...
           [--egress-proxy-image REF] [--mcp-gateway-image REF] [--extension-builder-image REF]
           [--github-repo OWNER/REPO] [--pat-env-var NAME] [--gateway-url URL]
                                                compose Variant + Kits + project extensions.json into .devcontainer/
  render-extensions DIR [--variant NAME] [--agent-kits LIST] [--git-base URL] [--gateway-url URL]
                                                validate manifests, fetch pinned extensions on the host, and render
                                                .devcontainer/generated/ for read-only mounting into the sandbox
  validate DIR                                  check .devcontainer/devcontainer.json and extensions.json
                                                (incl. a remoteEnv \${localEnv:…} entry for every named secret)
  presets [--name NAME]                         list Presets (presets/*.json) with descriptions and problems
  plan-remove-preset DIR NAME                   which entries removing a Preset drops, and their egress (read-only)
  inspect SOURCE [--ref REF] [--path PATH] [--plugin NAME] [--kind KIND] [--agents claude,codex]
          [--name NAME] [--event EVENT] [--matcher M] [--env NAME]... [--bearer-token-env NAME] [--project DIR]
                                                resolve a Pinned Ref, fetch read-only, list what the extension
                                                contains and propose its entry; SOURCE is owner/repo,
                                                https://github.com/owner/repo, npm:PACKAGE[@RANGE] or an https MCP URL
  plan-remove DIR INDEX                         what removing extensions[INDEX] drops: the entry, its own egress, its
                                                secrets and whether each remoteEnv line goes (read-only)
  plan-disallow DIR DOMAIN                      remove DOMAIN from the top-level egress, or refuse naming what needs it
                                                (Base and Variant read from the pinned image) (read-only)
  plan-remove-secret DIR NAME                   remove a container-wide Named Secret and its remoteEnv line, or refuse
                                                naming the MCP entries that declare it (read-only, names only)
  status DIR [--skip-image-check] [--domain D]  Variant and image (newer verified image?), Preset drift and resync entries,
                                                Pinned Ref ages, egress and Named Secrets of all three layers (Base and
                                                Variant read from the pinned image, never run or pulled), unset host env
                                                names, pending recreate; --domain: whether D is already allowed (read-only)
  vscode-settings [--settings FILE]             check the host VS Code settings ADR 0003 relies on
  up DIR [--recreate]                           start (or recreate) the project's container
  first-lockfile DIR                            create the first pnpm lockfile inside the container
  import-lockfile DIR                           convert an npm/yarn lockfile with pnpm import inside the container
  frozen-install DIR                            pnpm install --frozen-lockfile inside the container; lists blocked builds`;

const COMMANDS = {
  check: { positionals: 0, options: {}, fn: (_, __, ctx) => ({ doc: { ok: true, repo: ctx.repo } }) },
  variants: { positionals: 0, options: { dir: { type: 'string' } }, fn: variants },
  'resolve-target': { positionals: 1, options: { 'projects-root': { type: 'string' } }, fn: resolveTarget },
  'image-digest': { positionals: 1, options: { ref: { type: 'string' } }, fn: imageDigest },
  'verify-image': { positionals: 1, options: { ref: { type: 'string' }, current: { type: 'string' } }, fn: verifyImage },
  'render-template': { positionals: 2, options: { image: { type: 'string' }, option: { type: 'string', multiple: true }, replace: { type: 'boolean' } }, fn: renderTemplate },
  assemble: {
    positionals: 2,
    options: {
      image: { type: 'string' },
      kits: { type: 'string' },
      'agent-kits': { type: 'string' },
      param: { type: 'string', multiple: true },
      'egress-proxy-image': { type: 'string' },
      'mcp-gateway-image': { type: 'string' },
      'extension-builder-image': { type: 'string' },
      'github-repo': { type: 'string' },
      'pat-env-var': { type: 'string' },
      'git-base': { type: 'string' },
      'gateway-url': { type: 'string' },
    },
    fn: assemble,
  },
  'render-extensions': { positionals: 1, options: { variant: { type: 'string' }, 'agent-kits': { type: 'string' }, 'git-base': { type: 'string' }, 'gateway-url': { type: 'string' } }, fn: renderExtensions },
  validate: { positionals: 1, options: {}, fn: validate },
  presets: { positionals: 0, options: { name: { type: 'string' } }, fn: presets },
  'plan-remove-preset': { positionals: 2, options: {}, fn: planRemovePreset },
  inspect: {
    positionals: 1,
    options: {
      ref: { type: 'string' }, path: { type: 'string' }, plugin: { type: 'string' }, kind: { type: 'string' }, agents: { type: 'string' },
      name: { type: 'string' }, event: { type: 'string' }, matcher: { type: 'string' }, env: { type: 'string', multiple: true },
      'bearer-token-env': { type: 'string' }, project: { type: 'string' },
    },
    fn: inspect,
  },
  'plan-remove': { positionals: 2, options: {}, fn: planRemove },
  'plan-disallow': { positionals: 2, options: {}, fn: planDisallow },
  'plan-remove-secret': { positionals: 2, options: {}, fn: planRemoveSecret },
  status: { positionals: 1, options: { 'skip-image-check': { type: 'boolean' }, domain: { type: 'string' } }, fn: status },
  'vscode-settings': { positionals: 0, options: { settings: { type: 'string' } }, fn: vscodeSettings },
  up: { positionals: 1, options: { recreate: { type: 'boolean' } }, fn: up },
  'first-lockfile': { positionals: 1, options: {}, fn: firstLockfile },
  'import-lockfile': { positionals: 1, options: {}, fn: importLockfile },
  'frozen-install': { positionals: 1, options: {}, fn: frozenInstall },
};

export async function run(argv, ctx) {
  const [name, ...rest] = argv;
  if (name === 'help' || name === '--help') return { doc: { ok: true, usage: USAGE }, code: 0 };
  const cmd = COMMANDS[name];
  if (!cmd) throw new UsageError(name ? `unknown command "${name}"\n${USAGE}` : USAGE);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, allowPositionals: true, strict: true, options: cmd.options });
  } catch (err) {
    throw new UsageError(`${err.message}\n${USAGE}`);
  }
  if (parsed.positionals.length !== cmd.positionals) throw new UsageError(`${name}: expected ${cmd.positionals} argument(s)\n${USAGE}`);
  const r = await cmd.fn(parsed.positionals, parsed.values, ctx);
  return { doc: r.doc, code: r.code ?? (r.doc.ok === false ? 1 : 0) };
}

// ---------- Template rendering, Compose assembly, and host extension rendering ----------

const parseCsvList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

function filesUnder(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name), join(prefix, d.name)) : [join(prefix, d.name)]);
}

function renderTemplate([variant, dir], { image, option = [], replace }, { repo }) {
  requireVariant(repo, variant);
  if (!image) throw new UsageError('render-template: --image is required');
  if (!DIGEST_REF.test(image)) throw new UsageError(`--image must be digest-pinned (…@sha256:<64 hex>), got ${image}`);
  const project = resolve(dir);
  if (!existsSync(project) || !statSync(project).isDirectory()) throw new Error(`${project} is not a directory`);
  const devcontainerDir = join(project, '.devcontainer');
  if (!replace && existsSync(join(devcontainerDir, 'devcontainer.json'))) {
    throw new Error(`${project}/.devcontainer/devcontainer.json already exists; replacing an existing dev container is the migrate operation (--replace)`);
  }

  const declared = templateManifest(repo, variant).options ?? {};
  const values = Object.fromEntries(Object.entries(declared).map(([k, o]) => [k, o.default]));
  for (const o of option) {
    const eq = o.indexOf('=');
    const key = eq > 0 ? o.slice(0, eq) : '';
    if (!(key in declared)) throw new UsageError(`unknown Template option "${key || o}" (options: ${Object.keys(declared).join(', ')})`);
    values[key] = o.slice(eq + 1);
  }
  values.image = image;

  const src = join(repo, 'templates', variant, '.devcontainer');
  const out = filesUnder(src).map((rel) => {
    const text = readFileSync(join(src, rel), 'utf8').replace(PLACEHOLDER, (m, k) => {
      if (!(k in values)) throw new Error(`templates/${variant}/.devcontainer/${rel} uses unknown option ${m}`);
      return String(values[k]);
    });
    return { rel, text };
  });
  if (!out.some((f) => f.rel === 'extensions.json')) {
    out.push({ rel: 'extensions.json', text: JSON.stringify({ $schema: schema.$id, extensions: [] }, null, 2) + '\n' });
  }
  let replaced = [];
  if (replace && existsSync(devcontainerDir)) {
    if (!lstatSync(devcontainerDir).isDirectory()) throw new Error(`${devcontainerDir} is not a directory; nothing was written`);
    replaced = filesUnder(devcontainerDir).map((rel) => join('.devcontainer', rel));
    rmSync(devcontainerDir, { recursive: true });
  }
  for (const f of out) {
    const target = join(project, '.devcontainer', f.rel);
    if (existsSync(target)) throw new Error(`${target} already exists; nothing was written`);
  }
  for (const f of out) {
    const target = join(project, '.devcontainer', f.rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.text);
  }
  const generatedDir = join(project, '.devcontainer/generated');
  if (existsSync(generatedDir)) normalizeWorldReadable(generatedDir);
  return { doc: { ok: true, dir: project, variant, options: values, files: out.map((f) => join('.devcontainer', f.rel)), replaced } };
}

function assemble([variant, dir], opts, { repo }) {
  requireVariant(repo, variant);
  if (!opts.image) throw new UsageError('assemble: --image is required');
  const params = {};
  for (const p of opts.param ?? []) {
    const eq = p.indexOf('=');
    if (eq <= 0) throw new UsageError(`assemble: invalid --param ${JSON.stringify(p)} (expected KEY=VALUE)`);
    params[p.slice(0, eq)] = p.slice(eq + 1);
  }
  try {
    const doc = assembleProject({
      repo,
      variant,
      projectDir: dir,
      image: opts.image,
      kits: opts.kits !== undefined ? parseCsvList(opts.kits) : [],
      agentKits: opts['agent-kits'] !== undefined ? parseCsvList(opts['agent-kits']) : undefined,
      params,
      egressProxyImage: opts['egress-proxy-image'],
      mcpGatewayImage: opts['mcp-gateway-image'],
      extensionBuilderImage: opts['extension-builder-image'],
      githubRepo: opts['github-repo'],
      patEnvVar: opts['pat-env-var'],
      gatewayUrl: opts['gateway-url'],
    });
    return { doc };
  } catch (err) {
    if (err instanceof ManifestError) {
      return { doc: { ok: false, dir: resolve(dir), variant, problems: err.problems }, code: 1 };
    }
    throw err;
  }
}

function loadAgentKitEgress(repo, agentKitsOpt) {
  const names = agentKitsOpt === undefined ? DEFAULT_AGENT_KITS : parseCsvList(agentKitsOpt);
  const egress = [];
  for (const name of names) {
    let kit;
    try {
      kit = loadKit(repo, name);
    } catch (err) {
      throw new UsageError(`unknown agent kit: ${JSON.stringify(name)} (${err.message})`);
    }
    egress.push(...(kit.egress ?? []));
  }
  return { agentKits: names, extraEgress: [...new Set(egress)] };
}

function renderExtensions([dir], { variant: explicitVariant, 'agent-kits': agentKitsOpt, 'git-base': gitBase, 'gateway-url': gatewayUrl }, { repo }) {
  const project = resolve(dir);
  if (!existsSync(project) || !statSync(project).isDirectory()) throw new Error(`${project} is not a directory`);
  const projectManifest = join(project, '.devcontainer/extensions.json');
  if (!existsSync(projectManifest)) {
    return { doc: { ok: false, dir: project, error: `${projectManifest} (Extension Manifest) is missing` } };
  }

  let variant = explicitVariant ?? variantOfImage(repo, pinnedImage(project));
  if (!variant) {
    throw new UsageError(`cannot determine Variant for ${project}; pass --variant <name> (known: ${listVariants(repo).map((v) => v.name).join(', ')})`);
  }
  requireVariant(repo, variant);
  const { agentKits, extraEgress } = loadAgentKitEgress(repo, agentKitsOpt);

  const outDir = join(project, '.devcontainer/generated');
  const existingProxyFile = join(outDir, 'egress-proxy.json');
  let egressProxyBase;
  if (existsSync(existingProxyFile)) {
    const read = readJson(existingProxyFile);
    if (read.error) return { doc: { ok: false, dir: project, variant, error: `${existingProxyFile}: ${read.error}` } };
    egressProxyBase = read.value;
  }

  const manifests = [
    join(repo, 'extensions/base.json'),
    join(repo, 'variants', variant, 'extensions.json'),
    projectManifest,
  ];
  try {
    const result = renderHostExtensions({
      manifests,
      outDir,
      claudePolicy: join(repo, 'kits/claude/managed-settings.json'),
      codexConfigBase: join(repo, 'kits/codex/config.toml'),
      egressProxyBase,
      agents: agentKits,
      extraEgress,
      ...(gatewayUrl ? { gatewayUrl } : {}),
      ...(gitBase ? { gitBase } : {}),
    });
    return { doc: { ok: true, dir: project, variant, agentKits, outDir, ...result } };
  } catch (err) {
    if (err instanceof ManifestError) {
      return { doc: { ok: false, dir: project, variant, problems: err.problems } };
    }
    throw err;
  }
}
