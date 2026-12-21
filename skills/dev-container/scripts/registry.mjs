// Registry digest resolution, keyless cosign signature + SLSA provenance
// verification, image label inspection, and image-relevant git-log diffing.
import { spawnSync } from 'node:child_process';
import { cosign, imagetools, pullCosignError, tail } from './docker.mjs';
import { requireToolchain } from './project.mjs';

export const DIGEST_REF = /@sha256:[0-9a-f]{64}$/;

/** The only accepted signer: keyless, from this repository's release workflow on main (.github/workflows/release.yml). */
export const SIGNER = {
  identityRegexp: '^https://github\\.com/(?i:valerid/dev-setup)/\\.github/workflows/release\\.yml@refs/heads/main$',
  issuer: 'https://token.actions.githubusercontent.com',
};

/** Image labels set by catalog/toolchains/<name>/Dockerfile. */
export const IMAGE_LABELS = {
  revision: 'org.opencontainers.image.revision',
  claudeCode: 'io.github.valerid.dev-setup.claude-code.version',
  codex: 'io.github.valerid.dev-setup.codex.version',
  pnpm: 'io.github.valerid.dev-setup.pnpm.version',
};

const SIGNER_ARGS = ['--certificate-identity-regexp', SIGNER.identityRegexp, '--certificate-oidc-issuer', SIGNER.issuer];

export function repositoryOf(ref) {
  const noDigest = ref.replace(/@.*$/, '');
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

/** The Toolchain image declared in catalog/toolchains/<name>/toolchain.json, or `ref`. */
export function variantSource(repo, toolchain, ref) {
  const t = requireToolchain(repo, toolchain);
  const source = ref ?? t.image;
  if (!source) throw new Error(`catalog/toolchains/${toolchain}/toolchain.json has no "image" field`);
  return source;
}

/** `{ digest, image }` for a tag or digest reference, read from the registry. */
export function resolveDigest(source) {
  const m = imagetools(source, '{{json .Manifest}}');
  if (m.error) return m;
  const digest = m.value.digest;
  if (!DIGEST_REF.test(`@${digest}`)) return { error: `unexpected manifest from ${source}` };
  return { digest, image: `${repositoryOf(source)}@${digest}` };
}

export function imageDigest([variant], { ref }, { repo }) {
  const source = variantSource(repo, variant, ref);
  const r = resolveDigest(source);
  if (r.error) return { doc: { ok: false, ref: source, error: r.error } };
  return {
    doc: {
      ok: true,
      ref: source,
      ...r,
      verified: false,
      note: 'Digest read from the registry, signature and provenance NOT verified. Only a digest from verify-image may be written to a project.',
    },
  };
}

/** Labels of a digest-pinned image (a single manifest, or linux/amd64 of an index). */
export function imageLabels(image) {
  const r = imagetools(image, '{{json .Image}}');
  if (r.error) return r;
  const config = r.value?.config ? r.value : r.value?.['linux/amd64'];
  if (!config) return { error: `${image} has no linux/amd64 image` };
  const labels = config.config?.Labels ?? {};
  const { revision, ...versionKeys } = IMAGE_LABELS;
  return {
    revision: labels[revision] || null,
    versions: Object.fromEntries(Object.entries(versionKeys).map(([name, key]) => [name, labels[key] || null])),
  };
}

/**
 * Resolve a tag or digest reference and verify its keyless cosign signature and
 * SLSA provenance attestation from this repository's release workflow on main.
 * Fails closed on any error.
 */
export function verifySignedImage(source) {
  const fail = (failed, error, extra = {}) => ({ ok: false, verified: false, ref: source, failed, error, ...extra });

  const resolved = resolveDigest(source);
  if (resolved.error) return fail('resolve', resolved.error);
  const { digest, image: digestImage } = resolved;
  const pullError = pullCosignError();
  if (pullError) return fail('cosign', pullError, { image: digestImage });

  const sig = cosign(['verify', digestImage, ...SIGNER_ARGS, '--output', 'json']);
  let payloads = [];
  try {
    payloads = JSON.parse(sig.out);
  } catch { /* no JSON: treated as no signature */ }
  if (sig.code !== 0 || !Array.isArray(payloads) || !payloads.length) {
    return fail('signature', `${digestImage} has no valid signature from this repository's release workflow`, { image: digestImage, detail: tail(sig.err, 5) });
  }
  if (!payloads.every((p) => p?.critical?.image?.['docker-manifest-digest'] === digest)) {
    return fail('signature', `the signature does not cover ${digest}`, { image: digestImage });
  }
  const prov = cosign(['verify-attestation', '--type', 'slsaprovenance1', digestImage, ...SIGNER_ARGS]);
  if (prov.code !== 0 || !prov.out.trim()) {
    return fail('provenance', `${digestImage} has no valid SLSA provenance attestation from this repository's release workflow`, { image: digestImage, detail: tail(prov.err, 5) });
  }

  // Preserve concrete non-:latest version tags (e.g. kits/claude:2.1.310@sha256:...) for readability.
  const noDigest = source.replace(/@.*$/, '');
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  const tag = colon > slash ? noDigest.slice(colon + 1) : '';
  const pinnedImage = tag && tag !== 'latest' ? `${noDigest}@${digest}` : digestImage;
  return { ok: true, verified: true, ref: source, image: pinnedImage, digest, signer: SIGNER };
}

/**
 * Fails closed: any resolve error, missing tool, missing or foreign signature,
 * or missing provenance is `ok: false`. There is deliberately no option to skip a check.
 */
export function verifyImage([variant], { ref, current }, { repo }) {
  const source = variantSource(repo, variant, ref);
  const v = verifySignedImage(source);
  if (!v.ok) return { doc: { ...v, variant } };
  const { digest, image } = v;

  const labels = imageLabels(image);
  if (labels.error) return { doc: { ok: false, verified: false, variant, ref: source, failed: 'labels', error: labels.error, image } };
  const doc = { ok: true, verified: true, variant, ref: source, image, digest, ...labels, signer: SIGNER };
  if (current) {
    const cur = DIGEST_REF.test(current) ? { image: current, digest: current.split('@').pop() } : resolveDigest(current);
    const curLabels = cur.error ? cur : imageLabels(cur.image);
    if (curLabels.error) return { doc: { ...doc, current: { image: current, error: curLabels.error }, changes: null } };
    doc.current = { image: cur.image, ...curLabels };
    doc.upToDate = cur.digest === digest;
    doc.changes = imageChanges(repo, variant, doc.current, labels);
  }
  return { doc };
}

/** Current paths an image of `toolchain` is built from (shown to users in `changes.logPaths`). */
const imagePaths = (toolchain) => ['core/base', 'catalog/kits', `catalog/toolchains/${toolchain}`];

/** Current plus pre-move paths so `git log` spans the catalog/core refactor. */
const imageLogPaths = (toolchain) => [
  ...imagePaths(toolchain),
  'base',
  'kits',
  'addons',
  `toolchains/${toolchain}`,
];

/** Agent/pnpm version changes and the image-relevant git log between two labelled images. */
export function imageChanges(repo, variant, from, to) {
  const versions = Object.keys(to.versions)
    .filter((k) => from.versions?.[k] !== to.versions[k])
    .map((name) => ({ name, from: from.versions?.[name] ?? null, to: to.versions[name] }));
  const changes = { versions, newer: null, log: null, logPaths: imagePaths(variant) };
  if (!from.revision || !to.revision) {
    changes.logNote = 'an image has no revision label (built before labels existed); no git log';
    return changes;
  }
  const missing = [from.revision, to.revision].filter((rev) =>
    spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${rev}^0`], { stdio: 'ignore' }).status !== 0);
  if (missing.length) {
    changes.logNote = `revision ${missing.join(', ')} is not in the dev-setups checkout at ${repo}; run \`git -C ${repo} fetch\` and verify again`;
    return changes;
  }
  // false: the "new" image is older than the current one (a rollback).
  changes.newer = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', from.revision, to.revision], { stdio: 'ignore' }).status === 0;
  const r = spawnSync('git', ['-C', repo, 'log', '--format=%h%x09%s', `${from.revision}..${to.revision}`, '--', ...imageLogPaths(variant)], { encoding: 'utf8' });
  changes.log = r.stdout.split('\n').filter(Boolean).map((l) => {
    const [sha, ...subject] = l.split('\t');
    return { sha, subject: subject.join('\t') };
  });
  return changes;
}
