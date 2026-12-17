#!/usr/bin/env node
// Thin CLI adapter for the `extension-builder` OCI stage (ADR-0009).
// Delegates all validation, git fetching, and rendering to skills/dev-container/scripts/extensions/.
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_GIT_BASE, ManifestError, renderBuildExtensions } from '../skills/dev-container/scripts/extensions/index.mjs';

function readOptionalPat(filePath) {
  if (!filePath || !existsSync(filePath)) return undefined;
  const raw = readFileSync(filePath, 'utf8').trim();
  return raw.length > 0 ? raw : undefined;
}

export function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      input: { type: 'string' },
      'kits-etc': { type: 'string' },
      out: { type: 'string' },
      'git-cache': { type: 'string' },
      'git-pat-file': { type: 'string' },
      'git-base': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  for (const flag of ['input', 'kits-etc', 'out']) {
    if (!values[flag]) throw new Error(`missing required flag --${flag}`);
  }
  return {
    inputPath: values.input,
    kitsEtcDir: values['kits-etc'],
    outDir: values.out,
    cacheDir: values['git-cache'],
    gitPatFile: values['git-pat-file'],
    gitBase: values['git-base'] ?? DEFAULT_GIT_BASE,
  };
}

export function runExtensionBuilder(argv) {
  const opts = parseCliArgs(argv);
  let input;
  try {
    input = JSON.parse(readFileSync(opts.inputPath, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${opts.inputPath}: cannot read resolved extensions input: ${err.message}`]);
  }
  const gitPat = readOptionalPat(opts.gitPatFile);
  return renderBuildExtensions({
    input,
    inputLabel: opts.inputPath,
    kitsEtcDir: opts.kitsEtcDir,
    outDir: opts.outDir,
    gitBase: opts.gitBase,
    cacheDir: opts.cacheDir,
    gitPat,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runExtensionBuilder(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`extension-builder: ${err.message}\n`);
    process.exit(1);
  }
}
