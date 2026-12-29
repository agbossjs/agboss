import type { BudgetMeter } from "../../budgets/execution-budgets.js";
import type { FrameServices } from "../context/frame-services.js";

/** What a call that no budget refuses needs of the budgets: where its declared price counts, that it is spoken for, and its booking. */
export type PriceHolds = Pick<
  BudgetMeter,
  "bookOnce" | "countersNow" | "hold" | "releaseReservation"
>;

/**
 * `budgetServicesOf` for code no budget holds back (#1609): an undo, automatic or a side path's, and the reaction to a limit.
 * Its calls' declared prices are reserved and booked like any other's, and nothing is refused for them: there is no `breachIf`,
 * and a remote call claims no budget left, which would be $0 where the money has to go back.
 */
export const unrefusedBudgetServicesOf = (budgets: PriceHolds): Partial<FrameServices> => ({
  countersNow: (now) => budgets.countersNow(now),
  reserveBudget: (idempotencyKey, costUsd, counters) =>
    budgets.hold(idempotencyKey, costUsd, counters),
  releaseBudgetReservation: (idempotencyKey) => {
    budgets.releaseReservation(idempotencyKey);
  },
  bookOnce: (record, counters, idempotencyKey) =>
    budgets.bookOnce(record, counters, idempotencyKey),
});
