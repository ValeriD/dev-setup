// Validation, Pinned Ref, kind x Agent, layer merge, skill rendering, and
// Named Secrets unit tests against local bare-git fixtures. No network, no Docker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as lib from '../extensions/index.mjs';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url));
const POLICY = join(REPO, 'kits/claude/managed-settings.json');
const CODEX_BASE = join(REPO, 'kits/codex/config.toml');
const SCHEMA = fileURLToPath(new URL('../extensions/extensions.schema.json', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'extensions-validate-'));
const gitBase = join(root, 'git');
let sha;
let shaOld;

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

before(() => {
  const work = join(root, 'work');
  mkdirSync(join(work, 'skills/lint'), { recursive: true });
  mkdirSync(join(work, 'skills/fmt/refs'), { recursive: true });
  writeFileSync(join(work, 'skills/lint/SKILL.md'), '---\nname: lint\ndescription: lints\n---\nv1\n');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'one');
  shaOld = git(work, 'rev-parse', 'HEAD');
  writeFileSync(join(work, 'skills/lint/SKILL.md'), '---\nname: lint\ndescription: lints\n---\nv2\n');
  writeFileSync(join(work, 'skills/fmt/SKILL.md'), '---\nname: fmt\ndescription: formats\n---\n');
  writeFileSync(join(work, 'skills/fmt/refs/a.txt'), 'ref\n');
  writeFileSync(join(work, 'skills/fmt/run.sh'), '#!/bin/sh\necho SHOULD-NOT-RUN > "$MARKER"\n', { mode: 0o755 });
  mkdirSync(join(work, 'skills/nomd'));
  writeFileSync(join(work, 'skills/nomd/x.txt'), 'x');
  mkdirSync(join(work, 'skills/link'));
  writeFileSync(join(work, 'skills/link/SKILL.md'), 'x');
  symlinkSync('/etc/passwd', join(work, 'skills/link/passwd'));
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'two');
  sha = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', 'v1.0');
  mkdirSync(join(gitBase, 'acme'), { recursive: true });
  git(root, 'clone', '-q', '--bare', work, join(gitBase, 'acme/skills.git'));
});
after(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function render(...manifests) {
  const d = join(root, `run${n++}`);
  mkdirSync(d);
  const files = manifests.map((m, i) => {
    const f = join(d, `m${i}.json`);
    writeFileSync(f, typeof m === 'string' ? m : JSON.stringify(m));
    return f;
  });
  const outDir = join(d, 'out');
  const dirs = {
    claude: join(outDir, 'etc/claude-code/.claude/skills'),
    codex: join(outDir, 'etc/codex/skills'),
    marker: join(d, 'marker'),
  };
  try {
    const problems = [];
    const layers = [];
    for (const f of files) {
      try {
        layers.push({ label: f, manifest: lib.loadManifest(f) });
      } catch (err) {
        if (!(err instanceof lib.ManifestError)) throw err;
        problems.push(...err.problems);
      }
    }
    if (problems.length) throw new lib.ManifestError(problems);
    const merged = lib.mergeLayers(layers);
    const res = lib.renderBuildExtensions({
      input: { agents: ['claude', 'codex'], extensions: merged.extensions.map(({ layer: _l, ...e }) => e) },
      inputLabel: files[0] ?? 'layer.json',
      kitsEtcDir: join(REPO, 'kits'),
      outDir,
      gitBase,
    });
    const secretsText = lib.renderSecretsList(lib.secretDeclarers(merged.extensions, merged.secrets));
    return { ok: true, res, merged, secretsText, dirs, outDir };
  } catch (err) {
    if (err instanceof lib.ManifestError) return { ok: false, err: err.message, dirs, outDir };
    throw err;
  }
}

const skill = (extra = {}, path = 'skills/lint', s = sha) => ({
  kind: 'skill', agents: ['claude', 'codex'], source: { github: 'acme/skills', path, sha: s }, ...extra,
});
const manifest = (...extensions) => ({ extensions });

test('a skill for both Agents lands in both skill directories, copied verbatim, and nothing is executed', () => {
  const r = render(manifest(skill(), skill({}, 'skills/fmt')));
  assert.equal(r.ok, true, r.err);
  for (const agent of ['claude', 'codex']) {
    assert.match(readFileSync(join(r.dirs[agent], 'lint/SKILL.md'), 'utf8'), /v2/);
    assert.equal(readFileSync(join(r.dirs[agent], 'fmt/refs/a.txt'), 'utf8'), 'ref\n');
    assert.ok(!existsSync(join(r.dirs[agent], 'lint/.git')));
  }
  assert.ok(!existsSync(r.dirs.marker), 'fetched scripts must never run');
});

test('the Pinned Ref decides the content: an older SHA installs the older content', () => {
  const r = render(manifest(skill({}, 'skills/lint', shaOld)));
  assert.equal(r.ok, true, r.err);
  assert.match(readFileSync(join(r.dirs.claude, 'lint/SKILL.md'), 'utf8'), /v1/);
});

test('an entry for one Agent only is installed for that Agent only', () => {
  const r = render(manifest(skill({ agents: ['codex'] })));
  assert.equal(r.ok, true, r.err);
  assert.ok(existsSync(join(r.dirs.codex, 'lint')));
  assert.ok(!existsSync(join(r.dirs.claude, 'lint')));
});

test('name overrides the directory name', () => {
  const r = render(manifest(skill({ name: 'linter' })));
  assert.equal(r.ok, true, r.err);
  assert.ok(existsSync(join(r.dirs.claude, 'linter/SKILL.md')));
});

test('a Preset tag and a description are accepted and do not change what is installed', () => {
  const r = render({ description: 'Linting.', extensions: [skill({ preset: 'web-app' })] });
  assert.equal(r.ok, true, r.err);
  assert.ok(existsSync(join(r.dirs.claude, 'lint/SKILL.md')));
});

const rejected = [
  ['a branch', { ...skill(), source: { github: 'acme/skills', path: 'skills/lint', ref: 'main' } }, /floating ref "ref"/],
  ['a branch in the sha field', skill({}, 'skills/lint', 'main'), /"main" is not a full 40-character commit SHA/],
  ['a tag in the sha field', skill({}, 'skills/lint', 'v1.0'), /"v1.0" is not a full 40-character commit SHA/],
  ['a tag key', { ...skill(), source: { github: 'acme/skills', path: 'skills/lint', tag: 'v1.0' } }, /floating ref "tag"/],
  ['a short sha', skill({}, 'skills/lint', 'abc1234'), /not a full 40-character commit SHA/],
  ['an uppercase sha', skill({}, 'skills/lint', 'A'.repeat(40)), /not a full 40-character commit SHA/],
  ['no ref', { ...skill(), source: { github: 'acme/skills', path: 'skills/lint' } }, /missing Pinned Ref/],
  ['codex plugin', { kind: 'plugin', agents: ['codex'], source: { github: 'acme/skills', path: 'p', sha: 'a'.repeat(40) } }, /kind "plugin" is not supported for codex/],
  ['plugin for both Agents', { kind: 'plugin', agents: ['claude', 'codex'], source: { github: 'acme/skills', path: 'p', sha: 'a'.repeat(40) } }, /kind "plugin" is not supported for codex/],
  ['codex hook', { kind: 'hook', agents: ['codex'], event: 'PostToolUse', source: { github: 'acme/skills', path: 'h.sh', sha: 'a'.repeat(40) } }, /kind "hook" is not supported for codex/],
  ['an npm range', { kind: 'mcp', agents: ['claude'], name: 'gh', source: { npm: '@s/x', version: '^1.2.3' } }, /not an exact version/],
  ['an npm dist-tag', { kind: 'mcp', agents: ['claude'], name: 'gh', source: { npm: '@s/x', version: 'latest' } }, /not an exact version/],
  ['an npm package without a version', { kind: 'mcp', agents: ['claude'], name: 'gh', source: { npm: '@s/x' } }, /missing Pinned Ref/],
  ['an unknown kind', { kind: 'widget', agents: ['claude'], source: {} }, /unknown kind "widget"/],
  ['an unknown agent', skill({ agents: ['gemini'] }), /agents\/0 must be equal to one of the allowed values/],
  ['no agents', skill({ agents: [] }), /agents must NOT have fewer than 1 items/],
  ['an unknown property', skill({ extra: 1 }), /must NOT have additional properties \("extra"\)/],
  ['a path that escapes', skill({}, '../etc'), /source\/path must match pattern/],
  ['an absolute path', skill({}, '/etc'), /source\/path must match pattern/],
  ['a Preset tag that is not a Preset name', skill({ preset: 'Web App' }), /preset must match pattern/],
  ['a remote MCP without egress', { kind: 'mcp-remote', agents: ['claude'], name: 'r', url: 'https://x.example.com' }, /must have required property 'egress'/],
];
for (const [what, entry, message] of rejected) {
  test(`rejects ${what}, naming the entry`, () => {
    const r = render(manifest(skill({ name: 'ok' }), entry));
    assert.equal(r.ok, false);
    assert.match(r.err, message);
    assert.match(r.err, /extensions\[1\] \(/, 'the error must name the entry by index');
    assert.doesNotMatch(r.err, /extensions\[0\]/, 'a valid entry is not blamed');
    assert.ok(!existsSync(join(r.dirs.claude, 'ok')), 'nothing is installed when validation fails');
    assert.ok(!existsSync(r.dirs.egress), 'no egress config is written when validation fails');
  });
}

test('the error names the entry by kind and source', () => {
  const r = render(manifest(skill({}, 'skills/lint', 'main')));
  assert.match(r.err, /extensions\[0\] \(skill "acme\/skills\/skills\/lint"\)/);
});

test('accepts optional "private": true on git-backed entries and rejects it on non-git entries', () => {
  const gitBacked = {
    extensions: [
      skill({ private: true }),
      { kind: 'plugin', agents: ['claude'], private: true, source: { github: 'acme/skills', path: 'p', sha: 'a'.repeat(40) } },
      { kind: 'hook', agents: ['claude'], event: 'PostToolUse', private: true, source: { github: 'acme/skills', path: 'h.sh', sha: 'a'.repeat(40) } },
    ],
  };
  assert.deepEqual(lib.validateManifest(gitBacked), []);

  const mcpPrivate = lib.validateManifest({
    extensions: [{ kind: 'mcp', agents: ['claude'], name: 'x', private: true, source: { npm: '@acme/x', version: '1.0.0' } }],
  });
  assert.ok(mcpPrivate.some((p) => /additional properties.*"private"/i.test(p)), mcpPrivate.join('\n'));
});

test('every problem is reported, from every layer file', () => {
  const r = render(manifest(skill({}, 'skills/lint', 'main')), manifest(skill({}, 'skills/lint', 'v1.0')));
  assert.equal(r.ok, false);
  assert.equal(r.err.trim().split('\n').length, 2);
  assert.match(r.err, /m0\.json: extensions\[0\]/);
  assert.match(r.err, /m1\.json: extensions\[0\]/);
});

test('malformed JSON and a missing "extensions" array fail with the file named', () => {
  let r = render('{ nope');
  assert.equal(r.ok, false);
  assert.match(r.err, /m0\.json: cannot read manifest/);
  r = render({});
  assert.equal(r.ok, false);
  assert.match(r.err, /must have required property 'extensions'/);
});

test('a SHA the server does not have fails naming the entry', () => {
  const r = render(manifest(skill({}, 'skills/lint', 'e'.repeat(40))));
  assert.equal(r.ok, false);
  assert.match(r.err, /extensions\[0\] \(skill .*cannot fetch e{40}/);
});

test('a missing repo, missing path, missing SKILL.md and symlinked content fail naming the entry', () => {
  let r = render(manifest({ ...skill(), source: { github: 'acme/nope', path: 'x', sha } }));
  assert.match(r.err, /extensions\[0\] \(skill "acme\/nope\/x"\): cannot fetch/);
  r = render(manifest(skill({}, 'skills/absent')));
  assert.match(r.err, /path "skills\/absent" does not exist/);
  r = render(manifest(skill({}, 'skills/nomd')));
  assert.match(r.err, /no SKILL\.md/);
  r = render(manifest(skill({}, 'skills/link')));
  assert.match(r.err, /symlinks and special files are not allowed/);
});

test('two skills with the same name are rejected, within and across layers', () => {
  let r = render(manifest(skill(), skill()));
  assert.equal(r.ok, false);
  assert.match(r.err, /skill name "lint" is already declared/);
  r = render(manifest(skill()), manifest(skill()));
  assert.equal(r.ok, false);
  assert.match(r.err, /m1\.json: extensions\[0\].*already declared by .*m0\.json extensions\[0\]/);
});

test('layers are unioned and egress domains are assembled from them in order, deduplicated', () => {
  const base = { extensions: [], egress: ['registry.npmjs.org', 'github.com'] };
  const variant = { extensions: [skill()], egress: ['github.com', 'example.org'] };
  const r = render(base, variant);
  assert.equal(r.ok, true, r.err);
  assert.deepEqual(r.merged.egress, ['registry.npmjs.org', 'github.com', 'example.org']);
  assert.ok(existsSync(join(r.dirs.claude, 'lint')));
});

test('egress domains must be plain hostnames only', () => {
  const r = render({ extensions: [], egress: ['Bad_Domain.example'] });
  assert.equal(r.ok, false);
  assert.match(r.err, /manifest\/egress\/0 must match pattern/);
});

test('the library entry point exports the core functions and schema', () => {
  for (const f of ['validateManifest', 'checkPinnedRef', 'checkKindAgent', 'fetchBySha', 'renderBuildExtensions', 'mergeLayers']) {
    assert.equal(typeof lib[f], 'function', f);
  }
  assert.deepEqual(lib.CAPABILITIES.plugin, ['claude']);
  assert.equal(lib.checkPinnedRef({ github: 'a/b', path: '.', sha: 'main' }) !== null, true);
  assert.equal(lib.checkPinnedRef({ github: 'a/b', path: '.', sha }), null);
  const { dir, cleanup } = lib.fetchBySha(lib.repoUrl('acme/skills', gitBase), sha);
  assert.ok(existsSync(join(dir, 'skills/lint/SKILL.md')));
  cleanup();
  const s = JSON.parse(readFileSync(SCHEMA, 'utf8'));
  assert.equal(s.$id, lib.schema.$id);
});

// ---------- Container-wide Named Secrets ----------

const remote = (name, token) => ({ kind: 'mcp-remote', agents: ['claude', 'codex'], name, url: `https://${name}.example.com/mcp`, egress: [`${name}.example.com`], bearerTokenEnv: token });

test('top-level secrets are listed without any MCP server, and no MCP config is written', () => {
  const b = render({ extensions: [], secrets: ['BASE_WIDE'] }, { extensions: [skill()], secrets: ['VARIANT_WIDE', 'BASE_WIDE'] });
  assert.equal(b.ok, true, b.err);
  assert.equal(b.secretsText, 'BASE_WIDE\tcontainer-wide\nVARIANT_WIDE\tcontainer-wide\n');
  assert.ok(!existsSync(join(b.outDir, 'etc/claude-code/managed-mcp.json')), 'no MCP, no exclusive MCP config');

  const none = render({ extensions: [] });
  assert.equal(none.ok, true, none.err);
  assert.equal(none.secretsText, '');
});

test('a name an MCP server and the top level both declare is listed once with both declarers', () => {
  const r = render({ extensions: [remote('docs', 'DOCS_TOKEN')] }, { extensions: [], secrets: ['DOCS_TOKEN', 'OTHER'] });
  assert.equal(r.ok, true, r.err);
  assert.equal(r.secretsText, 'DOCS_TOKEN\tMCP server "docs", container-wide\nOTHER\tcontainer-wide\n');
});

test('a top-level secret must be an env var name, once', () => {
  const r = render({ extensions: [], secrets: ['lower-case'] });
  assert.equal(r.ok, false);
  assert.match(r.err, /manifest\/secrets\/0 must match pattern/);
  const dup = render({ extensions: [], secrets: ['A', 'A'] });
  assert.equal(dup.ok, false);
  assert.match(dup.err, /must NOT have duplicate items/);
});
