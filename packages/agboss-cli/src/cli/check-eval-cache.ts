import { gitListOf } from "../eval/policy-git.js";
import { rootOf } from "../eval/surfaces-cli.js";
import type { CheckProblem } from "./check-problems.js";
import type { GateDataTarget } from "./gate-check.js";

/**
 * The gate's cache hygiene check (#863, decisions 26 and 40): `.agboss/eval-cache/` is a derived artifact of one
 * machine's runs (the judge gate's verdicts, the replay of unchanged steps), never of the repository: committed, it
 * would let a pull request carry verdicts and step outputs the protected gate never measured. A tracked file of
 * it — or the folder itself tracked as a link — fails `gate check` (exit 7, `[eval.cache-tracked-in-git]`). Offline,
 * `$0`, no module of the project loaded, so `--pr` runs it too. The check applies only where git tracks something
 * there: a project with no cache, or a work tree outside git, is told nothing.
 */

/** The folder, project-relative, with forward slashes. */
export const EVAL_CACHE_DIR = ".agboss/eval-cache";

const tracked = new WeakMap<GateDataTarget, readonly string[]>();

const isInCache = (path: string): boolean =>
  path === EVAL_CACHE_DIR || path.startsWith(`${EVAL_CACHE_DIR}/`);

/** The tracked paths of the cache folder of the project at `root`, as git lists them (sorted); none outside git. */
export function trackedCachePathsOf(root: string): readonly string[] {
  const listed = gitListOf(root);
  return [...(listed?.tracked ?? [])].filter(isInCache).sort();
}

function trackedCacheFilesOf(target: GateDataTarget): readonly string[] {
  const known = tracked.get(target);
  if (known !== undefined) return known;
  const found = trackedCachePathsOf(rootOf(target.context, target.applicationFile));
  tracked.set(target, found);
  return found;
}

/** Whether git tracks anything of the cache folder: the check is named only then. */
export const hasTrackedEvalCache = (target: GateDataTarget): boolean =>
  trackedCacheFilesOf(target).length > 0;

/** `[eval.cache-tracked-in-git]`: one problem, naming the first tracked files. */
export function evalCacheTrackedProblems(target: GateDataTarget): Promise<readonly CheckProblem[]> {
  const files = trackedCacheFilesOf(target);
  if (files.length === 0) return Promise.resolve([]);
  const shown = files.slice(0, 5).join(", ");
  return Promise.resolve([
    {
      file: target.file,
      code: "eval.cache-tracked-in-git",
      message: `${String(files.length)} file(s) of ${EVAL_CACHE_DIR}/ are tracked by git: ${shown}${files.length > 5 ? ", …" : ""} — the cache is derived from one machine's runs and never committed: git rm --cached -r ${EVAL_CACHE_DIR} and add it to .gitignore`,
    },
  ]);
}
