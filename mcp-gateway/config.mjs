// Strict config validation, ADR-0001 pnpm policy, and safe bin resolution for mcp-gateway.
import { readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

// ADR-0001 supply-chain policy for pnpm installs inside mcp-gateway.
export const PNPM_POLICY = Object.freeze({
  pnpm_config_minimum_release_age: '10080',
  pnpm_config_minimum_release_age_strict: 'true',
  pnpm_config_trust_policy: 'no-downgrade',
  pnpm_config_strict_dep_builds: 'true',
  pnpm_config_block_exotic_subdeps: 'true',
});

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

const ALLOWED_SERVER_KEYS = new Set(['name', 'source', 'env', 'args']);
const ALLOWED_SOURCE_KEYS = new Set(['npm', 'version']);

export function validateConfig(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('mcp-gateway config must be a JSON object');
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'servers') {
      throw new Error(`mcp-gateway config has unexpected property "${key}"`);
    }
  }
  if (!Array.isArray(raw.servers)) {
    throw new Error('mcp-gateway config must declare a "servers" array');
  }

  const seen = new Set();
  const servers = [];

  for (let i = 0; i < raw.servers.length; i++) {
    const s = raw.servers[i];
    const prefix = `servers[${i}]`;
    if (typeof s !== 'object' || s === null || Array.isArray(s)) {
      throw new Error(`${prefix} must be an object`);
    }
    for (const key of Object.keys(s)) {
      if (!ALLOWED_SERVER_KEYS.has(key)) {
        throw new Error(`${prefix} has unexpected property "${key}"`);
      }
    }
    if (typeof s.name !== 'string' || !SERVER_NAME_RE.test(s.name)) {
      throw new Error(`${prefix} has invalid server name "${s.name}"`);
    }
    if (seen.has(s.name)) {
      throw new Error(`${prefix} has duplicate server name "${s.name}"`);
    }
    seen.add(s.name);

    if (typeof s.source !== 'object' || s.source === null || Array.isArray(s.source)) {
      throw new Error(`${prefix} ("${s.name}") must declare a "source" object`);
    }
    for (const key of Object.keys(s.source)) {
      if (!ALLOWED_SOURCE_KEYS.has(key)) {
        throw new Error(`${prefix} ("${s.name}").source has unexpected property "${key}"`);
      }
    }
    if (typeof s.source.npm !== 'string' || !NPM_PKG_RE.test(s.source.npm)) {
      throw new Error(`${prefix} ("${s.name}") has invalid npm package name "${s.source.npm}"`);
    }
    if (typeof s.source.version !== 'string' || !EXACT_SEMVER_RE.test(s.source.version)) {
      throw new Error(`${prefix} ("${s.name}") version "${s.source.version}" must be an exact semver`);
    }

    const env = [];
    if (s.env !== undefined) {
      if (!Array.isArray(s.env)) {
        throw new Error(`${prefix} ("${s.name}").env must be an array of env var names`);
      }
      for (const name of s.env) {
        if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
          throw new Error(`${prefix} ("${s.name}") has invalid env var name "${name}"`);
        }
        env.push(name);
      }
    }

    const args = [];
    if (s.args !== undefined) {
      if (!Array.isArray(s.args) || !s.args.every((a) => typeof a === 'string')) {
        throw new Error(`${prefix} ("${s.name}").args must be an array of strings`);
      }
      args.push(...s.args);
    }

    servers.push({
      name: s.name,
      source: { npm: s.source.npm, version: s.source.version },
      env,
      args,
    });
  }

  return { servers };
}

export function loadConfig(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`cannot read mcp-gateway config ${filePath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in mcp-gateway config ${filePath}: ${err.message}`);
  }
  return validateConfig(parsed);
}

/** Resolve the executable bin file of an installed npm package, ensuring it stays inside pkgDir. */
export function resolveBinPath(pkgDir, pkgName) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  let bin = pkg.bin;
  if (typeof bin === 'object' && bin !== null) {
    const names = Object.keys(bin);
    const short = pkgName.split('/').pop();
    const pick = names.length === 1 ? names[0] : names.find((n) => n === short);
    if (!pick) {
      throw new Error(`package "${pkgName}" has several bins (${names.join(', ')}) and none is named "${short}"`);
    }
    bin = bin[pick];
  }
  if (typeof bin !== 'string' || !bin) {
    throw new Error(`package "${pkgName}" declares no "bin"; a stdio MCP server must be an executable package`);
  }
  const root = resolve(pkgDir);
  const resolved = resolve(root, bin);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error(`package "${pkgName}" bin "${bin}" escapes package directory`);
  }
  return resolved;
}
