import { EvalBudgetLimit, type EvalBudgetReport, type EvalRunReport } from "@agboss/core/eval";
import type { SpendMeter } from "@agboss/core/internal";
import { CliError } from "../cli/errors.js";
import { isCutShort } from "./baseline-refusals.js";

/**
 * What the one shared `SpendMeter` of an `agboss eval matrix` run does to the profiles (#1476, #884 decision 95): the cap
 * is the whole matrix's — every profile, every suite, every judge and variant draws on it — and a profile that did not
 * finish is never compared. Fail closed: a profile the cap stopped, or never started, is a failure (exit 8), however few
 * runs it lost.
 */

/** How far one profile's runs got. */
export enum ProfileStatus {
  /** Every suite ran every planned run. */
  Complete = "complete",
  /** A suite or a run was left out: the cap was reached while it ran. */
  CutShort = "cut-short",
  /** The cap was reached before it started: nothing of it ran. */
  Skipped = "skipped",
}

/** Whether the cap is reached: no profile, suite or run may start. */
export const isHalted = (meter: SpendMeter | undefined): boolean => meter?.isExceeded() === true;

/** How far a profile that began got: `missed` suites were not started. (A profile the cap kept from beginning is `Skipped`.) */
export function statusOf(reports: readonly EvalRunReport[], missed: number): ProfileStatus {
  return missed > 0 || reports.some(isCutShort) ? ProfileStatus.CutShort : ProfileStatus.Complete;
}

/** The limit that was reached, as the failure says it. */
function limitText(budget: EvalBudgetReport | undefined): string {
  if (budget?.exceeded === EvalBudgetLimit.Tokens)
    return `--max-tokens ${String(budget.maxTokens)} (${String(budget.spentTokens)} spent)`;
  if (budget?.exceeded === EvalBudgetLimit.Spend)
    return `--max-spend $${String(budget.maxSpendUsd)} ($${budget.spentUsd.toFixed(4)} spent)`;
  return "a limit";
}

/**
 * `eval.budget-exceeded` (exit 8) when any profile did not finish, naming each profile's standing; none when every one
 * did — a cap met exactly by the last run of the last profile cut nothing.
 */
export function budgetFailureOf(
  budget: EvalBudgetReport | undefined,
  standings: readonly { readonly profile: string; readonly status: ProfileStatus }[],
): CliError | undefined {
  if (standings.every((one) => one.status === ProfileStatus.Complete)) return undefined;
  const each = standings.map((one) => `${one.profile} ${one.status}`).join(", ");
  return new CliError(
    "eval-blocked",
    "eval.budget-exceeded",
    `${limitText(budget)} was reached by the matrix as a whole: ${each} — a profile that did not finish is not compared`,
  );
}
