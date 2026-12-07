/**
 * services/git.ts — Clone a public GitHub repo into a temporary directory.
 *
 * Uses `simple-git` for a shallow clone (depth 1) with a 60-second timeout.
 * Returns the path to the cloned directory and a cleanup function.
 */

import simpleGit from 'simple-git';
import fs from 'fs';
import os from 'os';
import path from 'path';

/** Result of a successful clone operation. */
export interface CloneResult {
  /** Absolute path to the cloned repo on disk. */
  clonePath: string;
  /** Call this to delete the temp directory when you're done. */
  cleanup: () => void;
}

/** How long (ms) to wait for git clone before giving up. */
const CLONE_TIMEOUT_MS = 60_000;

/**
 * Validates that a URL is a public GitHub repository URL.
 *
 * Accepted formats:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   https://github.com/owner/repo/  (trailing slash)
 *
 * Rejects:
 *   - Non-github.com domains
 *   - SSH URLs (git@github.com:...)
 *   - URLs with extra path segments (e.g., /owner/repo/tree/main)
 *     We strip those to get just owner/repo.
 *
 * Returns the normalised URL (always https, no trailing slash or .git).
 */
export function validateGitHubUrl(url: string): {
  valid: boolean;
  normalizedUrl: string;
  repoName: string;
  error?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { valid: false, normalizedUrl: '', repoName: '', error: 'Invalid URL format' };
  }

  // Must be HTTPS to github.com
  if (parsed.hostname !== 'github.com') {
    return { valid: false, normalizedUrl: '', repoName: '', error: 'Only github.com URLs are supported' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, normalizedUrl: '', repoName: '', error: 'Only HTTPS URLs are supported' };
  }

  // Extract owner and repo from the pathname.
  // pathname looks like "/owner/repo" or "/owner/repo.git" or "/owner/repo/tree/main"
  const segments = parsed.pathname
    .split('/')
    .filter(Boolean)            // remove empty strings from leading/trailing slashes
    .map(s => s.replace(/\.git$/, '')); // strip .git suffix

  if (segments.length < 2) {
    return { valid: false, normalizedUrl: '', repoName: '', error: 'URL must include owner and repo (e.g., github.com/owner/repo)' };
  }

  // Take only the first two segments (owner/repo), ignore anything after
  const owner = segments[0];
  const repo = segments[1];
  const repoName = `${owner}/${repo}`;
  const normalizedUrl = `https://github.com/${repoName}`;

  return { valid: true, normalizedUrl, repoName };
}

/**
 * Clones a GitHub repo into a temporary directory.
 *
 * - Shallow clone (depth 1): only the latest commit, no history.
 * - 60-second timeout: fails fast if the repo is huge or network is slow.
 * - Temp directory: created in os.tmpdir() with prefix "repoask-".
 * - Returns a cleanup function to delete the temp directory.
 *
 * IMPORTANT: The caller MUST call cleanup() when done, even on errors.
 * Use try/finally to ensure this happens.
 */
export async function cloneRepo(repoUrl: string): Promise<CloneResult> {
  // Create a unique temp directory for this clone.
  // mkdtempSync creates e.g. /tmp/repoask-abc123/
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repoask-'));

  // cleanup function: removes the temp directory recursively.
  // Safe to call multiple times (force: true ignores "not found" errors).
  const cleanup = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (err) {
      // Log but don't throw — cleanup failure shouldn't crash the caller.
      console.error(`Warning: failed to clean up temp directory ${tmpDir}:`, err);
    }
  };

  try {
    // Configure simple-git with a timeout.
    // The timeout applies to each git subprocess spawned by simple-git.
    const git = simpleGit({ timeout: { block: CLONE_TIMEOUT_MS } });

    console.log(`Cloning ${repoUrl} into ${tmpDir}...`);

    await git.clone(repoUrl, tmpDir, [
      '--depth', '1',        // shallow clone: only latest commit
      '--single-branch',     // don't fetch other branches
    ]);

    console.log(`Clone complete: ${tmpDir}`);
    return { clonePath: tmpDir, cleanup };
  } catch (err) {
    // If clone fails, clean up the (possibly empty) temp directory
    // before re-throwing so we don't leak disk space.
    cleanup();
    throw err;
  }
}
