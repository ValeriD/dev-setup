// Compares two versions of a generated file, for `migrate`: which places and names differ, and
// never a value. A file is a list of { path, value, line } nodes (yaml-lines.mjs for YAML).
import { schema } from './addons/index.mjs';
import { canon, CONFIG_HASH_LABEL, CREATED_FROM_LABEL, ENV_EXPRESSIONS_LABEL } from './manifests.mjs';

// ---------- Reading files as { path, value, line } nodes ----------

/** A parsed JSON value as nodes. An object in an array is known by its name, id or source. */
export function jsonNodes(value, path = []) {
  if (Array.isArray(value)) {
    if (!value.length) return [{ path, value: '[]' }];
    return value.flatMap((v) => (v && typeof v === 'object' ? jsonNodes(v, [...path, `[${v.name ?? v.id ?? '?'}]`]) : [{ path: [...path, '[]'], value: String(v) }]));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    return entries.length ? entries.flatMap(([k, v]) => jsonNodes(v, [...path, k])) : [{ path, value: '{}' }];
  }
  return [{ path, value: String(value) }];
}

const dockerfileNodes = (text) => text.split(/\r?\n/).flatMap((raw, i) => (raw.trim() ? [{ path: ['[]'], value: raw.trim(), line: i + 1 }] : []));

// ---------- Comparing them ----------

/** The part of a list item that is a name, where the list is one of names; null for anything else. */
export function itemName(list, value) {
  if (list === 'environment') return value.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)?.[1] ?? null;
  if (list === 'volumes') return value.match(/^[^:]+:(\/[A-Za-z0-9_./-]+)(?::[a-z,]+)?$/)?.[1] ?? null;
  if (['networks', 'cap_add', 'cap_drop', 'secrets', 'depends_on'].includes(list)) return /^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(value) ? value : null;
  if (list === 'allowDomains') return new RegExp(schema.definitions.domain.pattern).test(value) ? value : null;
  if (list === 'extensions') return /^[A-Za-z0-9-]+\.[A-Za-z0-9-]+$/.test(value) ? value : null;
  return null;
}

/** A path as text. A key that cannot be a plain name (it holds spaces or `=`) may be a value, so it is not shown. */
const label = (path) => path.map((key) => (/^[^\s=]{1,100}$/.test(key) ? key : '…')).join('.').replace(/\.\[/g, '[');

/**
 * Compose nodes without the labels that record file hashes, which the old assembler did not
 * write, and without a `labels:` key that holds only such a label.
 */
export function withoutHashLabels(nodes) {
  const hash = ({ path }) => path.includes('labels') && [CONFIG_HASH_LABEL, CREATED_FROM_LABEL].includes(path.at(-1));
  const kept = nodes.filter((n) => !hash(n));
  return kept.filter(({ path }) => path.at(-1) !== 'labels'
    || kept.some((n) => n.path.length > path.length && canon(n.path.slice(0, path.length)) === canon(path))
    || !nodes.some((n) => hash(n) && canon(n.path.slice(0, path.length)) === canon(path)));
}

/**
 * Where `have` differs from `want`: `added` and `changed` nodes that a regeneration drops, and
 * `removed` ones it puts back. Places and names, never a value. `whole`: name an unknown
 * subtree once, by its root.
 */
export function compareNodes(file, want, have, { whole = false } = {}) {
  const index = (nodes) => {
    const by = new Map();
    for (const { path, value } of nodes) {
      for (let i = 1; i < path.length; i++) by.set(canon(path.slice(0, i)), by.get(canon(path.slice(0, i))) ?? new Set());
      by.set(canon(path), (by.get(canon(path)) ?? new Set()).add(value));
    }
    return by;
  };
  const oneSided = (nodes, other, was) => {
    const seen = new Set();
    return nodes.flatMap(({ path, value, line }) => {
      if (path.at(-1) === ENV_EXPRESSIONS_LABEL || path.slice(0, -1).includes('[]')) return []; // derived; or named by its list item
      const list = path.at(-1) === '[]';
      const values = other.get(canon(path));
      if (values?.has(value)) return [];
      let at = path;
      if (!values) {
        const known = path.findIndex((_, i) => !other.has(canon(path.slice(0, i + 1))));
        if (whole) at = path.slice(0, known + 1);
      }
      const isItem = ['[]', '?'].includes(at.at(-1));
      if (!isItem) {
        if (seen.has(canon(at))) return [];
        seen.add(canon(at));
      }
      const name = isItem ? itemName(at.at(-2), value) : null;
      const what = path[0] === '#' ? 'comment' : at.at(-1) === '?' ? `${label(at.slice(0, -1)) || 'top level'} (not understood)` : label(at);
      return [{ file, at: what, ...(name ? { name } : {}), ...(line && was !== 'removed' ? { line } : {}), was: values && !list && path[0] !== '#' ? 'changed' : was }];
    });
  };
  const [wanted, found] = [index(want), index(have)];
  const lost = oneSided(have, wanted, 'added');
  const back = oneSided(want, found, 'removed').filter((d) => d.was === 'removed' && d.at !== 'comment');
  return [...lost, ...back];
}

/** The Dockerfile by lines: each one `assemble` would not have written, by its instruction. */
export function compareDockerfile(file, want, have) {
  // The line that reports an absent token is newer than the old files.
  const nodes = (text) => dockerfileNodes(text).filter(({ value }) => !value.includes('/run/secrets/git_pat ||'));
  const word = (value) => (value.startsWith('#') ? 'comment' : value.match(/^[A-Z]+(?=\s)/)?.[0] ?? 'continued line');
  const [wanted, found] = [nodes(want), nodes(have)];
  const missingFrom = (nodes, other) => {
    const left = other.map((n) => n.value);
    return nodes.filter(({ value }) => {
      const i = left.indexOf(value);
      if (i >= 0) left.splice(i, 1);
      return i < 0;
    });
  };
  return [
    ...missingFrom(found, wanted).map(({ value, line }) => ({ file, at: word(value), line, was: 'added' })),
    ...missingFrom(wanted, found).map(({ value }) => ({ file, at: word(value), was: 'removed' })),
  ];
}
