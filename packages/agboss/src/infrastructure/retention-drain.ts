import type { Expiry } from "./expiry.js";
import type { Clock } from "./clock.js";
import type { FrameworkLog } from "./logger.js";
import type { Milliseconds } from "../units/index.js";

/** The adaptive drain of the retention sweep (#1661): batches within a look's budget, the event loop yielded between them. */

/** What one look of the sweep may spend where a source names no `sweepBudgetPerTick`. */
const DEFAULT_BUDGET_MS = 2_000;

/** The looks in a row that spend the budget before `retention.sweep-budget-saturated` is logged. */
export const SATURATED_LOOKS_BEFORE_WARNING = 5;

/** What a source of the sweep names for its drain. */
interface DrainSources {
  readonly clock: Pick<Clock, "now">;
  readonly sweepBudgetPerTick?: Milliseconds | undefined;
  readonly log?: FrameworkLog | undefined;
}

/** A look's budget: when it ends, and how it reads the time (the application's own clock). */
export interface Budget {
  readonly endsAt: number;
  readonly now: () => number;
}

/** How many looks in a row spent the whole budget without catching up (per sources). */
const saturatedLooks = new WeakMap<DrainSources, number>();

export const budgetOf = (sources: DrainSources): Budget => {
  const now = () => sources.clock.now().getTime();
  return { endsAt: now() + (sources.sweepBudgetPerTick ?? DEFAULT_BUDGET_MS), now };
};

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * One kind of rows removed: asked again while it gives back a full batch and the budget of the look is left,
 * the event loop yielded between asks. Whether the budget ran out with rows still due, and what was removed in all.
 */
export async function drained(
  {
    remove,
    batch,
  }: { readonly remove: NonNullable<Expiry["remove"]>; readonly batch?: number | undefined },
  cutoff: Date,
  budget: Budget,
): Promise<{ readonly removed: number | undefined; readonly isCutShort: boolean }> {
  let total: number | undefined;
  // a removal that walks candidates it may keep asks between them, so one ask never outlives the look's budget (#1689)
  let wasStopped = false;
  const isOver = () => {
    const over = budget.now() >= budget.endsAt;
    wasStopped ||= over;
    return over;
  };
  for (;;) {
    const removed = await (batch === undefined ? remove(cutoff) : remove(cutoff, isOver));
    if (typeof removed === "number") total = (total ?? 0) + removed;
    // short of a batch: caught up, unless the removal read the budget as over and stopped there (#1689)
    if (batch === undefined || typeof removed !== "number" || removed < batch)
      return { removed: total, isCutShort: wasStopped };
    if (isOver()) return { removed: total, isCutShort: true };
    await yieldToLoop();
  }
}

/** Counts a look that spent its whole budget, and warns once five in a row did. */
export function noteLook(sources: DrainSources, isCutShort: boolean): void {
  const looks = isCutShort ? (saturatedLooks.get(sources) ?? 0) + 1 : 0;
  saturatedLooks.set(sources, looks);
  if (looks >= SATURATED_LOOKS_BEFORE_WARNING)
    sources.log?.warn(
      "retention.sweep-budget-saturated",
      `the retention sweep spent its whole budget (${String(sources.sweepBudgetPerTick ?? DEFAULT_BUDGET_MS)} ms) in ${String(looks)} looks in a row and is still behind: raise retention.sweepBudgetPerTick or shorten the runs' retention`,
      {},
    );
}
