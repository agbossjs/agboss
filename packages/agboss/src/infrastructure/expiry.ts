/** One kind of rows: what they are, how they are removed before a cutoff, and how long they stay. */
export interface Expiry {
  readonly what: string;
  /** Removes the rows older than the cutoff; the number removed when the store counts them (`deleteExpired`). */
  readonly remove: ((cutoff: Date) => Promise<number> | Promise<void>) | undefined;
  readonly retention: number | undefined;
  /**
   * A removal that takes at most this many rows at a time (#1661): while one look gives back that many, the sweep asks
   * again — yielding the event loop between asks — until it comes back short (caught up) or the look's budget
   * (`sweepBudgetPerTick`) is spent. Left out: asked once per look.
   */
  readonly batch?: number | undefined;
}
