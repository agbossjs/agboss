import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import type { EvalTier } from "@agboss/core/eval";
import type { CommandContext } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import type { BaselineStanding } from "./affected.js";
import { defaultBaselinePathOf } from "./baseline.js";
import { EVAL_BASELINE_KIND } from "./baseline-compact.js";
import { compactBaselineSchema } from "./baseline-schema.js";

/** The baselines `--affected` reads: on disk, or as a git ref has them (#863). */

const COMMAND = "eval run";

/** The baseline a suite has, and where it was read from. */
export interface BaselineSource {
  /** The file, as the run names it (relative to the working directory). */
  readonly file: string;
  /** The ref it was read at; none: the working tree. */
  readonly ref?: string;
  readonly standing: BaselineStanding;
  /** Read at a ref: whether the working tree holds another baseline file than the ref's (or none, or one the ref lacks). */
  readonly isModifiedSinceRef?: boolean;
}

const git = (cwd: string, args: readonly string[]): string =>
  execFileSync("git", [...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The text of `file` at `ref`: none when the ref has no such file; a usage error when there is no such ref or no repository. */
function textAtRef(cwd: string, ref: string, file: string): string | undefined {
  let top: string;
  try {
    top = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw usageError(
      COMMAND,
      "usage.option-value",
      "option --affected <base-ref> needs a git repository",
    );
  }
  try {
    git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw usageError(
      COMMAND,
      "usage.option-value",
      `option --affected: no commit "${ref}" in this repository`,
    );
  }
  const path = relative(top, resolve(realpathSync(cwd), file))
    .split(sep)
    .join("/");
  try {
    return git(cwd, ["show", `${ref}:${path}`]);
  } catch {
    return undefined;
  }
}

/** The tier's section of a baseline's text; the first thing wrong with it otherwise. */
function standingOfText(text: string, tier: EvalTier): BaselineStanding {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "unreadable", message: "not JSON" };
  }
  if ((parsed as { kind?: unknown } | null)?.kind !== EVAL_BASELINE_KIND)
    return { kind: "unreadable", message: `not an ${EVAL_BASELINE_KIND}` };
  const read = compactBaselineSchema.safeParse(parsed);
  if (!read.success) {
    const [issue] = read.error.issues;
    return {
      kind: "unreadable",
      message: issue === undefined ? "invalid" : `${issue.path.join(".")}: ${issue.message}`,
    };
  }
  // the tier's own section only: a core baseline says nothing of the full tier's cases, and the other way round
  const section = read.data.sections[tier];
  return section === undefined ? { kind: "none", tier } : { kind: "found", section };
}

/** The baseline of a suite: the file `--baseline-dir` / `--profile` name, on disk or at `ref`. */
export function baselineSourceOf(
  context: CommandContext,
  suite: string,
  tier: EvalTier,
  ref: string | undefined,
): BaselineSource {
  const file = defaultBaselinePathOf(context, suite);
  const at = ref === undefined || ref === "" ? undefined : ref;
  const none: BaselineStanding = { kind: "none", tier };
  if (at !== undefined) {
    const text = textAtRef(context.io.cwd, at, file);
    const full = resolve(context.io.cwd, file);
    const here = existsSync(full) ? readFileSync(full, "utf8") : undefined;
    return {
      file,
      ref: at,
      standing: text === undefined ? none : standingOfText(text, tier),
      isModifiedSinceRef: here !== text,
    };
  }
  const full = resolve(context.io.cwd, file);
  if (!existsSync(full)) return { file, standing: none };
  return { file, standing: standingOfText(readFileSync(full, "utf8"), tier) };
}
