// Thin CLI router for the dev-container helper. Each subcommand returns { doc, code }
// for the entry point to print; domain logic lives in registry.mjs, project.mjs,
// plans.mjs, assembler.mjs, inspect.mjs, and status.mjs.
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ManifestError } from './addons/index.mjs';
import { assembleProject } from './assembler.mjs';
import { COSIGN_IMAGE, DEVCONTAINER_CLI } from './docker.mjs';
import { UsageError } from './errors.mjs';
import { inspect } from './inspect.mjs';
import { planDisallow, planRemove, planRemovePreset, planRemoveSecret, presets } from './plans.mjs';
import {
  defaultVscodeSettings, firstLockfile, frozenInstall, importLockfile, LOCKFILES,
  projectFacts, requireToolchain, resolveTarget, up, validate,
  toolchains, VSCODE_SETTINGS, vscodeSettings,
} from './project.mjs';
import { IMAGE_LABELS, imageChanges, imageDigest, imageLabels, SIGNER, verifyImage, verifySignedImage } from './registry.mjs';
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
  toolchains [--dir DIR]                        list Toolchains; with --dir, propose one
  resolve-target TARGET [--projects-root DIR]   URL, local folder or new name -> project path and facts
  image-digest TOOLCHAIN [--ref IMAGE]          registry digest of the Toolchain image, UNVERIFIED: never write it to a project
  verify-image TOOLCHAIN [--ref IMAGE] [--current IMAGE]
                                                resolve, verify signature + provenance, read labels; with
                                                --current, the version and git-log changes since that image
  assemble TOOLCHAIN DIR --image REF@sha256:... [--kits LIST] [--param KEY=VALUE]...
           [--egress-proxy-image REF] [--mcp-gateway-image REF] [--addon-builder-image REF]
           [--github-repo OWNER/REPO] [--pat-env-var NAME] [--gateway-url URL] [--replace]
                                                compose Toolchain + Kits + project addons.json into .devcontainer/
                                                (--replace deletes an existing .devcontainer/ first for migrate)
  validate DIR                                  check .devcontainer/devcontainer.json and addons.json
  presets [--name NAME]                         list Presets (catalog/presets/*.json) with descriptions and problems
  plan-remove-preset DIR NAME                   which entries removing a Preset drops, and their egress (read-only)
  inspect SOURCE [--ref REF] [--path PATH] [--plugin NAME] [--kind KIND] [--agents claude,codex]
          [--name NAME] [--event EVENT] [--matcher M] [--env NAME]... [--bearer-token-env NAME] [--project DIR]
                                                resolve a Pinned Ref, fetch read-only, list what the Agent Add-on
                                                contains and propose its entry; SOURCE is owner/repo,
                                                https://github.com/owner/repo, npm:PACKAGE[@RANGE] or an https MCP URL
  plan-remove DIR INDEX                         what removing addons[INDEX] drops: the entry, its own egress, its
                                                secrets and whether each remoteEnv line goes (read-only)
  plan-disallow DIR DOMAIN                      remove DOMAIN from the top-level egress, or refuse naming what needs it
                                                (Base and Toolchain read from the pinned image) (read-only)
  plan-remove-secret DIR NAME                   remove a declared Secret, or refuse
                                                naming the MCP entries that declare it (read-only, names only)
  status DIR [--skip-image-check] [--domain D]  Toolchain and image (newer verified image?), Preset drift and resync entries,
                                                Pinned Ref ages, egress and Secrets of all layers (Base and
                                                Toolchain read from the pinned image, never run or pulled), unset host env
                                                names, pending recreate; --domain: whether D is already allowed (read-only)
  vscode-settings [--settings FILE]             check the host VS Code settings ADR 0003 relies on
  up DIR [--recreate]                           start (or recreate) the project's container
  first-lockfile DIR                            create the first pnpm lockfile inside the container
  import-lockfile DIR                           convert an npm/yarn lockfile with pnpm import inside the container
  frozen-install DIR                            pnpm install --frozen-lockfile inside the container; lists blocked builds`;

const COMMANDS = {
  check: { positionals: 0, options: {}, fn: (_, __, ctx) => ({ doc: { ok: true, repo: ctx.repo } }) },
  toolchains: { positionals: 0, options: { dir: { type: 'string' } }, fn: toolchains },
  'resolve-target': { positionals: 1, options: { 'projects-root': { type: 'string' } }, fn: resolveTarget },
  'image-digest': { positionals: 1, options: { ref: { type: 'string' } }, fn: imageDigest },
  'verify-image': { positionals: 1, options: { ref: { type: 'string' }, current: { type: 'string' } }, fn: verifyImage },
  assemble: {
    positionals: 2,
    options: {
      image: { type: 'string' },
      kits: { type: 'string' },
      param: { type: 'string', multiple: true },
      'egress-proxy-image': { type: 'string' },
      'mcp-gateway-image': { type: 'string' },
      'addon-builder-image': { type: 'string' },
      'github-repo': { type: 'string' },
      'pat-env-var': { type: 'string' },
      'gateway-url': { type: 'string' },
      replace: { type: 'boolean' },
    },
    fn: assemble,
  },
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

// ---------- Compose assembly ----------

const parseCsvList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

function filesUnder(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name), join(prefix, d.name)) : [join(prefix, d.name)]);
}

function assemble([toolchain, dir], opts, { repo, kitsDir }) {
  requireToolchain(repo, toolchain);
  if (!opts.image) throw new UsageError('assemble: --image is required');
  const params = {};
  for (const p of opts.param ?? []) {
    const eq = p.indexOf('=');
    if (eq <= 0) throw new UsageError(`assemble: invalid --param ${JSON.stringify(p)} (expected KEY=VALUE)`);
    params[p.slice(0, eq)] = p.slice(eq + 1);
  }
  const project = resolve(dir);
  const devcontainerDir = join(project, '.devcontainer');
  let replaced = [];
  if (opts.replace && existsSync(devcontainerDir)) {
    if (!lstatSync(devcontainerDir).isDirectory()) throw new Error(`${devcontainerDir} is not a directory; nothing was written`);
    replaced = filesUnder(devcontainerDir).map((rel) => join('.devcontainer', rel));
    rmSync(devcontainerDir, { recursive: true });
  }
  try {
    const doc = assembleProject({
      repo,
      ...(kitsDir ? { kitsDir } : {}),
      toolchain,
      projectDir: dir,
      image: opts.image,
      kits: opts.kits !== undefined ? parseCsvList(opts.kits) : [],
      params,
      egressProxyImage: opts['egress-proxy-image'],
      mcpGatewayImage: opts['mcp-gateway-image'],
      addonBuilderImage: opts['addon-builder-image'],
      githubRepo: opts['github-repo'],
      patEnvVar: opts['pat-env-var'],
      gatewayUrl: opts['gateway-url'],
      resolveImage: verifySignedImage,
    });
    return { doc: opts.replace ? { ...doc, replaced } : doc };
  } catch (err) {
    if (err instanceof ManifestError) {
      return { doc: { ok: false, dir: project, toolchain, problems: err.problems }, code: 1 };
    }
    throw err;
  }
}
