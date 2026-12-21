// Tier 1 generic contract tests for every Kit discovered under catalog/kits/.
// Uses listKits(REPO) so newly added Kits are validated automatically in CI
// without hardcoding Kit names or brittle literal version strings. Zero Docker.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assembleProject, listKits, loadKit } from '../skills/dev-container/scripts/assembler.mjs';
import { makePinnedKitsDir } from './kit-fixtures.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const DEV_IMAGE = `ghcr.io/valerid/dev-setup/node@sha256:${'a'.repeat(64)}`;
const PROXY_IMAGE = `ghcr.io/valerid/dev-setup/egress-proxy@sha256:${'b'.repeat(64)}`;
const GATEWAY_IMAGE = `ghcr.io/valerid/dev-setup/mcp-gateway@sha256:${'c'.repeat(64)}`;
const ADDON_BUILDER_IMAGE = `ghcr.io/valerid/dev-setup/addon-builder@sha256:${'d'.repeat(64)}`;

function sampleParamsFor(kit) {
  const params = {};
  for (const [key, spec] of Object.entries(kit.params ?? {})) {
    if (spec.default !== undefined) continue;
    params[`${kit.name}.${key}`] = '1.0.0';
  }
  return params;
}

test('every Kit in catalog/kits/ satisfies schema, semver, Dockerfile, and assembleProject invariants', () => {
  const kitNames = listKits(REPO);
  assert.ok(kitNames.length > 0, 'expected at least one Kit under catalog/kits/');

  const pinnedKits = makePinnedKitsDir(REPO);
  const baseEgress = new Set(JSON.parse(readFileSync(join(REPO, 'core/base/addons.json'), 'utf8')).egress ?? []);
  try {
    for (const name of kitNames) {
      const kit = loadKit(REPO, name);
      assert.equal(kit.name, name, `catalog/kits/${name}/kit.json name must match directory`);
      assert.match(kit.version, EXACT_SEMVER, `kit "${name}" version must be exact semver`);

      const dockerfilePath = join(REPO, 'catalog/kits', name, 'Dockerfile');
      const hasDockerfile = existsSync(dockerfilePath);
      const hasImage = typeof kit.image === 'string';
      assert.equal(
        hasDockerfile,
        hasImage,
        `kit "${name}": Dockerfile presence (${hasDockerfile}) must match kit.json "image" (${hasImage})`,
      );

      if (hasDockerfile) {
        const df = readFileSync(dockerfilePath, 'utf8');
        assert.match(df, /^FROM scratch$/m, `kit "${name}" Dockerfile must end with FROM scratch`);
        assert.ok(
          df.includes(`ARG VERSION=${kit.version}`),
          `kit "${name}" Dockerfile must declare ARG VERSION=${kit.version} matching kit.json`,
        );
        assert.match(df, /chmod a-s/, `kit "${name}" Dockerfile must strip setuid/setgid bits`);
      }

      const toolchain = kit.requiresToolchain?.[0] ?? 'node';
      if (!existsSync(join(REPO, 'catalog/toolchains', toolchain, 'toolchain.json'))) {
        continue;
      }
      const toolchainEgress = new Set(
        JSON.parse(readFileSync(join(REPO, 'catalog/toolchains', toolchain, 'addons.json'), 'utf8')).egress ?? [],
      );

      const proj = mkdtempSync(join(tmpdir(), `dev-setup-kit-contract-${name}-`));
      try {
        const res = assembleProject({
          repo: REPO,
          kitsDir: pinnedKits,
          toolchain,
          projectDir: proj,
          image: DEV_IMAGE,
          egressProxyImage: PROXY_IMAGE,
          mcpGatewayImage: GATEWAY_IMAGE,
          addonBuilderImage: ADDON_BUILDER_IMAGE,
          githubRepo: 'ValeriD/demo-app',
          kits: [name],
          params: sampleParamsFor(kit),
        });
        assert.equal(res.ok, true, `kit "${name}" failed assembleProject`);

        const compose = readFileSync(join(proj, '.devcontainer/docker-compose.yml'), 'utf8');
        const dockerfile = readFileSync(join(proj, '.devcontainer/Dockerfile'), 'utf8');
        const proxyCfg = JSON.parse(readFileSync(join(proj, '.devcontainer/egress-proxy.json'), 'utf8'));

        if (hasImage) {
          assert.ok(
            dockerfile.includes(`COPY --from=ghcr.io/valerid/dev-setup/kits/${name}:${kit.version}@sha256:`),
            `kit "${name}" Kit Image must be layered into .devcontainer/Dockerfile`,
          );
        }

        const explicitKitEgress = new Set(kit.egress ?? []);
        for (const secret of kit.secrets ?? []) {
          assert.ok(
            proxyCfg.injectRoutes.some((r) => r.id === secret.routeId && r.upstream === secret.upstream),
            `kit "${name}" secret "${secret.name}" must register injectRoute "${secret.routeId}"`,
          );
          assert.ok(
            compose.includes(`${secret.name}: proxy-managed`),
            `kit "${name}" secret "${secret.name}" must be proxy-managed in dev (INV-3)`,
          );
          const upstreamHost = new URL(secret.upstream).hostname;
          if (!explicitKitEgress.has(upstreamHost) && !baseEgress.has(upstreamHost) && !toolchainEgress.has(upstreamHost)) {
            assert.ok(
              !proxyCfg.allowDomains.includes(upstreamHost),
              `kit "${name}" secret upstream "${upstreamHost}" must not auto-widen allowDomains`,
            );
          }
        }

        if (kit.sidecar) {
          assert.match(compose, new RegExp(`^  ${kit.sidecar.service}:\\s*$`, 'm'), `kit "${name}" sidecar must appear in Compose`);
          assert.doesNotMatch(compose, /docker\.sock/, `kit "${name}" must never mount docker.sock (INV-6)`);
        }
      } finally {
        rmSync(proj, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(pinnedKits, { recursive: true, force: true });
  }
});
