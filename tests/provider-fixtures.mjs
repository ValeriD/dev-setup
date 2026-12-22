// Test-only helper: a fake Secret Provider CLI (`infisical`) rig for the host-side helper and status tests.
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * A fake `infisical` first on PATH plus a secrets.json binding to it, under `rigDir`.
 * It logs its arguments to `rec/infisical.args`, prints a marker to both streams on the
 * dry run (`-- true`, which must never reach helper output; `failDry` makes that run fail),
 * exports each name in FAKE_PROVIDER_SET (comma-separated) as `secretValue`, and runs everything
 * after `--` with FAKE_SECRET_MARKER=from-provider (a provider value wins over the host's).
 * `config: null` writes no secrets.json; `noInfisical` leaves the binary out and hides any real
 * `infisical` on the host PATH (see `pathWithout`).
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
  const hostPath = noInfisical ? pathWithout('infisical', join(rigDir, 'path')) : process.env.PATH;
  return { bin, rec, xdg, env: { PATH: `${bin}${delimiter}${hostPath}`, XDG_CONFIG_HOME: xdg, FAKE_PROVIDER_SET: set.join(',') } };
}

/**
 * The host PATH with `name` hidden: each directory that holds it is replaced by a mirror
 * under `mirrorRoot` that links every other entry, so the rest of that directory stays reachable.
 */
function pathWithout(name, mirrorRoot) {
  return (process.env.PATH ?? '').split(delimiter).map((d, i) => {
    if (!d || !existsSync(join(d, name))) return d;
    const mirror = join(mirrorRoot, String(i));
    mkdirSync(mirror, { recursive: true });
    for (const entry of readdirSync(d)) if (entry !== name) symlinkSync(join(d, entry), join(mirror, entry));
    return mirror;
  }).join(delimiter);
}
