import type { Class } from "../components/injection.js";
import { currentShadowRun, shadowScopeOf, type ShadowRun } from "../experiments/shadow-run.js";
import { BudgetScope } from "../budgets/budget.js";
import {
  accountOf,
  budgetKeyOf,
  budgetsOfExecution,
  counterOf,
  type ApplicationBudgets,
  type ExecutionBudgetRecord,
  type ExecutionKeys,
} from "../budgets/budget-check.js";
import {
  budgetExceededErrorOf,
  exhaustedUnitOf,
  limitOf,
  limitsOf,
  spendOfUsage,
} from "../budgets/budget-spend.js";
import {
  reservationCounterKey,
  reservedByCounterOf,
  storedReservationsOf,
} from "../budgets/budget-reservations.js";

/** The budget of a variant's shadow runs, in place of every production one. */
export const SHADOW_BUDGET = "shadow-experiment";

/**
 * The one budget of a shadow run (#1665): its variant's `maxSpendUsd`, counted over every shadow of the variant in a ledger scope
 * of its own. No budget of the application, the tenant or the execution counts it, and none can be exhausted by it.
 */
const shadowBudgetOf = (shadow: ShadowRun): ExecutionBudgetRecord => ({
  budget: { name: SHADOW_BUDGET },
  scope: BudgetScope.Execution,
  key: shadowScopeOf(shadow),
  maxSpend: shadow.maxSpendUsd,
});

/**
 * Opens the budgets of a new execution: the limits of each read once (in `inFrame`, where the
 * execution's `ExecutionContext` can be read) and kept in the ledger as the last known limits, then
 * every counter read — one exhausted rejects the execution before its first step. A shadow run opens its variant's alone.
 */
export async function openBudgets(
  application: ApplicationBudgets,
  workflow: Class,
  keys: ExecutionKeys,
  inFrame: <T>(work: () => Promise<T>) => Promise<T>,
  claimed: readonly ExecutionBudgetRecord[],
): Promise<readonly ExecutionBudgetRecord[]> {
  const shadow = currentShadowRun();
  if (shadow !== undefined) return admitted(application, [shadowBudgetOf(shadow)]);
  const records = await applicationRecordsOf(application, workflow, keys, inFrame);
  return admitted(application, [...records, ...claimed], keys.tenantId);
}

/** The records of every application budget the execution counts against, the limits of each read once. */
async function applicationRecordsOf(
  application: ApplicationBudgets,
  workflow: Class,
  keys: ExecutionKeys,
  inFrame: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<readonly ExecutionBudgetRecord[]> {
  const records: ExecutionBudgetRecord[] = [];
  for (const { type, meta } of budgetsOfExecution(application, workflow)) {
    const limit = await limitsOf(application.resolve(type), meta, inFrame);
    records.push({
      budget: { name: meta.name },
      scope: meta.scope,
      ...(meta.period === undefined ? {} : { period: meta.period }),
      key: budgetKeyOf(meta.scope, keys),
      ...limit,
    });
  }
  return records;
}

/** `records`, once every counter is read: one exhausted rejects the execution; admitted, the limits are kept as the last known. */
async function admitted(
  application: Pick<ApplicationBudgets, "ledger" | "clock" | "outboundCalls">,
  records: readonly ExecutionBudgetRecord[],
  tenantId?: string,
): Promise<readonly ExecutionBudgetRecord[]> {
  const now = application.clock.now();
  const reserved = reservedByCounterOf(
    await storedReservationsOf(application.outboundCalls, records, tenantId, now),
  );
  for (const record of records) {
    const counter = counterOf(record, now);
    const raw = spendOfUsage(await application.ledger.findUsageByCounter(counter));
    const held = reserved.get(reservationCounterKey(counter)) ?? 0;
    const used = { usd: raw.usd + held, tokens: raw.tokens };
    const unit = exhaustedUnitOf(record, used);
    if (unit !== undefined)
      throw budgetExceededErrorOf(record, used, unit, { path: [], executionSpent: 0, usage: [] });
  }
  // kept only once the execution is admitted: a refused request leaves no trace
  for (const record of records)
    await application.ledger.saveLimit(accountOf(record), limitOf(record));
  return records;
}
