import type { RawSlots } from "./raw-slots.js";

/**
 * The slots of `every` (#1615 Q1): multiples of the interval since 1970-01-01T00:00Z — the same on every pod with no
 * stored anchor, so a fake clock gives the same slots. A cadence that must follow the wall clock is a `cron`.
 */
export const everySlots = (every: number): RawSlots => ({
  next: (after) => (Math.floor(after / every) + 1) * every,
  within(after, upTo) {
    const last = Math.floor(upTo / every);
    const count = Math.max(last - Math.floor(after / every), 0);
    return { count, latest: count === 0 ? undefined : last * every };
  },
});
