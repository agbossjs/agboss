import { counterKeyOf, type CostCounter } from "../infrastructure/cost-ledger.repository.js";
import type { ExecutionBudgetRecord } from "./budget-check.js";
import {
  reservedUsdFor,
  storedReservationsOf,
  type OutboundReservationStore,
  type ReservedCall,
} from "./budget-reservations.js";
import type { Spend } from "./budget-spend.js";

/** Whether `entry` reserves at least `wanted`, in every counter of it. */
const covers = (entry: ReservedCall | undefined, wanted: ReservedCall): boolean =>
  entry !== undefined &&
  entry.usd >= wanted.usd &&
  [...wanted.counters].every((counter) => entry.counters.has(counter));

/** What a call's price reserves. */
const reservedOf = (usd: number, counters: readonly CostCounter[]): ReservedCall => ({
  usd,
  counters: new Set(counters.map(counterKeyOf)),
});

const EMPTY_RELEASED: ReadonlySet<string> = new Set();

/**
 * Holds a `BudgetMeter`'s stored and local outbound-call price reservations (#1843).
 */
export class ReservationHold {
  #stored = new Map<string, ReservedCall>();
  readonly #local = new Map<string, ReservedCall>();
  /** The keys released since the last `load` began. */
  #releasedMeanwhile = new Set<string>();

  async load(
    store: OutboundReservationStore | undefined,
    records: readonly ExecutionBudgetRecord[],
    knownTenantId: string | undefined,
    now: Date,
  ): Promise<void> {
    const released = new Set<string>();
    this.#releasedMeanwhile = released;
    const stored = await storedReservationsOf(store, records, knownTenantId, now);
    // a call that ended as the rows were read is booked, or is not to be: its row is out of date
    for (const id of released) stored.delete(id);
    this.#stored = stored;
  }

  /**
   * Reserves a call's price in place of what is reserved under its key, once `breachOf` finds room for it; thrown is what
   * it finds else, and nothing changed. A key that reserves as much already needs no room; the pass holds it itself from now on,
   * for its row may be gone at the next read. What it returns undoes it.
   */
  reserve(
    idempotencyKey: string,
    costUsd: number,
    counters: readonly CostCounter[],
    breachOf: (extra: Spend) => Error | undefined,
  ): () => void {
    const wanted = reservedOf(costUsd, counters);
    const local = this.#local.get(idempotencyKey);
    if (!Number.isFinite(costUsd) || costUsd <= 0 || covers(local, wanted)) return () => undefined;
    if (covers(this.#stored.get(idempotencyKey), wanted)) {
      this.#local.set(idempotencyKey, wanted);
      return () => {
        this.#restoreLocal(idempotencyKey, local);
      };
    }
    const putBack = this.#setAside(idempotencyKey);
    const breach = breachOf({ usd: costUsd, tokens: 0 });
    if (breach !== undefined) {
      putBack();
      throw breach;
    }
    this.#local.set(idempotencyKey, wanted);
    return putBack;
  }

  /**
   * Takes what is reserved under the key away; what it returns puts it back, in place of what was reserved since. A row
   * read from the store meanwhile is newer than the one taken away, and stays.
   */
  #setAside(idempotencyKey: string): () => void {
    const [stored, local] = [this.#stored, this.#local.get(idempotencyKey)];
    const row = stored.get(idempotencyKey);
    this.#local.delete(idempotencyKey);
    stored.delete(idempotencyKey);
    return () => {
      this.#restoreLocal(idempotencyKey, local);
      if (row !== undefined) stored.set(idempotencyKey, row);
    };
  }

  #restoreLocal(idempotencyKey: string, before: ReservedCall | undefined): void {
    if (before === undefined) this.#local.delete(idempotencyKey);
    else this.#local.set(idempotencyKey, before);
  }

  release(idempotencyKey: string): void {
    this.#releasedMeanwhile.add(idempotencyKey);
    this.#local.delete(idempotencyKey);
    this.#stored.delete(idempotencyKey);
  }

  forCounter(counterKey: string): number {
    // a row read before its new attempt was claimed reserves less than this pass does for that attempt: ours counts
    const outdated = [...this.#local]
      .filter(([id, own]) => !covers(this.#stored.get(id), own))
      .map(([id]) => id);
    const stored = new Map(this.#stored);
    for (const id of outdated) stored.delete(id);
    return reservedUsdFor(counterKey, stored, this.#local, EMPTY_RELEASED);
  }
}
