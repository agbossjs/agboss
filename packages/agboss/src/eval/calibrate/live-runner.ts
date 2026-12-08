import type { AppDeps } from "../../app/app-deps.js";
import { requireApplication } from "../../application/application.js";
import type { BuiltApplication } from "../../application/create-app.js";
import type { Class } from "../../components/injection.js";
import { causeOptionOf, type PlainErrorOptions } from "../../core/errors.js";
import { criterionLoaderOf } from "../judge-gate/judge-world.js";
import { runJudgeCheck, type JudgedTurn } from "../run/judge-check.js";
import type { EvalCheckResult } from "../run/report.js";
import type { EvalBudgetReport, SpendMeter } from "../run/spend-meter.js";
import { calibrateMatched } from "./calibrate.js";
import type { EvalCalibration, EvalLabel } from "./calibration.js";
import type { JudgedRun, MatchedLabel } from "./verdicts.js";

/**
 * Shared live judge invocation, metering, and outcome aggregation for `agboss eval calibrate --live`
 * (#871 AC3, decisions 96 & 107).
 */

/** Thrown when `--max-spend` or `--max-tokens` is reached before a live judge call. */
export class CalibrateBudgetExceeded extends Error {
  static readonly code = "eval.budget-exceeded" as const;
  readonly code = CalibrateBudgetExceeded.code;
  override name = "CalibrateBudgetExceeded";

  constructor(options: PlainErrorOptions) {
    super(options.message, causeOptionOf(options.cause));
  }
}

/** Result of any `--live` judge calibration mode. */
export interface LiveCalibrationOutcome {
  readonly calibration: EvalCalibration;
  readonly evaluated: number;
  readonly spent: EvalBudgetReport;
}

/** Lookup key for a `(run/execution id, judge name)` verdict pair. */
export const verdictKeyOf = (id: string, judge: string): string => JSON.stringify([id, judge]);

/** Finds the workflow `AppDeps` matching `hint` (workflow name, finish name, or first workflow). */
export function workflowDepsOf(
  built: BuiltApplication,
  hint: { readonly workflow?: string; readonly finish?: string },
): AppDeps {
  const byWorkflow =
    hint.workflow === undefined
      ? undefined
      : built.workflows.find((one) => one.deps.config.name === hint.workflow);
  if (byWorkflow !== undefined) return byWorkflow.deps;
  const byFinish =
    hint.finish === undefined
      ? undefined
      : built.workflows.find((one) => one.deps.graph.nodes.has(hint.finish ?? ""));
  const chosen = byFinish ?? built.workflows[0];
  if (chosen === undefined) throw new Error("built application has no workflows");
  return chosen.deps;
}

/** Runs ONLY the targeted `@Judge` on one turn and charges `meter`, failing closed at the cap. */
export async function judgeOnce(
  built: BuiltApplication,
  deps: AppDeps,
  judge: Class<object>,
  turn: JudgedTurn,
  meter: SpendMeter,
  suiteProvider?: Class,
): Promise<EvalCheckResult> {
  if (meter.isExceeded())
    throw new CalibrateBudgetExceeded({ message: "the limit of the live calibration was reached" });
  const provider =
    suiteProvider ??
    requireApplication(built.assembled.application, "eval calibrate").options.modelProvider;
  const loader = criterionLoaderOf(built.assembled, deps.config.name, process.env)();
  const check = await runJudgeCheck(deps, judge, turn, provider, loader);
  meter.charge({ usd: check.spentUsd ?? 0, tokens: check.spentTokens ?? 0 });
  return check;
}

/** Matches live `verdicts` against human `labels` and computes `EvalCalibration` + spend report. */
export function liveOutcomeOf(
  suite: string,
  judgeName: string,
  verdicts: ReadonlyMap<string, JudgedRun>,
  labels: readonly EvalLabel[],
  evaluated: number,
  meter: SpendMeter,
): LiveCalibrationOutcome {
  const matched: MatchedLabel[] = [];
  let unmatched = 0;
  for (const label of labels) {
    const verdict = verdicts.get(verdictKeyOf(label.executionId, label.judge));
    if (verdict === undefined) unmatched += 1;
    else matched.push({ label, verdict });
  }
  const calibration = calibrateMatched(
    suite,
    labels.length,
    { matched, unmatched, judges: [judgeName] },
    judgeName,
  );
  return { calibration, evaluated, spent: meter.report() };
}
