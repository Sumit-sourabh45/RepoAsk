/**
 * services/fileFilter.ts — Walk a cloned repo and return the JS/TS files to process.
 *
 * Applies all the filtering rules from the spec:
 *  - Skip directories: node_modules, dist, build, .git
 *  - Skip symlinks (could point outside the repo or cause loops)
 *  - Keep only: .js, .jsx, .ts, .tsx
 *  - Skip lockfiles: package-lock.json, yarn.lock, pnpm-lock.yaml, bun.lockb
 *  - Skip files > 200 KB
 *  - Skip minified files (filename contains .min.)
 *  - Cap at 300 files total
 *
 * Returns paths relative to the repo root (e.g., "src/utils.ts").
 */

import fs from 'fs';
import path from 'path';

/** Maximum number of files to process per repo. */
const MAX_FILES = 300;

/** Maximum file size in bytes (200 KB). */
const MAX_FILE_SIZE = 200 * 1024;

/** Directory names to skip entirely (don't even recurse into them). */
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git']);

/** File extensions we want to process. */
const ALLOWED_EXTENSIONS = new Set(['.js', '.jsx', '.ts', '.tsx']);

/** Lock files to skip (matched by exact filename). */
const LOCK_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
]);

/**
 * Walks a directory recursively and returns relative paths to all JS/TS files
 * that pass our filters, capped at MAX_FILES.
 *
 * @param repoRoot - Absolute path to the cloned repo root.
 * @returns Array of relative file paths (e.g., ["src/index.ts", "lib/utils.js"]).
 */
export function filterFiles(repoRoot: string): string[] {
  const result: string[] = [];

  /**
   * Recursive walker. We use a manual DFS instead of a library like `glob`
   * because:
   * 1. We need to skip entire directories (node_modules) without descending.
   * 2. We need to check symlinks before reading.
   * 3. We need to short-circuit once we hit MAX_FILES.
   * 4. No extra dependency needed.
   */
  function walk(currentDir: string): void {
    // Stop collecting once we have enough files.
    if (result.length >= MAX_FILES) return;

    let entries: fs.Dirent[];
    try {
      // withFileTypes gives us Dirent objects, which have isFile(),
      // isDirectory(), isSymbolicLink() without a separate stat() call.
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      // If we can't read a directory (permission denied, etc.), skip it.
      console.warn(`Warning: cannot read directory ${currentDir}, skipping`);
      return;
    }

    for (const entry of entries) {
      if (result.length >= MAX_FILES) return;

      // Rule: Skip symlinks — they could point outside the repo or
      // create infinite loops (e.g., a symlink pointing to a parent directory).
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        // Rule: Skip known non-source directories entirely.
        if (SKIP_DIRS.has(entry.name)) continue;

        // Recurse into subdirectories.
        walk(fullPath);
      } else if (entry.isFile()) {
        // Rule: Only keep allowed extensions.
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) continue;

        // Rule: Skip lockfiles (matched by exact name).
        if (LOCK_FILES.has(entry.name)) continue;

        // Rule: Skip minified files.
        // Heuristic: filename contains ".min." (e.g., react.min.js, app.min.css).
        if (entry.name.includes('.min.')) continue;

        // Rule: Skip files larger than 200 KB.
        // These are usually bundled/generated files, not source code.
        try {
          const stats = fs.statSync(fullPath);
          if (stats.size > MAX_FILE_SIZE) continue;
        } catch {
          // If we can't stat a file, skip it.
          continue;
        }

        // All filters passed — add the relative path.
        const relativePath = path.relative(repoRoot, fullPath);
        result.push(relativePath);
      }
    }
  }

  walk(repoRoot);
  return result;
}
