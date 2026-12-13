/** Where a candidate profile stands against the base on the axes a model choice is made on (#1476, #864). */

/** The base's own row, or how a candidate compares with it. */
export enum ParetoStatus {
  Base = "base",
  /** No worse on any axis, better on at least one. */
  Dominates = "dominates",
  /** No better on any axis, worse on at least one. */
  Dominated = "dominated",
  /** The same on every axis. */
  Equal = "equal",
  /** Better on one axis, worse on another. */
  Tradeoff = "tradeoff",
  /** A profile that did not finish: no verdict is drawn from part of its data. */
  Incomplete = "incomplete",
}

/** The axes: quality is the share of cases whose pass^k holds (more is better); the others are less is better. */
export interface ParetoAxes {
  readonly quality: number;
  readonly usd: number;
  readonly tokens: number;
  readonly latencyP50Ms: number | null;
}

const EPSILON = 1e-9;

/** +1 when `now` is better than `before`, -1 when worse, 0 when the same; `higherIsBetter` says which way better lies. */
function sideOf(before: number, now: number, higherIsBetter: boolean): number {
  if (Math.abs(now - before) <= EPSILON) return 0;
  const change = Math.sign(now - before);
  return higherIsBetter ? change : -change;
}

/** The latency axis: a latency one side does not have is no axis. */
function latencySideOf(base: ParetoAxes, candidate: ParetoAxes): number | undefined {
  return base.latencyP50Ms === null || candidate.latencyP50Ms === null
    ? undefined
    : sideOf(base.latencyP50Ms, candidate.latencyP50Ms, false);
}

/** The candidate against the base. */
export function paretoOf(base: ParetoAxes, candidate: ParetoAxes): ParetoStatus {
  const sides = [
    sideOf(base.quality, candidate.quality, true),
    sideOf(base.usd, candidate.usd, false),
    sideOf(base.tokens, candidate.tokens, false),
    latencySideOf(base, candidate),
  ];
  const isBetter = sides.includes(1);
  const isWorse = sides.includes(-1);
  if (isBetter && isWorse) return ParetoStatus.Tradeoff;
  if (isBetter) return ParetoStatus.Dominates;
  return isWorse ? ParetoStatus.Dominated : ParetoStatus.Equal;
}
