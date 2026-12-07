import {
  CaseComparison,
  type EvalCaseComparison,
  type EvalCasePasses,
  type EvalRunComparison,
} from "../run/comparison.js";
import { classifyRegression, type RegressionFacts } from "./classify-regression.js";
import type { EvalDriftAssessment, PassCounts } from "./drift-types.js";

/** What a run's drift is told from besides its comparison: the same facts for every case and for the run. */
export type DriftContext = Pick<
  RegressionFacts,
  | "manifestChanged"
  | "judgeUnreliable"
  | "minSampleCount"
  | "unpinnedDependencies"
  | "correlatedProviders"
>;

const countsOf = (passes: EvalCasePasses): PassCounts => ({
  passed: passes.passed,
  executed: passes.executed,
});

/** The passes of the cases both runs have as one definition: the only cases whose pass rates are one quantity. */
function commonOf(cases: readonly EvalCaseComparison[]): readonly {
  readonly baseline: PassCounts;
  readonly candidate: PassCounts;
}[] {
  return cases.flatMap((one) =>
    one.baseline === undefined ||
    one.candidate === undefined ||
    one.comparison === CaseComparison.Changed
      ? []
      : [{ baseline: countsOf(one.baseline), candidate: countsOf(one.candidate) }],
  );
}

/** The case's finding when it regressed; none otherwise: only a failure that is a regression against a baseline is told apart. */
export function driftOfCase(
  one: EvalCaseComparison,
  context: DriftContext,
): EvalDriftAssessment | undefined {
  if (one.comparison !== CaseComparison.Regressed) return undefined;
  const [both] = commonOf([one]);
  return both === undefined ? undefined : classifyRegression({ ...context, ...both });
}

/** The sum of the passes of some cases. */
function summed(passes: readonly PassCounts[]): PassCounts {
  return passes.reduce(
    (sum, one) => ({ passed: sum.passed + one.passed, executed: sum.executed + one.executed }),
    { passed: 0, executed: 0 },
  );
}

/**
 * The finding about a whole suite against its baseline (#866): the pass rates summed over the cases both runs
 * have. None when no case regressed — a run that did not drop is told nothing.
 */
export function driftOfComparison(
  comparison: Pick<EvalRunComparison, "cases" | "regressed">,
  context: DriftContext,
): EvalDriftAssessment | undefined {
  if (comparison.regressed.length === 0) return undefined;
  const common = commonOf(comparison.cases);
  return classifyRegression({
    ...context,
    baseline: summed(common.map((one) => one.baseline)),
    candidate: summed(common.map((one) => one.candidate)),
  });
}
