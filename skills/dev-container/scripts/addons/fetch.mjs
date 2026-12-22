// Fetch the exact content of a Pinned Ref with git. Nothing fetched is ever run.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, lstatSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

export const DEFAULT_GIT_BASE = 'https://github.com/';
const SHA = /^[0-9a-f]{40}$/;

function buildGitAuthEnv(url, gitPat) {
  if (!gitPat) return undefined;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const basic = Buffer.from(`x-access-token:${gitPat}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${parsed.origin}/.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

function redactSecret(text, gitPat) {
  if (!gitPat) return text;
  const basic = Buffer.from(`x-access-token:${gitPat}`).toString('base64');
  return text.split(gitPat).join('[REDACTED]').split(basic).join('[REDACTED]');
}

function git(cwd, args, { extraEnv, hostCredentials } = {}) {
  return execFileSync('git', [
    // No hooks, no filters, no credential prompts: fetched content is data only.
    '-c', 'core.hooksPath=/dev/null', ...(hostCredentials ? [] : ['-c', 'credential.helper=']), '-c', 'protocol.version=2', '-c', 'advice.detachedHead=false',
    '-c', 'core.symlinks=true', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
    ...args,
  ], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never', GIT_LFS_SKIP_SMUDGE: '1', ...extraEnv },
  });
}

function hasCommit(repoDir, sha) {
  try {
    git(repoDir, ['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

function ensureCachedCommit(cacheDir, url, sha, extraEnv) {
  const key = createHash('sha256').update(url).digest('hex');
  const mirrorDir = join(cacheDir, `${key}.git`);
  if (!existsSync(join(mirrorDir, 'HEAD'))) {
    mkdirSync(mirrorDir, { recursive: true });
    git(mirrorDir, ['init', '-q', '--bare', '--template=']);
  }
  const ref = `refs/dev-setup/${sha}`;
  if (!hasCommit(mirrorDir, sha)) {
    git(mirrorDir, ['fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', url, sha], { extraEnv });
    const head = git(mirrorDir, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim();
    if (head !== sha) throw new Error(`fetched ${head}, expected ${sha}`);
    git(mirrorDir, ['update-ref', ref, sha]);
  } else {
    // Ensure the ref exists even if the commit was present from an earlier partial fetch.
    git(mirrorDir, ['update-ref', ref, sha]);
  }
  return { mirrorDir, ref };
}

/** URL of a GitHub-style `owner/repo` under a git base (default https://github.com/). */
export function repoUrl(ownerRepo, gitBase = DEFAULT_GIT_BASE) {
  return `${gitBase.endsWith('/') ? gitBase : gitBase + '/'}${ownerRepo}.git`;
}

/**
 * Fetch exactly commit `sha` of `url` into a fresh temp directory and check out
 * its tree. Fails if the server returns anything other than that commit.
 * `hostCredentials` lets the host's git credential helpers answer, without prompting.
 * @returns {{dir: string, cleanup: () => void}}
 */
export function fetchBySha(url, sha, { tmpRoot = tmpdir(), cacheDir, gitPat, hostCredentials } = {}) {
  if (!SHA.test(sha)) throw new Error(`refusing to fetch "${sha}": not a full 40-character commit SHA`);
  const dir = mkdtempSync(join(tmpRoot, 'dev-setup-fetch-'));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const authEnv = buildGitAuthEnv(url, gitPat);
  try {
    if (cacheDir) {
      const { mirrorDir } = ensureCachedCommit(cacheDir, url, sha, authEnv);
      const indexFile = join(dir, '.dev-setup-index');
      try {
        git(mirrorDir, ['read-tree', sha], { extraEnv: { GIT_INDEX_FILE: indexFile } });
        git(dir, [`--git-dir=${mirrorDir}`, `--work-tree=${dir}`, 'checkout-index', '-a', '-f'], { extraEnv: { GIT_INDEX_FILE: indexFile } });
      } finally {
        rmSync(indexFile, { force: true });
      }
    } else {
      git(dir, ['init', '-q', '--template=']);
      git(dir, ['fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', url, sha], { extraEnv: authEnv, hostCredentials });
      const head = git(dir, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim();
      if (head !== sha) throw new Error(`fetched ${head}, expected ${sha}`);
      git(dir, ['checkout', '-q', '--detach', sha]);
    }
  } catch (err) {
    cleanup();
    const lines = redactSecret(String(err.stderr || err.message), gitPat).trim().split('\n');
    const detail = lines.find((l) => /^(fatal|error):/.test(l)) ?? lines[0];
    throw new Error(`cannot fetch ${sha} from ${url}: ${detail}`);
  }
  return { dir, cleanup };
}

/**
 * Copy a directory tree out of a checkout. Skips `.git`, refuses symlinks and
 * special files, so a skill cannot point outside itself.
 */
export function copyTree(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (name === '.git') continue;
    const from = join(src, name);
    const to = join(dest, name);
    const st = lstatSync(from);
    if (st.isDirectory()) copyTree(from, to);
    else if (st.isFile()) writeFileSync(to, readFileSync(from), { mode: st.mode & 0o111 ? 0o755 : 0o644 });
    else throw new Error(`${from}: symlinks and special files are not allowed in installed content`);
  }
}

/** Resolve `path` inside a checkout, refusing escapes. */
export function pathInCheckout(root, path) {
  const norm = posix.normalize(path);
  if (posix.isAbsolute(norm) || norm === '..' || norm.startsWith('../')) throw new Error(`path "${path}" escapes the repository`);
  const full = norm === '.' ? root : join(root, norm);
  if (!existsSync(full)) throw new Error(`path "${path}" does not exist at the pinned commit`);
  if (lstatSync(full).isSymbolicLink()) throw new Error(`path "${path}" is a symlink`);
  return full;
}
