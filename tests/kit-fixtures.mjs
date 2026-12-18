// Test-only helper: copies real repo catalog/kits/ into a temp directory with non-zero
// fixture digests so unit and offline smoke tests exercise strict fail-closed
// assembleProject() without any production relaxation flag.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    const raw = readFileSync(kitFile, 'utf8');
    writeFileSync(kitFile, raw.replaceAll('sha256:' + '0'.repeat(64), digest));
  }
  return dir;
}
