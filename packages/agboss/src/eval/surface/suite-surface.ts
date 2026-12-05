import { surfaceOf, SurfaceKind, itemIdOf, type Surface } from "../../trust/surface.js";
import { tokenName, type ServiceEntry } from "../../components/injection.js";
import type { EvalSuiteMeta } from "../suite/eval-suite.decorator.js";
import { canonicalOptionsOf, runnableClassOf, type SurfaceContext } from "./context.js";

/**
 * The protected surface of a suite's policy (#1466): the verdict rules every case of it runs under.
 * It holds no set of cases, no case tier and no file path: a deleted case is `orphaned` in the ledger and
 * a lowered tier is in that case's own surface, so two branches that touch different cases merge with no
 * fork (#1467 AC12, decision 37).
 */

/** Optional policy a suite may carry that is protected as soon as it exists (slices, Pareto budgets, the holdout binding). */
const OPTIONAL_PROTECTED = [
  "slices",
  "sliceTolerance",
  "driftMinSamples",
  "pareto",
  "ratchetNoiseFloor",
  "maxCostDelta",
  "maxTokenDelta",
  "maxLatencyDelta",
  "maxRetryRate",
  "holdoutReference",
  "holdoutMaxGap",
  "holdoutBudget",
] as const;

/** The surface of the policy of one suite. */
export function suitePolicySurfaceOf(
  meta: Pick<
    EvalSuiteMeta,
    | "name"
    | "start"
    | "target"
    | "toolEvalMode"
    | "sandbox"
    | "modelProvider"
    | "beforeAttempt"
    | "afterAttempt"
    | "judges"
    | "tools"
    | "runs"
    | "cascade"
    | "slices"
    | "sliceTolerance"
    | "driftMinSamples"
    | "pareto"
    | "ratchetNoiseFloor"
    | "holdoutReference"
    | "holdoutMaxGap"
    | "holdoutBudget"
  >,
  context: SurfaceContext = {},
): Surface {
  const extras = Object.fromEntries(
    Object.entries(meta).filter(([key]) => OPTIONAL_PROTECTED.some((one) => one === key)),
  );
  return surfaceOf(
    SurfaceKind.SuitePolicy,
    itemIdOf.suitePolicy(meta.name),
    {
      // what is evaluated
      start: meta.start,
      target: meta.target,
      toolEvalMode: meta.toolEvalMode,
      // the services a node's tools run over in `Sandbox` mode, each with its source
      sandbox: meta.sandbox?.map((one) => sandboxPartOf(one, context)),
      modelProvider: meta.modelProvider,
      // the checks every case runs under
      judges: meta.judges,
      tools: meta.tools,
      beforeAttempt: meta.beforeAttempt,
      afterAttempt: meta.afterAttempt,
      runs: meta.runs,
      cascade: meta.cascade,
      ...extras,
    },
    canonicalOptionsOf(context),
  );
}

/** A sandbox entry: a class with its source digest, or a value bound to its token. */
function sandboxPartOf(entry: ServiceEntry, context: SurfaceContext): unknown {
  if (typeof entry === "function") return runnableClassOf(entry, context);
  return { provide: tokenName(entry.provide), useValue: entry.useValue };
}
