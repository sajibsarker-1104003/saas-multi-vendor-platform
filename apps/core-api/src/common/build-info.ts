import { execSync } from 'node:child_process';

/**
 * Which code is running, read once at startup. GIT_COMMIT (e.g. set by a Docker build) wins;
 * otherwise git is asked. "-dirty" means tracked files differ from that commit: typically a patch
 * applied with `git apply` and not committed yet.
 */
function gitCommit(): string {
  if (process.env.GIT_COMMIT) return process.env.GIT_COMMIT;
  try {
    const opts = { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'], timeout: 2000 };
    const sha = execSync('git rev-parse --short HEAD', opts).toString().trim();
    const dirty = execSync('git status --porcelain --untracked-files=no', opts).toString().trim() !== '';
    return dirty ? `${sha}-dirty` : sha;
  } catch {
    return 'unknown';
  }
}

export const buildInfo = Object.freeze({
  commit: gitCommit(),
  startedAt: new Date().toISOString(),
});
