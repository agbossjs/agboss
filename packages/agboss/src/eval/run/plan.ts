import type { Class } from "../../components/injection.js";
import { checkedJudgeOf } from "../../components/judge-parts.js";
import { isCodeJudge } from "../../components/judge-decorators.js";
import type { EvalCase } from "../suite/cases.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import type { EvalTier } from "../suite/tier.js";
import { casesOfTier } from "./case-labels.js";
import { EvalRunMode } from "./report.js";

/**
 * What a run of a suite WOULD do, counted without running anything (#863, `agboss eval plan`): the k each
 * case is planned for, the cases the tier covers, the variants that run too, the executions and the model
 * judge calls. The same arithmetic as the runs' own (`plannedRunsOf` is what `runSuiteOn` and `runNodeSuite`
 * plan with), so a plan never says another number than the run it previews.
 */

/** The k each case is planned for: asked for, else the suite's, else the mode's default. */
export function plannedRunsOf(
  options: { readonly runs?: number | undefined; readonly mode?: EvalRunMode | undefined },
  suite: { readonly runs?: number | undefined },
): number {
  const mode = options.mode ?? EvalRunMode.FastGate;
  const planned = options.runs ?? suite.runs ?? (mode === EvalRunMode.StabilityMeasurement ? 3 : 1);
  if (!Number.isInteger(planned) || planned < 1)
    throw new RangeError(`runs: a whole number from 1, got ${String(planned)}`);
  return planned;
}

/** How a run is asked to go: the part of the run options a plan reads. */
export interface PlanOptions {
  readonly mode?: EvalRunMode;
  readonly tier?: EvalTier;
  readonly runs?: number;
  readonly metamorphic?: boolean;
}

/** One case of a plan. */
export interface CasePlan {
  readonly name: string;
  /** The runs planned for it: k. */
  readonly runs: number;
  /** Its variants that run too (none unless the run is metamorphic). */
  readonly variants: number;
  /** Runs of the case itself plus runs of its variants: what the candidate executes. */
  readonly executions: number;
  /** Model judge calls planned: the judges of the suite and of the case that call a model, once per execution. */
  readonly judgeCalls: number;
}

/** What a run of one suite would do. */
export interface SuitePlan {
  readonly suite: string;
  readonly mode: EvalRunMode;
  readonly tier: EvalTier | undefined;
  /** The k of pass@k / pass^k. */
  readonly runsPerCase: number;
  readonly isMetamorphic: boolean;
  readonly cases: readonly CasePlan[];
  readonly executions: number;
  readonly judgeCalls: number;
  /** The upper bound: a fast gate stops a case at its first failure, so a run may do less. */
  readonly isUpperBound: true;
}

const modelJudgeCount = (classes: ReadonlySet<Class<object>>): number =>
  [...classes].filter((cls) => !isCodeJudge(checkedJudgeOf("eval plan", cls).meta)).length;

function casePlanOf(
  meta: EvalSuiteMeta,
  written: EvalCase,
  how: { readonly runs: number; readonly isMetamorphic: boolean },
): CasePlan {
  const variants = how.isMetamorphic ? (written.variants?.length ?? 0) : 0;
  const executions = how.runs * (1 + variants);
  const judges = new Set<Class<object>>([...meta.judges, ...(written.judges ?? [])]);
  return {
    name: written.name,
    runs: how.runs,
    variants,
    executions,
    judgeCalls: executions * modelJudgeCount(judges),
  };
}

/** The plan of one suite for the options a run is asked with; throws as the run does when `runs` is not a whole number from 1. */
export function planOfSuite(meta: EvalSuiteMeta, options: PlanOptions = {}): SuitePlan {
  const mode = options.mode ?? EvalRunMode.FastGate;
  const isMetamorphic = options.metamorphic ?? mode === EvalRunMode.StabilityMeasurement;
  const runs = plannedRunsOf(options, meta);
  const cases = casesOfTier(meta.cases, options.tier).map((written) =>
    casePlanOf(meta, written, { runs, isMetamorphic }),
  );
  return {
    suite: meta.name,
    mode,
    tier: options.tier,
    runsPerCase: runs,
    isMetamorphic,
    cases,
    executions: cases.reduce((sum, one) => sum + one.executions, 0),
    judgeCalls: cases.reduce((sum, one) => sum + one.judgeCalls, 0),
    isUpperBound: true,
  };
}
