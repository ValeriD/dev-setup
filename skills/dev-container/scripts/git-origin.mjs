// The GitHub repository of a project's `origin` remote, read from its git config files.
// Read-only and never runs `git`: `assemble` executes nothing from the project.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const GITHUB_HOSTS = new Set(['github.com', 'ssh.github.com']);
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A config value without its quotes and trailing `#`/`;` comment. */
function configValue(raw) {
  let out = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) out += raw[++i];
    else if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '#' || c === ';')) break;
    else out += c;
  }
  return out.trim();
}

/** The first `url` of `[remote "origin"]`, or null. */
function originUrl(configText) {
  let inOrigin = false;
  for (const line of configText.split(/\r?\n/)) {
    const section = line.match(/^\s*\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"]*)")?\s*\]/);
    if (section) {
      inOrigin = section[1].toLowerCase() === 'remote' && section[2] === 'origin';
      continue;
    }
    const url = inOrigin && line.match(/^\s*url\s*=(.*)$/i);
    if (url) return configValue(url[1]) || null;
  }
  return null;
}

/** `<owner>/<repo>` of an HTTPS or SSH GitHub URL, or null. Credentials in the URL are dropped. */
function githubSlug(url) {
  const m = url.match(/^(?:https?|ssh|git\+ssh|git):\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/(.+)$/i)
    ?? url.match(/^(?:[^/@:]+@)?([^/:]+):(?!\/\/)(.+)$/);
  if (!m || !GITHUB_HOSTS.has(m[1].toLowerCase())) return null;
  const slug = m[2].replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return SLUG.test(slug) ? slug : null;
}

/**
 * The config file of the project's repository. `.git` may be a file (worktree or submodule)
 * naming the git directory; a worktree's config lives in that directory's `commondir`.
 * @returns {{file: string}|{problem: string}|null} null when the project is not a repository
 */
function configFile(project) {
  const dotGit = join(project, '.git');
  if (!existsSync(dotGit)) return null;
  if (statSync(dotGit).isDirectory()) return { file: join(dotGit, 'config') };
  const pointer = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
  if (!pointer) return { problem: '.git is a file without a "gitdir:" line' };
  const gitDir = resolve(project, pointer[1]);
  if (!existsSync(gitDir)) return { problem: `.git is a file (worktree or submodule) pointing to ${gitDir}, which does not exist` };
  const commonFile = join(gitDir, 'commondir');
  const common = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, 'utf8').trim()) : gitDir;
  const file = join(common, 'config');
  if (!existsSync(file)) return { problem: `.git is a file (worktree or submodule) but ${file} does not exist` };
  return { file };
}

/**
 * @returns {{repo: string|null, problem?: string}} `problem` when the repository's config could
 * not be read, as opposed to there being no GitHub `origin`.
 */
export function detectGithubRepo(project) {
  try {
    const found = configFile(project);
    if (!found) return { repo: null };
    if (found.problem) return { repo: null, problem: found.problem };
    if (!existsSync(found.file)) return { repo: null };
    const url = originUrl(readFileSync(found.file, 'utf8'));
    return { repo: url ? githubSlug(url) : null };
  } catch (err) {
    return { repo: null, problem: `cannot read the project's git config (${err.code ?? err.name})` };
  }
}
