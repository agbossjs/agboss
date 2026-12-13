import type { CheckProblem } from "./check-problems.js";
import type { GateCheck, GateDataTarget } from "./gate-check.js";
import { GATES_FILE, type GatesPolicy, type Trigger } from "./gates-policy.js";

/**
 * `[gate.period-budget-needs-store]` (#726, decision 20): a limit per period (`eval.maxSpendPerPeriod`, or the trigger's
 * own `maxSpendPerPeriod`) is summed from a ledger, and a ledger needs a place every run of the period writes to — a
 * policy that names a limit and no `spendStore` would count each runner's spend alone. Policy data only: `$0`, no module
 * loaded, so `--pr` runs it too.
 */

/** Whether the trigger meets a limit per period. */
export const hasPeriodLimit = (policy: GatesPolicy, trigger: Trigger): boolean =>
  policy.eval?.maxSpendPerPeriod !== undefined ||
  policy.gates?.[trigger]?.maxSpendPerPeriod !== undefined;

export function periodBudgetProblems(target: GateDataTarget): Promise<readonly CheckProblem[]> {
  const { policy, trigger } = target;
  if (policy === undefined || !hasPeriodLimit(policy, trigger) || policy.spendStore !== undefined)
    return Promise.resolve([]);
  return Promise.resolve([
    {
      file: GATES_FILE,
      code: "gate.period-budget-needs-store",
      message: `maxSpendPerPeriod limits the ${trigger} gate's evals and ${GATES_FILE} names no spendStore to keep the period's spend in: add spendStore: { kind: local-disk } (a persistent runner) or { kind: s3, bucket: <name> } (runners that share nothing)`,
    },
  ]);
}

/** The check, as `GATE_CHECKS` lists it: declared by a limit, run as data under `--pr` too. */
export const PERIOD_BUDGET_CHECK: GateCheck = {
  name: "period-budget",
  stage: "gate",
  declaredBy: hasPeriodLimit,
  run: periodBudgetProblems,
  runAsData: periodBudgetProblems,
};
