import { type PassCounts, type PassRateInterval } from "./drift-types.js";

/** The 97.5th percentile of the standard normal: the two-sided 95 % interval. */
const Z = 1.96;

/** `passed` and `executed` as the whole numbers they must be; anything else is refused, never rounded. */
export function checkedCounts(counts: PassCounts): PassCounts {
  const { passed, executed } = counts;
  if (!Number.isSafeInteger(executed) || executed < 0)
    throw new RangeError(`executed is a whole number from 0, got ${String(executed)}`);
  if (!Number.isSafeInteger(passed) || passed < 0 || passed > executed)
    throw new RangeError(
      `passed is a whole number from 0 to executed (${String(executed)}), got ${String(passed)}`,
    );
  return counts;
}

/** Whether a pass rate's interval lies wholly under another's: the upper bound under the other's lower, the bounds touching not enough. */
export const isIntervalBelow = (low: PassRateInterval, high: PassRateInterval): boolean =>
  low.upper < high.lower;

/**
 * The 95 % Wilson score interval of a pass rate (#866): exact enough at a handful of runs and at 0 or all of them,
 * where the normal interval is a point. No run executed says nothing: `0` to `1`.
 */
export function wilsonInterval(counts: PassCounts): PassRateInterval {
  const { passed, executed } = checkedCounts(counts);
  if (executed === 0) return { lower: 0, upper: 1 };
  const rate = passed / executed;
  const square = Z * Z;
  const scale = 1 + square / executed;
  const centre = (rate + square / (2 * executed)) / scale;
  const spread =
    (Z * Math.sqrt((rate * (1 - rate)) / executed + square / (4 * executed * executed))) / scale;
  return { lower: Math.max(0, centre - spread), upper: Math.min(1, centre + spread) };
}
