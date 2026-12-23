import { normalCdf, normalQuantile } from "./normal.js";

/** How much of the error budget a look at the data may spend (#1665): little early (`obrien-fleming`) or evenly (`pocock`). */
export type SpendingFunction = "obrien-fleming" | "pocock";

/**
 * The error spent by the time `fraction` (`0..1`) of the planned information is in — Lan–DeMets: O'Brien–Fleming
 * `2 − 2 Φ(z_{1−α/2} / √t)`, Pocock `α ln(1 + (e − 1) t)`. `0` before anything, all of `alpha` at `1`.
 */
export function spentAlpha(kind: SpendingFunction, alpha: number, fraction: number): number {
  if (!(fraction >= 0 && fraction <= 1))
    throw new RangeError(`an information fraction is from 0 to 1, got ${String(fraction)}`);
  if (fraction === 0) return 0;
  return kind === "pocock"
    ? alpha * Math.log(1 + (Math.E - 1) * fraction)
    : 2 - 2 * normalCdf(normalQuantile(1 - alpha / 2) / Math.sqrt(fraction));
}

/** What each look may spend: the error spent by it less the error spent by the look before; the fractions never go back. */
export function stepAlphas(
  kind: SpendingFunction,
  alpha: number,
  fractions: readonly number[],
): number[] {
  let before = 0;
  return fractions.map((fraction) => {
    const spent = spentAlpha(kind, alpha, fraction);
    if (spent < before)
      throw new RangeError("the information fractions of the looks never go back");
    const step = spent - before;
    before = spent;
    return step;
  });
}
