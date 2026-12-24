import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { commandLineOf } from "../cli/command-line.js";
import { trackedCachePathsOf } from "../cli/check-eval-cache.js";
import type { AffectedReason } from "./affected.js";

/**
 * What `agboss eval status` is made of besides the project it reads (#863): a suite's entry, the derived cache's size,
 * the freshness of a baseline and the next step — the first thing that is not in order.
 */

const CACHE_DIR = [".agboss", "eval-cache"] as const;

/** Whether a suite's baseline is there, and whether it was measured against what the project is now. */
export type BaselineFreshness = "fresh" | "stale" | "missing" | "unreadable" | "unknown";

export interface StatusSuite {
  readonly suite: string;
  readonly kind: "workflow" | "node";
  readonly cases: number;
  readonly baseline: { readonly file: string; readonly freshness: BaselineFreshness };
  /** Why the baseline is not fresh; empty for a fresh one or one nothing could be said of. */
  readonly reasons: readonly AffectedReason[];
  readonly drafts: number;
  /** Its baseline predates feature versions (#1703): the staleness of its decision features is unknown; nothing fails for it. */
  readonly isFeaturesUnknown?: true;
}

/** What the derived cache holds: regular files directly in the folder; a link is not counted, it is a finding. */
export interface CacheStatus {
  readonly dir: string;
  readonly files: number;
  readonly bytes: number;
  /** Git tracks a file of it: `agboss gate check` fails (`[eval.cache-tracked-in-git]`). */
  readonly isTrackedInGit: boolean;
  readonly isLink: boolean;
}

/** The recommended next step: the stage of the loop the project is at and the command that moves it. */
export interface NextStep {
  readonly stage: "check" | "write-suite" | "review" | "baseline" | "run" | "gate";
  readonly command: string;
  readonly why: string;
}

export function cacheOf(root: string): CacheStatus {
  const dir = join(root, ...CACHE_DIR);
  const shown = CACHE_DIR.join("/");
  const isTrackedInGit = trackedCachePathsOf(root).length > 0;
  let stat;
  try {
    stat = lstatSync(dir);
  } catch {
    return { dir: shown, files: 0, bytes: 0, isTrackedInGit, isLink: false };
  }
  if (stat.isSymbolicLink())
    return { dir: shown, files: 0, bytes: 0, isTrackedInGit, isLink: true };
  let files = 0;
  let bytes = 0;
  if (existsSync(dir))
    for (const name of readdirSync(dir)) {
      const one = lstatSync(join(dir, name));
      if (!one.isFile()) continue;
      files += 1;
      bytes += one.size;
    }
  return { dir: shown, files, bytes, isTrackedInGit, isLink: false };
}

export function freshnessOf(
  standing: "none" | "unreadable" | "found",
  isAffected: boolean | undefined,
): BaselineFreshness {
  if (standing === "none") return "missing";
  if (standing === "unreadable") return "unreadable";
  if (isAffected === undefined) return "unknown";
  return isAffected ? "stale" : "fresh";
}

/** Whether the only reasons a suite's baseline is stale are judges that changed, or a rescore that waits. */
const isJudgeOnly = (one: StatusSuite): boolean =>
  one.baseline.freshness === "stale" &&
  one.reasons.length > 0 &&
  one.reasons.every(
    (reason) =>
      reason.code === "pending-rescore" ||
      (reason.code === "surface-changed" && reason.itemId.startsWith("judge:")),
  );

/** The next step by the first thing that is not in order. */
export function nextStepOf(state: {
  readonly checkProblems: number;
  readonly suites: readonly StatusSuite[];
  readonly waiting: number;
  readonly isCacheTracked: boolean;
}): NextStep {
  const rescored = state.suites.find(isJudgeOnly);
  if (state.checkProblems > 0)
    return {
      stage: "check",
      command: "agboss check",
      why: `${String(state.checkProblems)} problem(s) in the application`,
    };
  if (state.suites.length === 0)
    return {
      stage: "write-suite",
      command: "agboss generate eval-suite --help",
      why: "no @EvalSuite yet: nothing measures the application",
    };
  if (rescored !== undefined)
    return {
      stage: "baseline",
      command: commandLineOf("eval rescore-baseline", [
        ["suite", rescored.suite],
        ["save-baseline", true],
      ]),
      why: `only a judge changed since the baseline of ${rescored.suite}: it is scored again at $0 of agent cost`,
    };
  const open = state.suites.find((one) => one.baseline.freshness !== "fresh");
  if (open !== undefined)
    return {
      stage: open.baseline.freshness === "stale" ? "run" : "baseline",
      command:
        open.baseline.freshness === "stale"
          ? "agboss eval run --affected --save-baseline"
          : commandLineOf("eval run", [
              ["suite", open.suite],
              ["save-baseline", true],
            ]),
      why: `the baseline of ${open.suite} is ${open.baseline.freshness}`,
    };
  if (state.waiting > 0)
    return {
      stage: "review",
      command: "agboss eval review",
      why: `${String(state.waiting)} item(s) wait for a signature`,
    };
  if (state.isCacheTracked)
    return {
      stage: "gate",
      command: "git rm --cached -r .agboss/eval-cache",
      why: "git tracks the derived eval cache",
    };
  return { stage: "gate", command: "agboss gate run pull-request", why: "every suite is in order" };
}

/** The suites of the application, loaded, by name. */
