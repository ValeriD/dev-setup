// Reading and checking Add-on Manifests, shared by the helper's subcommands. Read-only: nothing here writes a file.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseJsonc, printParseErrorCode } from 'jsonc-parser';
import { describeEntry, ManifestError, mergeLayers, secretDeclarers, validateManifest } from './addons/index.mjs';

/** Strict JSON (Add-on Manifests and Presets are plain JSON): { value } or { error }. */
export function readJson(file) {
  try {
    return { value: JSON.parse(readFileSync(file, 'utf8')) };
  } catch (err) {
    return { error: `not valid JSON: ${err.message}` };
  }
}

/** JSONC (devcontainer.json, VS Code settings): { value, errors }. */
export function readJsonc(file) {
  const errors = [];
  const value = parseJsonc(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true, disallowComments: false });
  return { value, errors: errors.map((e) => `${printParseErrorCode(e.error)} at offset ${e.offset}`) };
}

/** Default host env var carrying the repo-scoped GitHub PAT (injected by egress-proxy, never dev). */
export const PAT_ENV = 'DEV_SETUP_GITHUB_PAT';
/** Default host env var carrying the read-only PAT for private Agent Add-ons (image build only). */
export const ADDONS_PAT_ENV = 'DEV_SETUP_ADDONS_GITHUB_PAT';

/** A remoteEnv `${localEnv:NAME}` with no default: a default would be a value committed to the repository. */
export const LOCAL_ENV_REF = /^\$\{localEnv:([A-Za-z_][A-Za-z0-9_]*)\}$/;

const LAYER = 'layer';

/** Who needs a domain in a layer's top-level `egress`: the layer itself. */
export const TOP_LEVEL_EGRESS = 'top-level egress';

/** Extract `services.<service>.image` from a docker-compose YAML file without adding a YAML dependency. */
export function readComposeServiceImage(file, service) {
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  let inServices = false;
  let inTarget = false;
  let serviceIndent = -1;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent === 0) {
      inServices = /^services:\s*$/.test(line);
      inTarget = false;
      continue;
    }
    if (!inServices) continue;
    if (!inTarget) {
      const m = line.match(/^(\s+)([A-Za-z0-9_.-]+):\s*$/);
      if (m && m[2] === service) {
        inTarget = true;
        serviceIndent = m[1].length;
      }
      continue;
    }
    if (indent <= serviceIndent) {
      inTarget = false;
      continue;
    }
    const img = line.match(/^\s+image:\s*['"]?(\S+?)['"]?\s*$/);
    if (img) return img[1];
  }
  return undefined;
}

/** Return the compose file paths declared in devcontainer.json (`dockerComposeFile`). */
export function composeFiles(dcValue) {
  if (typeof dcValue?.dockerComposeFile === 'string') return [dcValue.dockerComposeFile];
  return Array.isArray(dcValue?.dockerComposeFile) ? dcValue.dockerComposeFile.filter((f) => typeof f === 'string') : [];
}

/** Extract the final `FROM <image>` reference from a Dockerfile (skipping `scratch`). */
export function readDockerfileFinalFrom(file) {
  if (!existsSync(file)) return undefined;
  let lastFrom;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = raw.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i);
    if (m && m[1].toLowerCase() !== 'scratch') lastFrom = m[1];
  }
  return lastFrom;
}

/** Resolve the dev container's image from devcontainer.json (`image` or `dockerComposeFile` + `service`, falling back to `.devcontainer/Dockerfile`). */
export function resolveDevcontainerImage(project, dcValue) {
  if (typeof dcValue?.image === 'string') return { image: dcValue.image, source: '.devcontainer/devcontainer.json' };
  const files = composeFiles(dcValue);
  if (files.length && typeof dcValue?.service === 'string') {
    for (const rel of files) {
      const img = readComposeServiceImage(join(project, '.devcontainer', rel), dcValue.service);
      if (img !== undefined) return { image: img, source: `.devcontainer/${rel}` };
    }
    const dockerfileImg = readDockerfileFinalFrom(join(project, '.devcontainer/Dockerfile'));
    if (dockerfileImg !== undefined) return { image: dockerfileImg, source: '.devcontainer/Dockerfile' };
    return { image: undefined, source: `.devcontainer/${files[0]}` };
  }
  return { image: undefined, source: '.devcontainer/devcontainer.json' };
}

/** A compose env substitution `${VAR}` or `${VAR:-}` with no literal default value. */
export const COMPOSE_ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-)?\}$/;

/** Extract `services.<service>.environment` key/value pairs from a docker-compose YAML file. */
export function readComposeServiceEnv(file, service) {
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  let inServices = false;
  let inTarget = false;
  let serviceIndent = -1;
  let inEnv = false;
  let envIndent = -1;
  // Services are the keys at this depth: a deeper "dev:" is a `depends_on` of another service.
  let childIndent = null;
  const env = {};
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent === 0) {
      inServices = /^services:\s*$/.test(line);
      inTarget = false;
      inEnv = false;
      childIndent = null;
      continue;
    }
    if (!inServices) continue;
    childIndent ??= indent;
    if (!inTarget) {
      const m = line.match(/^(\s+)([A-Za-z0-9_.-]+):\s*$/);
      if (m && m[2] === service && indent === childIndent) {
        inTarget = true;
        serviceIndent = m[1].length;
      }
      continue;
    }
    if (indent <= serviceIndent) {
      inTarget = false;
      inEnv = false;
      continue;
    }
    if (!inEnv) {
      const m = line.match(/^(\s+)environment:\s*$/);
      if (m) {
        inEnv = true;
        envIndent = m[1].length;
      }
      continue;
    }
    if (indent <= envIndent) {
      inEnv = false;
      continue;
    }
    const listItem = line.match(/^\s+-\s+([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (listItem) {
      env[listItem[1]] = listItem[2].trim().replace(/^['"]|['"]$/g, '');
      continue;
    }
    const kv = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/);
    if (kv) {
      env[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '');
    }
  }
  return Object.keys(env).length ? env : null;
}

/**
 * The one reader of a project's compose service environments: null when there is no readable
 * devcontainer.json or no compose file on disk, else `service => { NAME: expression }` with the
 * files merged in order, so the last file wins (Docker Compose semantics).
 */
function composeEnvReader(project) {
  const dcFile = join(project, '.devcontainer/devcontainer.json');
  if (!existsSync(dcFile)) return null;
  const { value, errors } = readJsonc(dcFile);
  if (errors.length) return null;
  const files = composeFiles(value).map((rel) => join(project, '.devcontainer', rel)).filter((f) => existsSync(f));
  if (!files.length) return null;
  return (service) => files.reduce((acc, f) => ({ ...acc, ...readComposeServiceEnv(f, service) }), {});
}

/** `services.<service>.environment` of the project's compose files, merged: { NAME: expression }. */
const composeServiceEnv = (project, service) => composeEnvReader(project)?.(service) ?? {};

/** The host variable a compose service's `environment` passes for `name` (e.g. `${VAR:-}`), or null. */
export function composeEnvName(project, service, name) {
  const val = composeServiceEnv(project, service)[name];
  return (typeof val === 'string' && val.match(COMPOSE_ENV_REF)?.[1]) || null;
}

/** Every `NAME: ${HOST:-}` line of a compose service's `environment`, as { name, hostEnv }. */
export function composeEnvPassed(project, service) {
  return Object.entries(composeServiceEnv(project, service)).flatMap(([name, val]) => {
    const ref = typeof val === 'string' ? val.match(COMPOSE_ENV_REF) : null;
    return ref ? [{ name, hostEnv: ref[1] }] : [];
  });
}

/** The host variable the project's compose files give the image build as the `git_pat` secret, or null. */
export function composeBuildPatEnv(project) {
  const dcFile = join(project, '.devcontainer/devcontainer.json');
  if (!existsSync(dcFile)) return null;
  const { value, errors } = readJsonc(dcFile);
  if (errors.length) return null;
  return composeFiles(value).map((rel) => join(project, '.devcontainer', rel)).filter((f) => existsSync(f))
    .map((f) => readFileSync(f, 'utf8').match(/^secrets:\n(?: {2,}.*\n)*? {2}git_pat:\n {4}environment: ([A-Za-z0-9_]+)$/m)?.[1])
    .reduce((found, name) => name ?? found, null);
}

/**
 * The compose label of a sidecar with a hash of the config file it mounts. Compose recreates a
 * service only when its definition changes, and a running container keeps the file it started with.
 */
export const CONFIG_HASH_LABEL = 'dev-setups.config';

/** The compose label of the `dev` service with a hash of what its container was created from. */
export const CREATED_FROM_LABEL = 'dev-setups.created-from';

export const sha256 = (text) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

/** The hash the project's compose file gives a new `dev` container as that label, or null. */
export function composeCreatedFrom(project) {
  const file = join(project, '.devcontainer/docker-compose.yml');
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8').match(/^ *dev-setups\.created-from: ["']?(sha256:[0-9a-f]{64})/m)?.[1] ?? null;
}

/** The generated files a `dev` container is created from; `devcontainer.json` `remoteEnv` is compared on its own. */
const CREATED_FROM_FILE = /^\.devcontainer\/(docker-compose\.yml|Dockerfile|addons\.resolved\.json|sidecar-[a-z0-9_-]+\.Dockerfile)$/;

/**
 * Hash of the manifest and of the generated files a `dev` container is created from. The compose
 * file counts without the label that carries this hash.
 * @param {object} manifest parsed `addons.json`; its formatting does not count
 * @param {Record<string, string|null>} files project-relative path -> text
 */
export function createdFromHash(manifest, files) {
  const label = new RegExp(`^ *${CREATED_FROM_LABEL.replace('.', '\\.')}: .*\n`, 'm');
  const from = Object.fromEntries(Object.entries(files)
    .filter(([file, text]) => text !== null && CREATED_FROM_FILE.test(file))
    .map(([file, text]) => [file, text.replace(label, '')]));
  return sha256(canon({ manifest, files: from }));
}

/** The compose label the `dev` service carries: a hash of the env expressions it and `egress-proxy` were created from. */
export const ENV_EXPRESSIONS_LABEL = 'dev-setups.env-expressions';

/**
 * Hash of the `${NAME:-}` expressions (never values) of the `dev` and `egress-proxy` environments:
 * the record `status` compares to see that a compose environment changed since creation.
 */
export function envExpressionsHash(dev, proxy) {
  const only = (env) => Object.fromEntries(Object.entries(env ?? {}).filter(([, v]) => typeof v === 'string' && v.includes('${')));
  return createHash('sha256').update(canon({ dev: only(dev), 'egress-proxy': only(proxy) })).digest('hex');
}

/** The same hash read back from the project's compose files, or null when there is no compose file to read. */
export function composeEnvExpressionsHash(project) {
  const read = composeEnvReader(project);
  return read ? envExpressionsHash(read('dev'), read('egress-proxy')) : null;
}

/** A project's devcontainer.json `remoteEnv` object, or null when it is missing or unreadable. */
export function readRemoteEnv(project) {
  const file = join(project, '.devcontainer/devcontainer.json');
  if (!existsSync(file)) return null;
  const { value, errors } = readJsonc(file);
  const env = errors.length ? null : value?.remoteEnv;
  return env && typeof env === 'object' && !Array.isArray(env) ? env : null;
}

/** The host variable a remoteEnv line `"<name>": "${localEnv:VAR}"` passes, or null. Never the value. */
export function localEnvName(remoteEnv, name) {
  const ref = typeof remoteEnv?.[name] === 'string' ? remoteEnv[name].match(LOCAL_ENV_REF) : null;
  return ref ? ref[1] : null;
}

/**
 * Where a declared Secret comes from in the project's files: its `remoteEnv` line, else the
 * compose service that already provides it. Names only, never a value.
 * @returns {{hostEnv: string|null, via?: 'egress-proxy'|'dev'}} `via` is the compose service, absent for
 *   `remoteEnv`; `hostEnv` null with a `via` is a fixed, non-secret value; null alone means nothing provides it
 */
export function secretSource(project, remoteEnv, name) {
  if (remoteEnv && Object.hasOwn(remoteEnv, name)) return { hostEnv: localEnvName(remoteEnv, name) };
  for (const via of ['egress-proxy', 'dev']) {
    if (Object.hasOwn(composeServiceEnv(project, via), name)) return { hostEnv: composeEnvName(project, via, name), via };
  }
  return { hostEnv: null };
}

/** Schema, Pinned Ref and kind x Agent rules, plus the installer's per-layer rules (unique skill names). */
export function manifestProblems(manifest) {
  const problems = validateManifest(manifest);
  if (problems.length) return problems;
  try {
    mergeLayers([{ label: LAYER, manifest }]);
  } catch (err) {
    if (!(err instanceof ManifestError)) throw err;
    return err.problems.map((p) => (p.startsWith(`${LAYER}: `) ? p.slice(LAYER.length + 2) : p));
  }
  return [];
}

/** A project's valid Extension Manifest: { file, manifest } or { error, problems? }. */
export function readProjectManifest(project) {
  const file = join(project, '.devcontainer/addons.json');
  if (!existsSync(file)) return { error: `${file} (Extension Manifest) is missing` };
  const { value: manifest, error } = readJson(file);
  if (error) return { error: `${file}: ${error}` };
  const problems = manifestProblems(manifest);
  if (problems.length) return { error: 'the Extension Manifest is invalid; fix it first', problems };
  return { file, manifest };
}

/** { presetName: number of `addons` and `kits` entries tagged with it } */
export function countTags({ addons, kits = [] }) {
  const tags = {};
  for (const e of [...addons, ...kits]) if (e.preset) tags[e.preset] = (tags[e.preset] ?? 0) + 1;
  return tags;
}

/**
 * Which entries list each domain in their own `egress`.
 * @param {{entry: object, index: number}[]} entries
 * @returns {Map<string, string[]>} domain -> the entries that need it
 */
export function egressNeededBy(entries) {
  const neededBy = new Map();
  for (const { entry, index } of entries) {
    for (const d of entry.egress ?? []) neededBy.set(d, [...new Set([...(neededBy.get(d) ?? []), describeEntry(entry, index)])]);
  }
  return neededBy;
}

/**
 * Who declares each Named Secret of a manifest: its MCP entries (stdio `env`, remote
 * `bearerTokenEnv`) and its top-level `secrets` ("container-wide"). A name may have both.
 * @returns {Map<string, string[]>} name -> declarers, in first-seen order
 */
export const secretsNeededBy = (manifest) => secretDeclarers(manifest.addons, manifest.secrets ?? [], describeEntry);

/** True when `host` is `domain` or one of its subdomains (an allowlist domain covers its subdomains). */
export const covers = (domain, host) => host === domain || host.endsWith(`.${domain}`);

/**
 * Every egress declaration of the given layers, in layer order: each entry's own `egress`
 * and the layer's top-level egress (what that layer itself needs).
 * @param {{layer: string, manifest: object}[]} layers
 * @returns {{domain: string, layer: string, neededBy: string}[]}
 */
export function egressDeclarations(layers) {
  return layers.flatMap(({ layer, manifest }) => [
    ...(manifest.addons ?? []).flatMap((e, i) => (e.egress ?? []).map((domain) => ({ domain, layer, neededBy: describeEntry(e, i) }))),
    ...(manifest.egress ?? []).map((domain) => ({ domain, layer, neededBy: TOP_LEVEL_EGRESS })),
  ]);
}

/** The declarations that allow `host`: the host itself or a parent domain of it. */
export const allowing = (declarations, host) => declarations.filter((d) => covers(d.domain, host));

/**
 * Per declared domain, in first-declared order: who declares it (layer and needer) and the
 * declarations of a parent domain that already allow it.
 * @returns {{domain: string, declaredBy: {layer: string, neededBy: string}[], coveredBy: {domain: string, layer: string, neededBy: string}[]}[]}
 */
export function egressCoverage(declarations) {
  const domains = [...new Set(declarations.map((d) => d.domain))];
  return domains.map((domain) => ({
    domain,
    declaredBy: declarations.filter((d) => d.domain === domain).map(({ layer, neededBy }) => ({ layer, neededBy })),
    coveredBy: allowing(declarations, domain).filter((d) => d.domain !== domain),
  }));
}

/**
 * Every Named Secret of the given layers, one row per layer that declares it.
 * @returns {{name: string, layer: string, neededBy: string[]}[]}
 */
export const secretDeclarations = (layers) =>
  layers.flatMap(({ layer, manifest }) => [...secretsNeededBy({ addons: [], ...manifest })].map(([name, neededBy]) => ({ name, layer, neededBy })));

/**
 * The Named Secrets that go with removing the entries at `indexes`: each removed MCP entry's
 * names, once, with what still declares each in the project manifest (a staying MCP entry, or
 * "container-wide" for the top-level `secrets`), then each Base or Variant layer in `imageLayers`
 * that declares it too, as "<layer>: <declarer>". `alsoGoing`: names that go for another
 * reason (a removed Kit's). Pure.
 * @param {{layer: string, manifest: object}[]} [imageLayers]
 * @param {string[]} [alsoGoing]
 * @returns {{name: string, stillDeclaredBy: string[]}[]}
 */
export function secretsGoing(manifest, indexes, imageLayers = [], alsoGoing = []) {
  const fromLayers = secretDeclarations(imageLayers);
  const removed = new Set(indexes);
  const staying = secretsNeededBy({ ...manifest, addons: manifest.addons.map((e, i) => (removed.has(i) ? { kind: 'removed' } : e)) });
  const going = secretsNeededBy({ addons: manifest.addons.map((e, i) => (removed.has(i) ? e : { kind: 'staying' })) });
  return [...new Set([...going.keys(), ...alsoGoing])].map((name) => ({
    name,
    stillDeclaredBy: [...(staying.get(name) ?? []), ...fromLayers.filter((d) => d.name === name).flatMap((d) => d.neededBy.map((by) => `${d.layer}: ${by}`))],
  }));
}

/** Canonical JSON (sorted keys), so equal entries compare equal whatever their key order. */
export function canon(v) {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** Canonical identity of an extension across Pinned Refs (same extension at any SHA/version). */
export function extensionIdentity(e) {
  const { sha, version, ...where } = e?.source ?? {};
  return canon([e?.kind ?? null, where, e?.url ?? null]);
}

/**
 * The egress that goes with removing the entries at `indexes`: each removed entry's own
 * domains, then those of the `goingLayers` (removed Kits), once, with what keeps each allowed
 * in the project layer (a staying entry's egress or the top-level egress, the project's own
 * needs, which removal never touches), then each declaration in the `otherLayers` (Base,
 * Toolchain, staying Kits) that allows it, as "<layer>: <needer>". Pure.
 * @param {{layer: string, manifest: object}[]} [otherLayers]
 * @param {{layer: string, manifest: object}[]} [goingLayers]
 * @returns {{domain: string, stillAllowedBy: string[]}[]}
 */
export function egressGoing(manifest, indexes, otherLayers = [], goingLayers = []) {
  const fromLayers = egressDeclarations(otherLayers);
  const removed = new Set(indexes);
  const staying = egressNeededBy(manifest.addons.flatMap((entry, index) => (removed.has(index) ? [] : [{ entry, index }])));
  const topLevel = manifest.egress ?? [];
  const own = [...new Set([...[...removed].flatMap((i) => manifest.addons[i].egress ?? []), ...egressDeclarations(goingLayers).map((d) => d.domain)])];
  return own.map((domain) => ({
    domain,
    stillAllowedBy: [
      ...new Set([...staying].filter(([d]) => covers(d, domain)).flatMap(([, by]) => by)),
      ...(topLevel.some((d) => covers(d, domain)) ? [TOP_LEVEL_EGRESS] : []),
      ...allowing(fromLayers, domain).map((d) => `${d.layer}: ${d.neededBy}`),
    ],
  }));
}
