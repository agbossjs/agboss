import type { Class } from "../../components/injection.js";
import { throwIfViolated } from "../../graph/rule-error.js";
import type { EvalCase } from "../suite/cases.js";
import { evalSuiteOf, type EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { liveRunViolations } from "../suite/suite-rules.js";
import { casesOfTier } from "./case-labels.js";
import { workersOf, type EvalWorkers } from "./eval-workers.js";
import { plannedRunsOf, type PlanOptions } from "./plan.js";
import { EvalRunMode } from "./report.js";

/** What a run was asked for, resolved against its suite. */
export interface RunScope {
  readonly mode: EvalRunMode;
  readonly isMetamorphic: boolean;
  /** The k of pass@k / pass^k. */
  readonly planned: number;
  readonly covered: readonly EvalCase[];
  readonly workers: EvalWorkers;
}

/**
 * The scope of a run of a suite, a workflow's or a node's. What the run was asked for — `--runs`, its variants,
 * `--concurrency` — repeats a live effect as the suite's own `runs` would, so it is refused here, before anything
 * runs (`[eval.live-repeats-effect]`, #884).
 */
export function runScopeOf(
  application: Class,
  meta: EvalSuiteMeta,
  options: PlanOptions & Parameters<typeof workersOf>[0],
): RunScope {
  const mode = options.mode ?? EvalRunMode.FastGate;
  const isMetamorphic = options.metamorphic ?? mode === EvalRunMode.StabilityMeasurement;
  const planned = plannedRunsOf({ ...options, mode }, meta);
  const covered = casesOfTier(meta.cases, options.tier);
  const workers = workersOf(options);
  const hasVariants = isMetamorphic && covered.some((one) => (one.variants?.length ?? 0) > 0);
  throwIfViolated(
    liveRunViolations(application, meta, { runs: planned, hasVariants, concurrency: workers.size }),
  );
  return { mode, isMetamorphic, planned, covered, workers };
}

/**
 * Refuses a live suite that is to run `times` times — once per variant of a comparison, per profile of a matrix — before
 * the first of them: each run on its own is one, together they repeat its effects for real (`[eval.live-repeats-effect]`).
 */
export function refuseLiveRepeats(application: Class, suite: Class, times: number): void {
  const meta = evalSuiteOf(suite);
  if (meta === undefined || times < 2) return;
  throwIfViolated(liveRunViolations(application, meta, { runs: times, hasVariants: false }));
}
