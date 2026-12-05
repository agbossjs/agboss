import { existsSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { textOption, type CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { DEFAULT_BASELINE_DIR } from "./baseline.js";
import { runTrustedGit } from "./policy-git.js";

/**
 * Whether the project has a baseline (#1467, #1466 decisions 39 and 93): once one exists — on disk, or on the
 * base branch `--base <ref>` names — an item nobody signed is an error and not a notice. The base branch is read
 * from git, never from a file the branch under review could have edited.
 */

const git = runTrustedGit;

/** The ref `--base` names, checked to be a commit of this repository; none without the option. */
export function baseRefOf(context: CommandContext, command: string): string | undefined {
  const ref = textOption(context.values, "base");
  if (ref === undefined || ref === "") return undefined;
  try {
    git(context.io.cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw usageError(command, "usage.option-value", `option --base: no commit "${ref}" here`);
  }
  return ref;
}

/** The text of `file` at `ref` (none: the ref has no such file), read by git in the folder the file is relative to. */
export function textAtRef(cwd: string, ref: string, file: string): string | undefined {
  try {
    return git(cwd, ["show", `${ref}:./${relative(cwd, file).split("\\").join("/")}`]);
  } catch {
    // the ref has no such file
  }
  return undefined;
}

/** Whether a folder holds a `<suite>.baseline.json`. */
export const hasBaselineIn = (dir: string): boolean =>
  existsSync(dir) && readdirSync(dir).some(isBaselineFile);

const isBaselineFile = (name: string): boolean => name.endsWith(".baseline.json");

/** Whether a baseline file is on disk in `--baseline-dir`, or at `ref` when one is given. */
export function hasBaselineOf(context: CommandContext, ref: string | undefined): boolean {
  const dir = textOption(context.values, "baseline-dir") ?? DEFAULT_BASELINE_DIR;
  if (hasBaselineIn(resolve(context.io.cwd, dir))) return true;
  if (ref === undefined) return false;
  try {
    // NUL-separated: without -z git quotes a path with a backslash or a non-ASCII letter, and the suffix is lost
    return git(context.io.cwd, ["ls-tree", "-r", "-z", "--name-only", ref, "--", dir])
      .split("\0")
      .some(isBaselineFile);
  } catch {
    return false;
  }
}
