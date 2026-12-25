import type { Class } from "../../components/injection.js";
import { HoldoutRefusal, HoldoutUnavailableError } from "../holdout/refusal.js";
import type { EvalCase, EvalCaseOf } from "./cases.js";
import {
  EvalSuite,
  evalSuiteOf,
  type EvalNodeSuiteOptions,
  type EvalSuiteCommon,
  type EvalSuiteMeta,
} from "./eval-suite.decorator.js";
import { workflowModeOf } from "./suite-mode.js";

/**
 * The suite as it runs on a hidden set (#1468): a class of its own with the suite's start or target, judges, tools and policy,
 * and only the given cases. What it carries over is an allow-list — each option named below and no other — so that nothing that
 * reads a dataset, pins a hidden set or writes to disk (a cassette in record mode) is ever inherited. A suite that records a
 * cassette is refused (`eval.holdout-unavailable`): its hidden prompts and answers would land in the repository's tree. The
 * suite the project wrote is left as it is, so the hidden records never become one of its cases.
 */

/** The options every clone carries, written one by one: the allow-list. */
function commonOf(meta: EvalSuiteMeta): EvalSuiteCommon {
  return {
    name: meta.name,
    judges: meta.judges,
    cascade: meta.cascade,
    ...(meta.description === undefined ? {} : { description: meta.description }),
    ...(meta.tools === undefined ? {} : { tools: meta.tools }),
    ...(meta.modelProvider === undefined ? {} : { modelProvider: meta.modelProvider }),
    ...(meta.beforeAttempt === undefined ? {} : { beforeAttempt: meta.beforeAttempt }),
    ...(meta.afterAttempt === undefined ? {} : { afterAttempt: meta.afterAttempt }),
    ...(meta.runs === undefined ? {} : { runs: meta.runs }),
    ...policyOf(meta),
  };
}

/** The values and the gate's policy of the suite, carried over. */
function policyOf(meta: EvalSuiteMeta): Partial<EvalSuiteCommon> {
  return {
    ...(meta.tenant === undefined ? {} : { tenant: meta.tenant }),
    ...(meta.execution === undefined ? {} : { execution: meta.execution }),
    ...(meta.slices === undefined ? {} : { slices: meta.slices }),
    ...(meta.sliceTolerance === undefined ? {} : { sliceTolerance: meta.sliceTolerance }),
    ...(meta.pareto === undefined ? {} : { pareto: meta.pareto }),
    ...(meta.ratchetNoiseFloor === undefined ? {} : { ratchetNoiseFloor: meta.ratchetNoiseFloor }),
  };
}

/**
 * How the suite meets what lies outside, as the clone carries it: never a cassette. The mode of a suite of a workflow is
 * written out, so one that only names a `toolCassette` is refused like one that names `Cassette`, never run in another mode.
 */
function worldOf(meta: EvalSuiteMeta): Pick<EvalNodeSuiteOptions, "toolEvalMode" | "sandbox"> {
  return {
    ...(meta.start === undefined ? {} : { toolEvalMode: workflowModeOf(meta) }),
    ...(meta.toolEvalMode === undefined ? {} : { toolEvalMode: meta.toolEvalMode }),
    ...(meta.sandbox === undefined ? {} : { sandbox: meta.sandbox }),
  };
}

/** Whether the suite's model cassette can write: any mode but replay (an unset one records on a miss). */
const recordsCassette = (meta: EvalSuiteMeta): boolean =>
  meta.modelCassette !== undefined && meta.modelCassette.mode !== "replay";

/** A class of the suite with only `cases` and no cassette; a class that is no `@EvalSuite`, or a suite with neither a start nor a target, is refused (`run-failed`). */
export function hiddenSuiteOf(suite: Class, cases: readonly EvalCase[]): Class {
  const meta = evalSuiteOf(suite);
  if (meta === undefined) throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  if (recordsCassette(meta))
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RecordsCassette });
  class HiddenSuite {
    readonly isHidden = true;
  }
  Object.defineProperty(HiddenSuite, "name", { value: suite.name });
  const common = commonOf(meta);
  if (meta.target !== undefined)
    return EvalSuite({ ...common, ...worldOf(meta), target: meta.target, cases })(HiddenSuite);
  if (meta.start === undefined)
    throw new HoldoutUnavailableError({ reason: HoldoutRefusal.RunFailed });
  return EvalSuite({
    ...common,
    ...worldOf(meta),
    start: meta.start,
    cases: cases as readonly EvalCaseOf<InstanceType<Class>>[],
  })(HiddenSuite);
}
