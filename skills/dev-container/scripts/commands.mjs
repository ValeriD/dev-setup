// Thin CLI router for the dev-container helper. Each subcommand returns { doc, code }
// for the entry point to print; domain logic lives in registry.mjs, project.mjs,
// plans.mjs, presets.mjs, assembler.mjs, update.mjs, migrate.mjs, inspect.mjs, and status.mjs.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ManifestError } from './addons/index.mjs';
import { assembleProject } from './assembler.mjs';
import { COSIGN_IMAGE, DEVCONTAINER_CLI } from './docker.mjs';
import { bindSecrets, ENV_NAME, isSet } from './secret-provider.mjs';
import { UsageError } from './errors.mjs';
import { inspect } from './inspect.mjs';
import { migrate } from './migrate.mjs';
import { kits, planDisallow, planRemove, planRemoveKit, planRemovePreset, planRemoveSecret, presets } from './plans.mjs';
import { adoptPresets } from './presets.mjs';
import {
  defaultVscodeSettings, firstLockfile, frozenInstall, importLockfile, LOCKFILES,
  projectFacts, requireToolchain, resolveTarget, up, validate,
  toolchains, VSCODE_SETTINGS, vscodeSettings,
} from './project.mjs';
import { IMAGE_LABELS, imageChanges, imageDigest, imageLabels, SIGNER, verifyImage, verifySignedImage } from './registry.mjs';
import { shadowWarningsFor, status } from './status.mjs';
import { update } from './update.mjs';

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
           [--github-repo OWNER/REPO] [--pat-env-var NAME] [--addons-pat-env-var NAME]
           [--gateway-url URL] [--replace]
                                                compose Toolchain + Kits + project addons.json into .devcontainer/
                                                and record the choices in addons.json and addons.lock.json
                                                (--replace first deletes an existing .devcontainer/ except addons.json)
  assemble DIR                                  regenerate from addons.json and addons.lock.json; no options;
                                                "changed" lists the files whose content changed
  update DIR [--apply ID]                       resolve and verify the newest images, read the current definitions and
                                                show what would change (read-only); --apply writes the preview with
                                                that ID, and refuses when it would now be different
  migrate DIR [--apply ID]                      for a project generated before addons.lock.json existed: show the choices
                                                read back from its files, what changes and what is not carried over
                                                (read-only, names only); --apply as for update
  validate DIR                                  check .devcontainer/devcontainer.json and addons.json, and name each
                                                generated file that is stale or edited by hand (read-only)
  kits                                          list Kits (catalog/kits/) with description, type, required params and Secrets
  presets [--name NAME]                         list Presets (catalog/presets/*.json) with their Kits, Add-ons and problems
  adopt-presets DIR NAME[,NAME...] [--toolchain NAME]
                                                copy Presets (Toolchain, Kits, Add-ons) into addons.json, all or none;
                                                works before the first assemble; --toolchain when none is recorded yet
  plan-remove-preset DIR NAME                   which entries and Kits removing a Preset drops, which Kits stay and why,
                                                and the egress and Secrets that go (read-only)
  plan-remove-kit DIR KIT                       the sidecars, egress and Secrets that go with a Kit, or refuse naming
                                                what needs it (read-only)
  inspect SOURCE [--ref REF] [--path PATH] [--plugin NAME] [--kind KIND] [--agents claude,codex]
          [--name NAME] [--event EVENT] [--matcher M] [--env NAME]... [--bearer-token-env NAME] [--project DIR]
                                                resolve a Pinned Ref, fetch read-only, list what the Agent Add-on
                                                contains and propose its entry; SOURCE is owner/repo,
                                                https://github.com/owner/repo, npm:PACKAGE[@RANGE] or an https MCP URL
  plan-remove DIR INDEX                         what removing addons[INDEX] drops: the entry, its own egress, its
                                                secrets and what still declares each (read-only)
  plan-disallow DIR DOMAIN                      remove DOMAIN from the top-level egress, or refuse naming what needs it
                                                (Base and Toolchain read from the pinned image) (read-only)
  plan-remove-secret DIR NAME                   remove a declared Secret, or refuse
                                                naming the MCP entries that declare it (read-only, names only)
  status DIR [--skip-image-check] [--domain D]  Toolchain and image (newer verified image?), Preset drift and resync entries,
                                                Pinned Ref ages, egress and Secrets of all layers (Base and
                                                Toolchain read from the pinned image, never run or pulled), unset host env
                                                names, pending recreate; --domain: whether D is already allowed (read-only)
  vscode-settings [--settings FILE]             check the host VS Code settings ADR 0003 relies on
  bind-secrets DIR --provider P [--project-id ID] [--env E] [--path P] [--domain URL]
                                                bind the project to a Secret Provider in the host's
                                                ~/.config/dev-setups/secrets.json (non-secret fields only),
                                                then check the provider can be used (names only, no values)
  env-presence --names A,B                      internal: booleans for which of these variables are set in this process
  up DIR [--recreate]                           regenerate first if the project's inputs changed, then start (or
                                                recreate) its container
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
    positionals: [1, 2],
    options: {
      image: { type: 'string' },
      kits: { type: 'string' },
      param: { type: 'string', multiple: true },
      'egress-proxy-image': { type: 'string' },
      'mcp-gateway-image': { type: 'string' },
      'addon-builder-image': { type: 'string' },
      'github-repo': { type: 'string' },
      'pat-env-var': { type: 'string' },
      'addons-pat-env-var': { type: 'string' },
      'gateway-url': { type: 'string' },
      replace: { type: 'boolean' },
    },
    fn: assemble,
  },
  update: { positionals: 1, options: { apply: { type: 'string' } }, fn: update },
  migrate: { positionals: 1, options: { apply: { type: 'string' } }, fn: migrate },
  validate: { positionals: 1, options: {}, fn: validate },
  presets: { positionals: 0, options: { name: { type: 'string' } }, fn: presets },
  kits: { positionals: 0, options: {}, fn: kits },
  'adopt-presets': { positionals: 2, options: { toolchain: { type: 'string' } }, fn: adoptPresets },
  'plan-remove-kit': { positionals: 2, options: {}, fn: planRemoveKit },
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
  'bind-secrets': {
    positionals: 1,
    options: { provider: { type: 'string' }, 'project-id': { type: 'string' }, env: { type: 'string' }, path: { type: 'string' }, domain: { type: 'string' } },
    fn: bindSecretsCommand,
  },
  'env-presence': { positionals: 0, options: { names: { type: 'string' } }, fn: envPresenceCommand },
  up: { positionals: 1, options: { recreate: { type: 'boolean' } }, fn: (a, o, ctx) => withWarnings(up(a, o, ctx), a[0]) },
  'first-lockfile': { positionals: 1, options: {}, fn: firstLockfile },
  'import-lockfile': { positionals: 1, options: {}, fn: importLockfile },
  'frozen-install': { positionals: 1, options: {}, fn: frozenInstall },
};

/** Writes the project's Secret Provider binding, then reports the provider's check(); ok only when both succeed. */
function bindSecretsCommand([dir], opts) {
  if (!opts.provider) throw new UsageError('bind-secrets: --provider is required');
  const project = resolve(dir);
  if (!existsSync(project)) throw new UsageError(`bind-secrets: ${project} does not exist`);
  const r = bindSecrets(project, {
    provider: opts.provider, projectId: opts['project-id'], env: opts.env, path: opts.path, domain: opts.domain,
  });
  if (r.error) return { doc: { ok: false, dir: project, written: false, ...r }, code: 1 };
  const doc = { ok: r.provider.ok, dir: project, written: true, ...r };
  if (!r.provider.ok) doc.error = `the binding was written, but secret provider "${r.provider.name}" is not usable`;
  return { doc };
}

/** Internal: prints `{ NAME: true|false }` from this process's own environment, never a value. `H status` and `H up` re-run it under the Secret Provider. */
function envPresenceCommand(_, { names }) {
  const list = (names ?? '').split(',').filter(Boolean);
  if (!list.length || !list.every((n) => ENV_NAME.test(n))) throw new UsageError('env-presence: --names takes a comma-separated list of variable names');
  return { doc: Object.fromEntries(list.map((n) => [n, isSet(n)])), code: 0 };
}

/** Adds the shadow warnings to a successful `up`, after its own. */
function withWarnings(r, dir) {
  if (r.doc.ok === false) return r;
  const warnings = [...(r.doc.warnings ?? []), ...shadowWarningsFor(resolve(dir))];
  return warnings.length ? { ...r, doc: { ...r.doc, warnings } } : r;
}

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
  const counts = [cmd.positionals].flat();
  if (!counts.includes(parsed.positionals.length)) throw new UsageError(`${name}: expected ${counts.join(' or ')} argument(s)\n${USAGE}`);
  const r = await cmd.fn(parsed.positionals, parsed.values, ctx);
  return { doc: r.doc, code: r.code ?? (r.doc.ok === false ? 1 : 0) };
}

// ---------- Compose assembly ----------

const parseCsvList = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

function assemble(positionals, opts, { repo, kitsDir, resolveImage = verifySignedImage }) {
  const [toolchain, dir] = positionals.length === 2 ? positionals : [undefined, positionals[0]];
  const params = {};
  if (toolchain === undefined) {
    const given = Object.keys(opts).map((o) => `--${o}`);
    if (given.length) throw new UsageError(`assemble DIR takes no options (got ${given.join(', ')}); edit .devcontainer/addons.json, or name the Toolchain: assemble TOOLCHAIN DIR --image REF`);
  } else {
    requireToolchain(repo, toolchain);
    if (!opts.image) throw new UsageError('assemble: --image is required');
    for (const p of opts.param ?? []) {
      const eq = p.indexOf('=');
      if (eq <= 0) throw new UsageError(`assemble: invalid --param ${JSON.stringify(p)} (expected KEY=VALUE)`);
      params[p.slice(0, eq)] = p.slice(eq + 1);
    }
  }
  try {
    const doc = assembleProject({
      repo,
      ...(kitsDir ? { kitsDir } : {}),
      toolchain,
      projectDir: dir,
      image: opts.image,
      kits: opts.kits !== undefined ? parseCsvList(opts.kits) : undefined,
      params,
      egressProxyImage: opts['egress-proxy-image'],
      mcpGatewayImage: opts['mcp-gateway-image'],
      addonBuilderImage: opts['addon-builder-image'],
      githubRepo: opts['github-repo'],
      patEnvVar: opts['pat-env-var'],
      addonsPatEnvVar: opts['addons-pat-env-var'],
      gatewayUrl: opts['gateway-url'],
      replace: opts.replace,
      resolveImage,
    });
    return { doc };
  } catch (err) {
    if (err instanceof ManifestError) {
      return { doc: { ok: false, dir: resolve(dir), ...(toolchain ? { toolchain } : {}), problems: err.problems }, code: 1 };
    }
    throw err;
  }
}
