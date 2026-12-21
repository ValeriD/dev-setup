// Consuming Project operations: Variant discovery, target resolution, validation,
// host VS Code settings check, container lifecycle, and in-container pnpm lockfile commands.
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { CONTAINER_WIDE } from './addons/index.mjs';
import { devcontainer, tail } from './docker.mjs';
import { UsageError } from './errors.mjs';
import {
  composeFiles, countTags, LOCAL_ENV_REF, manifestProblems, readJson, readJsonc,
  resolveDevcontainerImage, secretsNeededBy,
} from './manifests.mjs';
import { DIGEST_REF, repositoryOf } from './registry.mjs';

export const LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock'];
/** Host VS Code user settings that ADR 0003's mitigations rely on. */
export const VSCODE_SETTINGS = { 'dev.containers.copyGitConfig': false, 'dev.containers.dockerCredentialHelper': false };
export const PLACEHOLDER = /\$\{templateOption:([A-Za-z0-9_-]+)\}/g;

const GIT_URL = /^(?:(?:https?|ssh|git|file):\/\/\S+|[\w.-]+@[\w.-]+:\S+)$/;
const NEW_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const FOREIGN_LOCKFILES = LOCKFILES.filter((f) => f !== 'pnpm-lock.yaml');

// ---------- Toolchains ----------

export function listToolchains(repo) {
  const root = join(repo, 'catalog/toolchains');
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'toolchain.json')))
    .map((d) => {
      const t = JSON.parse(readFileSync(join(root, d.name, 'toolchain.json'), 'utf8'));
      return { name: d.name, description: t.description, image: t.image ?? null, detect: t.detect ?? [] };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function toolchains(_, { dir }, { repo }) {
  const all = listToolchains(repo);
  if (!dir) return { doc: { ok: true, toolchains: all } };
  const project = resolve(dir);
  const matches = all
    .map((t) => ({ name: t.name, signals: t.detect.filter((f) => existsSync(join(project, f))) }))
    .filter((m) => m.signals.length);
  const proposal = matches.length === 1 ? matches[0].name : null;
  return { doc: { ok: true, dir: project, toolchains: all, matches, proposal, ambiguous: proposal === null } };
}

export function requireToolchain(repo, name) {
  const t = listToolchains(repo).find((x) => x.name === name);
  if (!t) throw new UsageError(`unknown Toolchain "${name}" (known: ${listToolchains(repo).map((x) => x.name).join(', ')})`);
  return t;
}

// ---------- Target resolution ----------

/** Facts the onboarding conversation branches on. */
export function projectFacts(dir) {
  const has = (p) => existsSync(join(dir, p));
  return {
    exists: existsSync(dir),
    isGitRepo: has('.git'),
    hasDevcontainer: has('.devcontainer/devcontainer.json'),
    hasDocsAgents: has('docs/agents'),
    hasPackageJson: has('package.json'),
    lockfiles: LOCKFILES.filter(has),
  };
}

export function resolveTarget([target], opts) {
  const root = resolve(opts['projects-root'] ?? (process.env.DEV_SETUP_PROJECTS_ROOT || process.cwd()));
  let kind, path, url;
  if (GIT_URL.test(target)) {
    kind = 'url';
    url = target;
    const web = target.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/*$/);
    if (/^https?:\/\/github\.com\//.test(target) && !web) throw new UsageError(`${target} is not a repository URL (expected https://github.com/<owner>/<repo>)`);
    const name = web ? web[2] : basename(target.replace(/\/+$/, '').replace(/^.*:/, '')).replace(/\.git$/, '');
    if (!NEW_NAME.test(name)) throw new UsageError(`cannot derive a folder name from ${target}`);
    path = join(root, name);
  } else {
    const local = resolve(target.replace(/^~(?=\/|$)/, homedir()));
    if (existsSync(local)) {
      if (!statSync(local).isDirectory()) throw new UsageError(`${local} is not a directory`);
      kind = 'local';
      path = local;
    } else if (NEW_NAME.test(target)) {
      kind = 'new';
      path = join(root, target);
    } else {
      throw new UsageError(`${target} is not an existing folder, a git URL, or a plain new project name`);
    }
  }
  return { doc: { ok: true, kind, url, name: basename(path), path, projectsRoot: root, ...projectFacts(path) } };
}

// ---------- Validation ----------

/** The Toolchain whose `toolchain.json` points at the same image repository, or null. */
export function toolchainOfImage(repo, image) {
  if (typeof image !== 'string') return null;
  const want = repositoryOf(image);
  return listToolchains(repo).find((t) => t.image && repositoryOf(t.image) === want)?.name ?? null;
}

export function validate([dir], _, { repo }) {
  const project = resolve(dir);
  const problems = [];
  const dcFile = join(project, '.devcontainer/devcontainer.json');
  const mfFile = join(project, '.devcontainer/addons.json');
  let image, remoteEnv, dcRead = false;

  if (!existsSync(dcFile)) problems.push(`${relative(project, dcFile)} is missing`);
  else {
    const text = readFileSync(dcFile, 'utf8');
    const { value, errors } = readJsonc(dcFile);
    for (const e of errors) problems.push(`.devcontainer/devcontainer.json: ${e}`);
    if (!errors.length) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) problems.push('.devcontainer/devcontainer.json must be a JSON object');
      else {
        dcRead = true;
        const resolved = resolveDevcontainerImage(project, value);
        image = resolved.image;
        remoteEnv = value.remoteEnv;
        if (typeof image !== 'string' || !DIGEST_REF.test(image)) problems.push(`${resolved.source}: "image" must be digest-pinned (…@sha256:<64 hex>), got ${JSON.stringify(image)}`);
        // Also scan any referenced Compose file and generated egress-proxy.json for unrendered placeholders.
        const extraFiles = [...composeFiles(value), 'generated/egress-proxy.json'];
        for (const rel of extraFiles) {
          const p = join(project, '.devcontainer', rel);
          if (existsSync(p)) {
            for (const m of readFileSync(p, 'utf8').matchAll(PLACEHOLDER)) problems.push(`.devcontainer/${rel}: unrendered placeholder ${m[0]}`);
          }
        }
      }
    }
    for (const m of text.matchAll(PLACEHOLDER)) problems.push(`.devcontainer/devcontainer.json: unrendered placeholder ${m[0]}`);
  }

  let entries, presetTags, secrets, egress;
  if (!existsSync(mfFile)) problems.push(`${relative(project, mfFile)} (Extension Manifest) is missing`);
  else {
    const { value: manifest, error } = readJson(mfFile);
    if (error) problems.push(`.devcontainer/addons.json: ${error}`);
    else {
      const found = manifestProblems(manifest);
      for (const p of found) problems.push(`.devcontainer/addons.json: ${p}`);
      if (!found.length) {
        entries = manifest.addons.length;
        presetTags = countTags(manifest.addons);
        egress = manifest.egress ?? [];
        // Only once devcontainer.json is readable: otherwise its own problem is already reported.
        if (dcRead) secrets = checkSecrets(manifest, remoteEnv, problems);
      }
    }
  }
  return { doc: { ok: problems.length === 0, dir: project, image, toolchain: toolchainOfImage(repo, image), entries, presets: presetTags, egress, secrets, problems } };
}

/**
 * Every Named Secret the project manifest declares, on an MCP entry (stdio `env`, remote
 * `bearerTokenEnv`) or container-wide (top-level `secrets`), must reach the container through a
 * `remoteEnv` entry that references a host variable. Pushes problems (names only, never a value)
 * and returns [{ name, neededBy, hostEnv }], one per name.
 */
export function checkSecrets(manifest, remoteEnv, problems) {
  const env = remoteEnv !== null && typeof remoteEnv === 'object' && !Array.isArray(remoteEnv) ? remoteEnv : null;
  if (remoteEnv !== undefined && !env) problems.push('.devcontainer/devcontainer.json: "remoteEnv" must be an object');
  return [...secretsNeededBy(manifest)].map(([name, by]) => {
    const value = env && Object.hasOwn(env, name) ? env[name] : undefined;
    const ref = typeof value === 'string' ? value.match(LOCAL_ENV_REF) : null;
    const fix = `"${name}": "\${localEnv:${name}}"`;
    if (value === undefined) problems.push(`.devcontainer/devcontainer.json: secret ${name} (named by ${by.map((b) => (b === CONTAINER_WIDE ? 'the top-level "secrets" (container-wide)' : b)).join(', ')}) has no remoteEnv entry; add ${fix}`);
    else if (!ref) problems.push(`.devcontainer/devcontainer.json: remoteEnv ${name} must be a host reference like ${fix}, never a value (its current value is not shown)`);
    return { name, neededBy: by, hostEnv: ref ? ref[1] : null };
  });
}

// ---------- Host VS Code settings ----------

export function defaultVscodeSettings() {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library/Application Support/Code/User/settings.json')
    : join(homedir(), '.config/Code/User/settings.json');
}

export function vscodeSettings(_, { settings }) {
  const path = resolve(settings ?? defaultVscodeSettings());
  let current = {};
  const exists = existsSync(path);
  if (exists) {
    const { value, errors } = readJsonc(path);
    if (errors.length) return { doc: { ok: false, path, exists, error: `cannot parse ${path}: ${errors.join('; ')}; fix it by hand` } };
    current = value ?? {};
  }
  const missing = Object.entries(VSCODE_SETTINGS)
    .filter(([k, want]) => current[k] !== want)
    .map(([key, want]) => ({ key, want, have: current[key] ?? null }));
  return { doc: { ok: true, path, exists, satisfied: missing.length === 0, missing, required: VSCODE_SETTINGS } };
}

// ---------- Container ----------

/** The result when the Secret Provider blocked a devcontainer call before it ran. */
const blockedResult = (project, blocked) => ({ doc: { ok: false, dir: project, ...blocked } });

export function up([dir], { recreate }) {
  const project = resolve(dir);
  const args = ['up', '--workspace-folder', project];
  if (recreate) args.push('--remove-existing-container');
  const r = devcontainer(args, { project });
  if (r.blocked) return blockedResult(project, r.blocked);
  let result = {};
  try {
    result = JSON.parse(r.out.trim().split('\n').pop());
  } catch { /* reported below */ }
  if (r.code !== 0 || result.outcome !== 'success') {
    return { doc: { ok: false, dir: project, outcome: result.outcome ?? 'error', log: tail(r.err + '\n' + r.out) } };
  }
  return { doc: { ok: true, dir: project, recreated: !!recreate, containerId: result.containerId } };
}

export function firstLockfile([dir]) {
  const project = resolve(dir);
  const before = projectFacts(project);
  if (before.lockfiles.length) {
    return { doc: { ok: false, dir: project, error: `project already has ${before.lockfiles.join(', ')}; a first lockfile is only created when there is none` } };
  }
  // The image sets pnpm_config_frozen_lockfile=true, so the first install must opt out explicitly.
  const script = `${before.hasPackageJson ? '' : 'pnpm init >/dev/null && '}pnpm install --no-frozen-lockfile`;
  const r = devcontainer(['exec', '--workspace-folder', project, 'sh', '-c', script], { project });
  if (r.blocked) return blockedResult(project, r.blocked);
  const created = existsSync(join(project, 'pnpm-lock.yaml'));
  if (r.code !== 0 || !created) return { doc: { ok: false, dir: project, error: 'pnpm install inside the container failed', log: tail(r.err + '\n' + r.out) } };
  return { doc: { ok: true, dir: project, lockfile: 'pnpm-lock.yaml', createdPackageJson: !before.hasPackageJson } };
}

export function importLockfile([dir]) {
  const project = resolve(dir);
  const before = projectFacts(project);
  const from = before.lockfiles.filter((f) => FOREIGN_LOCKFILES.includes(f));
  if (before.lockfiles.includes('pnpm-lock.yaml')) return { doc: { ok: false, dir: project, error: 'project already has pnpm-lock.yaml; nothing to convert' } };
  if (!from.length) return { doc: { ok: false, dir: project, error: `no ${FOREIGN_LOCKFILES.join(', ')} to convert` } };
  const packageJson = join(project, 'package.json');
  const original = existsSync(packageJson) ? readFileSync(packageJson, 'utf8') : null;
  // packageManager first: pnpm refuses to run in a project that declares another package manager.
  // `pnpm import` honours the image's frozen-lockfile policy, so it opts out for this one run.
  const script = 'npm pkg set "packageManager=pnpm@$(pnpm --version)" && pnpm_config_frozen_lockfile=false pnpm import' +
    ` && rm -f ${from.join(' ')} && npm pkg get packageManager`;
  const r = devcontainer(['exec', '--workspace-folder', project, 'sh', '-c', script], { project });
  if (r.blocked) return blockedResult(project, r.blocked);
  if (r.code !== 0 || !existsSync(join(project, 'pnpm-lock.yaml'))) {
    if (original !== null) writeFileSync(packageJson, original); // leave no half-converted project behind
    rmSync(join(project, 'pnpm-lock.yaml'), { force: true });
    return { doc: { ok: false, dir: project, error: 'pnpm import inside the container failed; package.json and the old lockfile are unchanged', log: tail(r.err + '\n' + r.out) } };
  }
  const packageManager = JSON.parse(readFileSync(packageJson, 'utf8')).packageManager;
  return { doc: { ok: true, dir: project, imported: from, lockfile: 'pnpm-lock.yaml', packageManager } };
}

/** `pkg@1.2.3` or `@scope/pkg@1.2.3` -> { name, version }. */
function parsePackageId(id) {
  const at = id.lastIndexOf('@');
  return at > 0 ? { name: id.slice(0, at), version: id.slice(at + 1) } : { name: id, version: null };
}

export function frozenInstall([dir]) {
  const project = resolve(dir);
  if (!existsSync(join(project, 'pnpm-lock.yaml'))) {
    return { doc: { ok: false, dir: project, error: 'no pnpm-lock.yaml: convert the project (import-lockfile) or create a first lockfile before a frozen install' } };
  }
  const r = devcontainer(['exec', '--workspace-folder', project, 'pnpm', 'install', '--frozen-lockfile'], { project });
  if (r.blocked) return blockedResult(project, r.blocked);
  const output = r.out + '\n' + r.err;
  // With the image's strictDepBuilds the dependencies are installed but pnpm exits non-zero
  // (ERR_PNPM_IGNORED_BUILDS) naming the build scripts it did not run; without it, it only warns.
  const m = output.match(/Ignored build scripts: ([^\n]+?)\.?\s*$/m);
  if (r.code === 0 && !m) return { doc: { ok: true, dir: project, blockedBuilds: [] } };
  if (!m || (r.code !== 0 && !/ERR_PNPM_IGNORED_BUILDS/.test(output))) return { doc: { ok: false, dir: project, error: 'pnpm install --frozen-lockfile inside the container failed', log: tail(output) } };
  return {
    doc: {
      ok: true,
      dir: project,
      blockedBuilds: m[1].split(/,\s*/).map(parsePackageId),
      note: 'Installs fail until each blocked package is decided in pnpm-workspace.yaml under allowBuilds (true runs its script, false skips it); then run pnpm rebuild in the container.',
    },
  };
}
