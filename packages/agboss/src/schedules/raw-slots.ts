/**
 * The raw slots of a cadence (#1615), a `cron` or an `every`: what a schedule asks before its calendar has a say. Slots
 * are epoch-ms instants, strictly rising. A span is counted, never stepped through: a pod that comes back after a long
 * outage has as many missed slots as the outage had minutes.
 */

/** The slots of a span: how many, and the latest of them. */
export interface SlotSpan {
  readonly count: number;
  readonly latest: number | undefined;
}

export interface RawSlots {
  /** The first slot strictly after an instant; `undefined` when the cadence has none. */
  next(after: number): number | undefined;
  /** The slots after `after`, up to and including `upTo`. */
  within(after: number, upTo: number): SlotSpan;
}
