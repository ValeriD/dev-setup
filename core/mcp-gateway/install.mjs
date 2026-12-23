// Installs pinned stdio MCP servers, indirect dependencies included, from their lock under the
// ADR-0001 pnpm policy, reusing an install of the same version and lock.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PNPM_POLICY, resolveBinPath } from './config.mjs';

function isInstalled(dir, pkgDir, { source: { npm, version }, lockfile }) {
  try {
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    return pkg.name === npm && pkg.version === version && readFileSync(join(dir, 'pnpm-lock.yaml'), 'utf8') === lockfile;
  } catch {
    return false;
  }
}

/**
 * Ensure every configured stdio MCP server is installed at its exact pinned version with exactly
 * the packages its `lockfile` pins. Reuses a directory with that version and that lock.
 */
export function installGatewayServers(servers, { mcpRoot, execFile = execFileSync, baseEnv = process.env }) {
  const resolved = [];
  for (const entry of servers) {
    const dir = join(mcpRoot, entry.name);
    const pkgDir = join(dir, 'node_modules', entry.source.npm);
    let cached = false;

    if (isInstalled(dir, pkgDir, entry)) {
      cached = true;
    } else {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ private: true, dependencies: { [entry.source.npm]: entry.source.version } }),
      );
      writeFileSync(join(dir, 'pnpm-lock.yaml'), entry.lockfile);
      try {
        execFile('pnpm', ['install', '--frozen-lockfile', '--ignore-workspace'], {
          cwd: dir,
          env: { ...baseEnv, ...PNPM_POLICY },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
        });
      } catch (err) {
        rmSync(dir, { recursive: true, force: true }); // a half install must not be reused
        throw err;
      }
    }

    const binPath = resolveBinPath(pkgDir, entry.source.npm);
    resolved.push({
      name: entry.name,
      binPath,
      env: entry.env ?? [],
      cached,
    });
  }
  return resolved;
}
