/**
 * Holm's step-down adjustment (#1665): the p-values sorted up, each times the number of hypotheses not yet rejected before
 * it, never below the one before, at most `1`. Keys are the variants; a tie is ordered by key, so the result is the same
 * whatever order the caller built the record in.
 */
export function adjustedByHolm(pValues: Readonly<Record<string, number>>): Record<string, number> {
  const sorted = Object.entries(pValues).sort(([a, pa], [b, pb]) => pa - pb || (a < b ? -1 : 1));
  const adjusted: Record<string, number> = {};
  let floor = 0;
  sorted.forEach(([key, p], rank) => {
    floor = Math.max(floor, Math.min(1, (sorted.length - rank) * p));
    adjusted[key] = floor;
  });
  return Object.fromEntries(Object.keys(pValues).map((key) => [key, adjusted[key] ?? 1]));
}

/** The hypotheses Holm rejects at `alpha` (family-wise), in the order the caller gave them. */
export function holmRejections(pValues: Readonly<Record<string, number>>, alpha: number): string[] {
  const adjusted = adjustedByHolm(pValues);
  return Object.keys(pValues).filter((key) => (adjusted[key] ?? 1) <= alpha);
}
