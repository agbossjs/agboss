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

  async load(
    store: OutboundReservationStore | undefined,
    records: readonly ExecutionBudgetRecord[],
    knownTenantId: string | undefined,
    now: Date,
  ): Promise<void> {
    this.#stored = await storedReservationsOf(store, records, knownTenantId, now);
  }

  /**
   * Reserves a call's price in place of what is reserved under its key, once `breachOf` finds room for it; thrown is what
   * it finds else, and nothing changed. A key that reserves as much already is left as it is. What it returns undoes it.
   */
  reserve(
    idempotencyKey: string,
    costUsd: number,
    counters: readonly CostCounter[],
    breachOf: (extra: Spend) => Error | undefined,
  ): () => void {
    const wanted = reservedOf(costUsd, counters);
    const isReserved = [this.#local, this.#stored].some((held) =>
      covers(held.get(idempotencyKey), wanted),
    );
    if (!Number.isFinite(costUsd) || costUsd <= 0 || isReserved) return () => undefined;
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
    this.release(idempotencyKey);
    return () => {
      this.#local.delete(idempotencyKey);
      if (local !== undefined) this.#local.set(idempotencyKey, local);
      if (row !== undefined) stored.set(idempotencyKey, row);
    };
  }

  release(idempotencyKey: string): void {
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
