import type { EvalRunReport } from "@agboss/core/eval";
import { CliError } from "../cli/errors.js";
import { reasonsLineOf, type AffectedReason, type BaselineStanding } from "./affected.js";

/**
 * What a rescore may be asked of (#871, decision 96): only the judges that changed since the baseline was measured, on the
 * very run the baseline was measured on. A baseline that is not there, a run artifact of another measurement (its configuration,
 * a case as written), and anything else that moved — a case, the suite's policy, the runtime — send the person back to
 * `eval run`: a rescore never reports a measurement of agents that did not happen.
 */

const stale = (why: string): CliError =>
  new CliError(
    "eval-blocked",
    "eval.rescore-stale",
    `the baseline cannot be rescored from this run: ${why}`,
    {
      hint: "run the suite again: agboss eval run --suite <name> --save-baseline",
    },
  );

const isJudgeChange = (
  reason: AffectedReason,
): reason is Extract<AffectedReason, { code: "surface-changed" }> =>
  reason.code === "surface-changed" && reason.itemId.startsWith("judge:");

/** The judges whose baseline is to be scored again: those that changed, as a baseline and a run artifact allow. */
export function judgesToRescore(
  report: EvalRunReport,
  baseline: BaselineStanding,
  reasons: readonly AffectedReason[],
): ReadonlySet<string> {
  if (baseline.kind === "none")
    throw new CliError(
      "eval-blocked",
      "eval.rescore-no-baseline",
      `${report.suite} has no ${baseline.tier} baseline to rescore: save one with eval run --save-baseline`,
    );
  if (baseline.kind === "unreadable")
    throw new CliError(
      "eval-blocked",
      "eval.rescore-no-baseline",
      `the baseline of ${report.suite} cannot be read: ${baseline.message}`,
    );
  const { section } = baseline;
  if (section.configHash !== report.configHash)
    throw stale(
      "the run artifact was measured on another configuration of the workflow than the baseline",
    );
  const recorded = new Map(section.cases.map((one) => [one.caseId, one.caseHash] as const));
  const moved = report.cases.filter((one) => recorded.get(one.name) !== one.caseHash);
  if (moved.length > 0)
    throw stale(
      `the case(s) ${moved.map((one) => one.name).join(", ")} are not the ones the baseline was measured on`,
    );
  const others = reasons.filter(
    (reason) => !isJudgeChange(reason) && reason.code !== "pending-rescore",
  );
  if (others.length > 0) throw stale(`more than the judges changed — ${reasonsLineOf(others)}`);
  const judges = new Set(
    reasons.filter(isJudgeChange).map((one) => one.itemId.slice("judge:".length)),
  );
  if (judges.size === 0)
    throw new CliError(
      "usage",
      "eval.rescore-nothing",
      `no judge of ${report.suite} changed since its baseline was measured: there is nothing to rescore`,
    );
  return judges;
}
