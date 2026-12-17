/**
 * The variables with which git is told which repository to work on. Git sets them for the hooks it
 * runs (`GIT_INDEX_FILE` in a pre-commit hook, `GIT_DIR` and `GIT_WORK_TREE` under `git rebase --exec`,
 * `git bisect run`, a worktree's hooks) and a child process inherits them. A test that spawns `git`
 * in a scratch folder then works on the repository whose hook, rebase or script started the run
 * instead: it commits into it, resets it, deletes its files — a tracked file of the real repository
 * reverted, a docs test that "fails under load" (#1655).
 */
export const AMBIENT_GIT_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
  "GIT_INTERNAL_SUPER_PREFIX",
] as const;

/**
 * Removes the repository-locating variables from `env` and returns what they held, so it can be put
 * back. Identity (`GIT_AUTHOR_*`) and configuration (`GIT_CONFIG_*`) variables stay: tests set them.
 */
export function scrubAmbientGit(env: NodeJS.ProcessEnv): Map<string, string> {
  const removed = new Map<string, string>();
  for (const name of AMBIENT_GIT_VARIABLES) {
    const value = env[name];
    if (value === undefined) continue;
    removed.set(name, value);
    Reflect.deleteProperty(env, name);
  }
  return removed;
}
