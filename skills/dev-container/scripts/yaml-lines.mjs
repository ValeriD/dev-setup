// The one reader of YAML files here: compose files, pnpm-workspace.yaml and pnpm-lock.yaml. It is
// no YAML parser. It reads the block style those files are written in, line by line, and turns a
// line in any other style into a node named "?", so that a caller can tell it was not understood.

export const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Splits a line into its content and its comment. A `#` inside quotes or a word is content. */
function splitComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if ((c === '"' || c === "'") && /[\s:[,{-]/.test(line[i - 1] ?? ' ')) quote = c;
    else if (c === '#' && /\s/.test(line[i - 1] ?? ' ')) return [line.slice(0, i), line.slice(i)];
  }
  return [line, null];
}

/**
 * The lines of a YAML text as `{ path, value, line }`: a mapping entry has its keys as `path`, a
 * list item ends in "[]", a comment has the path ["#"], and a line not understood ends in "?".
 */
export function yamlNodes(text) {
  const nodes = [];
  const stack = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    const [content, comment] = splitComment(raw);
    const body = content.trim();
    if (body) {
      const indent = raw.match(/^ */)[0].length;
      const item = body.match(/^-(?:\s+(.*))?$/);
      const key = item ? null : body.match(/^("[^"]+"|'[^']+'|[^\s:'"][^:]*(?::[^\s:][^:]*)*):(?:\s+(.*))?$/);
      // A list item may sit at its key's own indent.
      while (stack.length && (item ? stack.at(-1).indent > indent : stack.at(-1).indent >= indent)) stack.pop();
      const parent = stack.map((s) => s.key);
      if (item) nodes.push({ path: [...parent, '[]'], value: unquote(item[1] ?? ''), line });
      else if (key) {
        stack.push({ indent, key: unquote(key[1]) });
        nodes.push({ path: [...parent, unquote(key[1])], value: unquote(key[2] ?? ''), line });
      } else nodes.push({ path: [...parent, '?'], value: body, line });
    }
    if (comment) nodes.push({ path: ['#'], value: comment.trim(), line });
  });
  return nodes;
}

const under = (path, parent) => path.length === parent.length + 1 && parent.every((key, i) => path[i] === key);

/** The value at exactly `path`, or undefined. */
export const yamlValue = (nodes, ...path) => nodes.find((n) => n.path.length === path.length && under(n.path, path.slice(0, -1)) && n.path.at(-1) === path.at(-1))?.value;

/** The mapping entries directly below `path`, as { key: value }. */
export const yamlMap = (nodes, ...path) => Object.fromEntries(nodes
  .filter((n) => under(n.path, path) && !['[]', '?'].includes(n.path.at(-1))).map((n) => [n.path.at(-1), n.value]));

/** The items of the list at `path`, block or inline. */
export function yamlList(nodes, ...path) {
  const inline = yamlValue(nodes, ...path)?.match(/^\[(.*)\]$/);
  if (inline) return inline[1].split(',').map(unquote).filter(Boolean);
  return nodes.filter((n) => under(n.path, path) && n.path.at(-1) === '[]').map((n) => n.value).filter(Boolean);
}
