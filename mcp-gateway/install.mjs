// Installs pinned stdio MCP servers under ADR-0001 pnpm policy with exact-version cache reuse.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { PNPM_POLICY, resolveBinPath } from './config.mjs';

function isExactVersionInstalled(pkgDir, pkgName, version) {
  const pkgJsonPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    return pkg.name === pkgName && pkg.version === version;
  } catch {
    return false;
  }
}

/**
 * Ensure every configured stdio MCP server is installed at its exact pinned version.
 * Reuses an already-installed directory when `package.json` matches `npm@version` exactly.
 */
export function installGatewayServers(servers, { mcpRoot, execFile = execFileSync, baseEnv = process.env }) {
  const resolved = [];
  for (const entry of servers) {
    const dir = join(mcpRoot, entry.name);
    const pkgDir = join(dir, 'node_modules', entry.source.npm);
    let cached = false;

    if (isExactVersionInstalled(pkgDir, entry.source.npm, entry.source.version)) {
      cached = true;
    } else {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: `mcp-gateway-${entry.name}`, version: '0.0.0', private: true }),
      );
      execFile(
        'pnpm',
        ['add', '--save-exact', '--ignore-workspace', `${entry.source.npm}@${entry.source.version}`],
        {
          cwd: dir,
          env: { ...baseEnv, ...PNPM_POLICY },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
        },
      );
    }

    const binPath = resolveBinPath(pkgDir, entry.source.npm);
    resolved.push({
      name: entry.name,
      binPath,
      args: entry.args ?? [],
      env: entry.env ?? [],
      cached,
    });
  }
  return resolved;
}
