// The Base and Toolchain Add-on Layers a Consuming Project runs, read from the image its
// devcontainer.json pins: the image ships them as /opt/dev-setup/manifests/base.json and
// <toolchain>.json (catalog/toolchains/<name>/Dockerfile). Never from this checkout, which may differ
// from what the image was built from.
//
// The image is never run and never pulled: `docker create --pull never` makes a container
// that is never started, `docker cp` copies the folder out, and `docker rm -v` removes it.
// When the image is not in the local image store the layers are "unknown".
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateManifest } from './addons/index.mjs';
import { docker } from './docker.mjs';
import { readJson, readJsonc, resolveDevcontainerImage } from './manifests.mjs';

export const IMAGE_MANIFESTS = '/opt/dev-setup/manifests';
const BASE = 'Base';
const TOOLCHAIN = 'Toolchain';
export const PROJECT = 'Consuming Project';

/** The `image` a project's devcontainer.json (or its Compose dev service) names, or null when it cannot be read. */
export function pinnedImage(project) {
  const file = join(project, '.devcontainer/devcontainer.json');
  if (!existsSync(file)) return null;
  const { value, errors } = readJsonc(file);
  if (errors.length || !value || typeof value !== 'object') return null;
  const { image } = resolveDevcontainerImage(project, value);
  return typeof image === 'string' ? image : null;
}

/**
 * A project's three layers as far as they can be read: the Base and Toolchain layers of its
 * pinned image (when known), then its own manifest.
 * @returns {{image: ReturnType<typeof readImageLayers>, layers: {layer: string, variant?: string, manifest: object}[]}}
 */
export function projectLayers(project, manifest) {
  const image = readImageLayers(pinnedImage(project));
  return { image, layers: [...(image.known ? image.layers : []), { layer: PROJECT, manifest }] };
}

/**
 * The image's Base and Toolchain layers, Base first.
 * @returns {{known: true, image: string, layers: {layer: string, variant?: string, manifest: object}[]}
 *   | {known: false, image: string|null, reason: string}}
 */
export function readImageLayers(image) {
  const unknown = (reason) => ({ known: false, image: image ?? null, reason });
  if (typeof image !== 'string' || !image) return unknown('devcontainer.json names no image');
  if (docker(['image', 'inspect', image, '--format', '{{.Id}}']).code !== 0) {
    return unknown(`${image} is not in the local image store, and the helper does not pull it (it is there once the container has been started)`);
  }
  const created = docker(['create', '--pull', 'never', '--network', 'none', image, '/never-started']);
  if (created.code !== 0) return unknown(`cannot create a container from ${image} to read its layers: ${created.err}`);
  const out = mkdtempSync(join(tmpdir(), 'dc-image-layers-'));
  try {
    const cp = docker(['cp', `${created.out}:${IMAGE_MANIFESTS}`, out]);
    if (cp.code !== 0) return unknown(`${image} has no ${IMAGE_MANIFESTS} (an image not built from this catalogue, or from before it shipped its layers): ${cp.err}`);
    const dir = join(out, 'manifests');
    const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    if (!files.includes('base.json')) return unknown(`${image} has no ${IMAGE_MANIFESTS}/base.json`);
    const layers = [];
    for (const f of ['base.json', ...files.filter((x) => x !== 'base.json')]) {
      const { value, error } = readJson(join(dir, f));
      const problems = error ? [error] : validateManifest(value);
      if (problems.length) return unknown(`${IMAGE_MANIFESTS}/${f} in ${image} is not a valid Add-on Manifest: ${problems.join('; ')}`);
      layers.push(f === 'base.json' ? { layer: BASE, manifest: value } : { layer: TOOLCHAIN, toolchain: f.slice(0, -'.json'.length), manifest: value });
    }
    return { known: true, image, layers };
  } finally {
    docker(['rm', '-v', created.out]);
    rmSync(out, { recursive: true, force: true });
  }
}
