import { flagOption, textOption, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import type { CliApplication } from "../cli/cli-application.js";
import type { EvalTier } from "@agboss/core/eval";
import type { FoundEvalSuite } from "@agboss/core/internal";
import { affectedReasonsOf } from "./affected.js";
import { baselineStandingAt } from "./affected-baseline.js";
import { standingsOf } from "./affected-cli.js";
import { defaultBaselinePathOf } from "./baseline.js";
import { askedSaveOf } from "./baseline-save.js";
import { isNodeSuite } from "./run-shared.js";

/**
 * The judge-changed gate (#871 AC3, decision 107.8 and 144.3): a baseline measured under one judge is not comparable with a
 * run scored by another, so a run that would compare them stops BEFORE the Judge Gate and any agent call — at $0, exit 8 —
 * and points at the rescore, which scores the saved run again with no agent run. It fires when the suite has a compact baseline
 * (and `--no-baseline` was not given), `--save-baseline` was not asked for (that stays the way to measure everything again), and
 * a judge of the baseline's section is not the one the project has now, or the section waits for a rescore.
 */

/** A suite whose judges changed since its baseline was measured. */
export interface ChangedJudges {
  readonly suite: string;
  readonly judges: readonly string[];
}

const JUDGE = "judge:";

/** The judges of a suite that are not what its baseline was measured with, by name; none for a suite with no baseline or an unchanged one. */
async function changedJudgesOf(
  context: CommandContext,
  loaded: CliApplication,
  found: FoundEvalSuite,
  tier: EvalTier,
): Promise<ChangedJudges | undefined> {
  const file = textOption(context.values, "baseline") ?? defaultBaselinePathOf(context, found.name);
  const baseline = baselineStandingAt(context, file, tier);
  if (baseline.kind !== "found") return undefined;
  const now = (await standingsOf(context, loaded, [found], tier)).get(found.name);
  if (now === undefined) return undefined;
  const changed = affectedReasonsOf(now, baseline).flatMap((reason) =>
    reason.code === "surface-changed" && reason.itemId.startsWith(JUDGE)
      ? [reason.itemId.slice(JUDGE.length)]
      : [],
  );
  const waiting =
    baseline.section.pendingRescore === true
      ? Object.keys(baseline.section.surfaces)
          .filter((id) => id.startsWith(JUDGE))
          .map((id) => id.slice(JUDGE.length))
      : [];
  const judges = [...new Set([...changed, ...waiting])].sort();
  return judges.length === 0 ? undefined : { suite: found.name, judges };
}

/** Ends the run with `eval.judge-changed` (exit 8) when a judge of any of `suites` changed since its baseline; nothing is called before. */
export async function checkJudgesUnchanged(
  context: CommandContext,
  loaded: CliApplication,
  suites: readonly FoundEvalSuite[],
  tier: EvalTier,
): Promise<void> {
  if (flagOption(context.values, "no-baseline") || askedSaveOf(context) !== undefined) return;
  const changed: ChangedJudges[] = [];
  for (const found of suites.filter((one) => !isNodeSuite(one))) {
    const one = await changedJudgesOf(context, loaded, found, tier);
    if (one !== undefined) changed.push(one);
  }
  if (changed.length === 0) return;
  const named = changed.map((one) => `${one.suite} (${one.judges.join(", ")})`).join("; ");
  throw new CliError(
    "eval-blocked",
    "eval.judge-changed",
    `a judge changed since the baseline was measured: ${named} — the agents were not run: a baseline measured under another judge cannot be compared with this run`,
    {
      hint: "score the saved run again with the new judge (no agent run), or measure everything again with eval run --save-baseline",
      nextCommand: "agboss eval rescore-baseline --from-run <run.json> --save-baseline",
      details: { suites: changed },
    },
  );
}
