import type { Class } from "../../components/injection.js";
import type { EvalCase } from "./cases.js";
import { EvalSuite, evalSuiteOf } from "./eval-suite.decorator.js";

/**
 * The suite as it runs on a hidden set (#1468): a class of its own with the suite's start, judges, tools and policy and only
 * the given cases — no dataset, no hidden-set reference of its own. The suite the project wrote is left as it is, so the
 * hidden records never become one of its cases and never reach the gate's own run of it.
 */

/** What the clone does not take over: the datasets and the pins of a hidden set. */
const NOT_TAKEN = new Set([
  "casesFrom",
  "datasetProblem",
  "holdoutReference",
  "holdoutBudget",
  "holdoutMaxGap",
  "cases",
]);

/** A class of the suite with only `cases`; none when `suite` is no `@EvalSuite`. */
export function hiddenSuiteOf(suite: Class, cases: readonly EvalCase[]): Class | undefined {
  const meta = evalSuiteOf(suite);
  if (meta === undefined) return undefined;
  const options = Object.fromEntries(Object.entries(meta).filter(([key]) => !NOT_TAKEN.has(key)));
  class HiddenSuite {
    readonly isHidden = true;
  }
  Object.defineProperty(HiddenSuite, "name", { value: suite.name });
  return EvalSuite({ ...options, cases } as never)(HiddenSuite);
}
