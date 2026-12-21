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

/**
 * A fake `infisical` first on PATH plus a secrets.json binding to it, under `rigDir`.
 * It logs its arguments to `rec/infisical.args`, prints a marker to both streams on the
 * dry run (`-- true`, which must never reach helper output; `failDry` makes that run fail),
 * exports each name in FAKE_PROVIDER_SET (comma-separated) as `secretValue`, and runs everything
 * after `--` with FAKE_SECRET_MARKER=from-provider (a provider value wins over the host's).
 * `config: null` writes no secrets.json; `noInfisical` leaves the binary out.
 */
export function fakeInfisicalRig(rigDir, { set = [], failDry = false, noInfisical = false, config, secretValue = 'fake-secret-value' } = {}) {
  const bin = join(rigDir, 'bin');
  const rec = join(rigDir, 'rec');
  const xdg = join(rigDir, 'xdg');
  mkdirSync(bin, { recursive: true });
  mkdirSync(rec, { recursive: true });
  mkdirSync(join(xdg, 'dev-setups'), { recursive: true });
  if (config !== null) writeFileSync(join(xdg, 'dev-setups/secrets.json'), JSON.stringify(config ?? { version: 1, default: { provider: 'infisical', projectId: 'proj-1' } }));
  if (!noInfisical) {
    writeFileSync(join(bin, 'infisical'), `#!/bin/sh
[ "$1" = "--version" ] && exit 0
echo "$@" >> "${rec}/infisical.args"
while [ "$#" -gt 0 ]; do [ "$1" = "--" ] && { shift; break; }; shift; done
if [ "$1" = "true" ]; then
  echo "PROVIDER-OUTPUT-LEAK" ; echo "PROVIDER-OUTPUT-LEAK" >&2
  ${failDry ? 'exit 1' : ''}
fi
for n in $(echo "$FAKE_PROVIDER_SET" | tr ',' ' '); do export "$n=${secretValue}"; done
FAKE_SECRET_MARKER=from-provider exec "$@"
`, { mode: 0o755 });
  }
  return { bin, rec, xdg, env: { PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: xdg, FAKE_PROVIDER_SET: set.join(',') } };
}
