#!/usr/bin/env node
// Thin CLI adapter for the `addon-builder` OCI stage (ADR-0009).
// Delegates all validation, git fetching, and rendering to skills/dev-container/scripts/addons/.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_GIT_BASE, ManifestError, renderBuildAddons } from '../../skills/dev-container/scripts/addons/index.mjs';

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

export function runAddonBuilder(argv) {
  const opts = parseCliArgs(argv);
  let input;
  try {
    input = JSON.parse(readFileSync(opts.inputPath, 'utf8'));
  } catch (err) {
    throw new ManifestError([`${opts.inputPath}: cannot read resolved addons input: ${err.message}`]);
  }
  const gitPat = readOptionalPat(opts.gitPatFile);
  return renderBuildAddons({
    input,
    inputLabel: opts.inputPath,
    kitsEtcDir: opts.kitsEtcDir,
    outDir: opts.outDir,
    gitBase: opts.gitBase,
    cacheDir: opts.cacheDir,
    gitPat,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    runAddonBuilder(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`addon-builder: ${err.message}\n`);
    process.exit(1);
  }
}
