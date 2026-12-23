// Test-only helper: copies real repo catalog/kits/ into a temp directory and pins
// each Kit's `image` tag to a deterministic fixture digest so offline unit and
// smoke tests exercise strict fail-closed assembleProject() without GHCR/cosign.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIXTURE_OVERLAY_DIGEST = `sha256:${'f'.repeat(64)}`;

export function makePinnedKitsDir(repo, digest = FIXTURE_OVERLAY_DIGEST) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-setup-pinned-kits-'));
  const srcKits = join(repo, 'catalog/kits');
  cpSync(srcKits, dir, { recursive: true });
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const kitFile = join(dir, entry.name, 'kit.json');
    if (!existsSync(kitFile)) continue;
    const parsed = JSON.parse(readFileSync(kitFile, 'utf8'));
    if (typeof parsed.image === 'string') {
      parsed.image = `${parsed.image.replace(/@sha256:[0-9a-f]{64}$/, '')}@${digest}`;
      writeFileSync(kitFile, `${JSON.stringify(parsed, null, 2)}\n`);
    }
  }
  return dir;
}

/** Add a Service Kit with a stdio MCP server, whose `env` comes from the Kit's devEnv, to a temp Kits dir. */
export function addMcpFixtureKit(kitsDir) {
  mkdirSync(join(kitsDir, 'fixture-mcp'));
  writeFileSync(
    join(kitsDir, 'fixture-mcp/kit.json'),
    JSON.stringify({
      name: 'fixture-mcp',
      type: 'service',
      version: '1.0.0',
      description: 'Test fixture: a sidecar with a stdio MCP server',
      sidecar: { service: 'fixture-mcp', image: 'example.com/fixture:1.0.0' },
      devEnv: { FIXTURE_URL: 'http://fixture-mcp:8000' },
      addons: [
        {
          kind: 'mcp',
          name: 'fixture',
          agents: ['claude', 'codex'],
          source: { npm: 'fixture-mcp-server', version: '1.0.0' },
          env: ['FIXTURE_URL'],
        },
      ],
    }),
  );
  return kitsDir;
}

/**
 * Give the `cloudflare` Kit of a temp Kits dir a stdio MCP server that reads its Secret, which
 * the shipped Kit has none of: a CLI Kit whose Secret both an MCP server and the proxy declare.
 */
export function addCloudflareMcpFixture(kitsDir) {
  const file = join(kitsDir, 'cloudflare/kit.json');
  const kit = JSON.parse(readFileSync(file, 'utf8'));
  kit.addons = [{
    kind: 'mcp',
    name: 'cloudflare',
    agents: ['claude', 'codex'],
    source: { npm: 'fixture-cloudflare-mcp', version: '1.0.0' },
    env: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_API_BASE_URL'],
  }];
  writeFileSync(file, `${JSON.stringify(kit, null, 2)}\n`);
  return kitsDir;
}
