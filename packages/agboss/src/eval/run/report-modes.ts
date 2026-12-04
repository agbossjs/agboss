/** How a suite is run and why a case ran fewer runs than planned (#864): the two closed sets a run artifact names. */

/**
 * How a suite is run (#864). `FastGate` (the default of a local or pull-request run) stops a case as
 * soon as its gate is decisively violated: the first failed run ends its `1..k`, a failed variant
 * ends the variants, and a failed case runs no variants. `StabilityMeasurement` (`--mode stability`)
 * runs every planned repetition and every variant, so an intermittent failure shows as instability.
 */
export enum EvalRunMode {
  FastGate = "fast-gate",
  StabilityMeasurement = "stability",
}

/** Why a case ran fewer runs than it planned. */
export enum EvalStopReason {
  /** A run failed: pass^k is decided (false); the runs left were not run. */
  FastGateFailed = "fast-gate-failed",
  /** The suite's `--max-spend` / `--max-tokens` was reached: the runs left were not run (`eval.budget-exceeded`). */
  BudgetExceeded = "budget-exceeded",
}
