// Tier 1 no-prune guard: tests and scripts must only clean up resources they
// created themselves, never invoking `docker ... prune` (which destroys
// unrelated user/host containers, images, volumes, or networks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PRUNE_RE = /\bdocker\b[^;\n]*\bprune\b|['"]prune['"]/;

test('no test file invokes docker prune', () => {
  const files = readdirSync(TESTS_DIR)
    .filter((f) => f.endsWith('.mjs') && f !== 'cleanup.test.mjs')
    .sort();
  assert.ok(files.length > 0, 'expected test files in tests/');

  for (const file of files) {
    const content = readFileSync(join(TESTS_DIR, file), 'utf8');
    assert.doesNotMatch(content, PRUNE_RE, `tests/${file} must not invoke docker prune`);
  }
});
