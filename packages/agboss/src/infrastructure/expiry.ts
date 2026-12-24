/** Whether a look of the sweep has spent its budget: a store that walks candidates asks between them, and stops. */
export type IsSweepOver = () => boolean;

/** One kind of rows: what they are, how they are removed before a cutoff, and how long they stay. */
export interface Expiry {
  readonly what: string;
  /**
   * Removes the rows older than the cutoff; the number removed when the store counts them (`deleteExpired`). `isOver` is
   * given to a removal in batches (`batch`).
   */
  readonly remove:
    ((cutoff: Date, isOver?: IsSweepOver) => Promise<number> | Promise<void>) | undefined;
  readonly retention: number | undefined;
  /**
   * A removal that takes at most this many rows at a time (#1661): while one look gives back that many, the sweep asks
   * again — yielding the event loop between asks — until it comes back short (caught up) or the look's budget
   * (`sweepBudgetPerTick`) is spent. Left out: asked once per look.
   */
  readonly batch?: number | undefined;
  /** How many due rows the asks since the last read left because nothing says they are this application's (#1689); reading it starts again at 0. */
  readonly notOurs?: (() => number) | undefined;
}
