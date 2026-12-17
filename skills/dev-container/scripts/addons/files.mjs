// File writing shared by the installer's outputs.
import { chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Write a root-owned, world-readable file by rename, so a reader never sees half of it. */
export function writeAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, content);
  chmodSync(tmp, 0o644);
  renameSync(tmp, file);
}

/**
 * Recursively normalize permissions so non-root containers (node uid 1000,
 * distroless nonroot uid 65532) can read host-rendered bind mounts regardless
 * of host umask: 0755 for directories and executable files, 0644 for data files.
 */
export function normalizeWorldReadable(root) {
  const st = lstatSync(root);
  if (st.isDirectory()) {
    chmodSync(root, 0o755);
    for (const entry of readdirSync(root)) normalizeWorldReadable(join(root, entry));
  } else if (st.isFile()) {
    chmodSync(root, st.mode & 0o111 ? 0o755 : 0o644);
  }
}
