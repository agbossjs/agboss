/**
 * The slots of `every` (#1615 Q1): multiples of the interval since 1970-01-01T00:00Z — the same on every pod with no
 * stored anchor, so a fake clock gives the same slots. A cadence that must follow the wall clock is a `cron`.
 */

/** The first slot strictly after `after` (epoch ms). */
export const nextEverySlot = (every: number, after: number): number =>
  (Math.floor(after / every) + 1) * every;
