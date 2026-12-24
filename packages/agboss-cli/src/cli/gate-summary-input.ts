import type { CommandOutcome } from "./context.js";
import { EXIT_CODES } from "./errors.js";
import { safeCodeOf } from "./gate-problems.js";
import type { StageReport } from "./gate-stage.js";
import type {
  GateHoldoutFinding,
  GateProblemSummary,
  GateSuiteEvalVerdict,
} from "./gate-summary-types.js";
import type { Trigger } from "./gates-policy.js";

/** What the summary reads of a settled gate. */
export interface GateSummaryInput {
  readonly trigger: Trigger;
  /** `--pr`: the trusted half of a pull request's two steps. */
  readonly asData: boolean;
  readonly exitCode: number;
  /** The failure's code; none for a pass. */
  readonly code?: string;
  readonly stages: readonly StageReport[];
  readonly deferred: readonly string[];
  readonly problems: readonly GateProblemSummary[];
  readonly verdicts: readonly GateSuiteEvalVerdict[];
  readonly holdout?: GateHoldoutFinding;
  /** Suites a model switch regressed, with how many of their cases. */
  readonly switched: readonly { readonly suite: string; readonly cases: number }[];
}

/** A list the outcome's result holds, or none. */
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

/** The input of a settled outcome: what `gate run`'s result and failure hold, nothing else. */
export function summaryInputOf(
  trigger: Trigger,
  outcome: CommandOutcome,
  asData: boolean,
): GateSummaryInput {
  const result = (outcome.result ?? {}) as Record<string, unknown>;
  const matrix = (
    result.modelSwitch as
      | {
          matrix?: {
            comparisons?: { suite: string; comparison: { regressed: readonly string[] } }[];
          };
        }
      | undefined
  )?.matrix;
  return {
    trigger,
    asData,
    exitCode: outcome.failure === undefined ? 0 : EXIT_CODES[outcome.failure.kind],
    ...(outcome.failure === undefined ? {} : { code: safeCodeOf(outcome.failure.code) }),
    stages: listOf(result.stages) as readonly StageReport[],
    deferred: listOf(result.deferred) as readonly string[],
    problems: listOf(result.problems) as readonly GateProblemSummary[],
    verdicts: listOf(result.evalVerdicts) as readonly GateSuiteEvalVerdict[],
    ...(result.holdout === undefined ? {} : { holdout: result.holdout as GateHoldoutFinding }),
    switched: (matrix?.comparisons ?? [])
      .filter((one) => one.comparison.regressed.length > 0)
      .map((one) => ({ suite: one.suite, cases: one.comparison.regressed.length })),
  };
}
