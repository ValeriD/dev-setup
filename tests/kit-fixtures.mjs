// Test-only helper: copies real repo catalog/kits/ into a temp directory and pins
// each Kit's `image` tag to a deterministic fixture digest so offline unit and
// smoke tests exercise strict fail-closed assembleProject() without GHCR/cosign.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
