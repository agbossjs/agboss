import type { Stratum } from "./statistics.js";

/**
 * Always-valid evidence that one rate is higher than another by more than a limit (#1665, ADR-0048): a test that may be looked at
 * after every hour, for as long as the experiment runs, and is wrong with probability at most `alpha` over ALL the looks together.
 *
 * Each hour with runs on both sides is one block. Against the null `rate(variant) − rate(control) <= limit` the block's evidence for
 * a chosen alternative `(c, v)` is the likelihood ratio
 *
 * `p_c(control's runs) · p_v(variant's runs) / (p_c°(control's runs) · p_v°(variant's runs))`
 *
 * with `(c°, v°)` the point of the null nearest to `(c, v)` in the block's Kullback–Leibler divergence. Its expectation is at most 1
 * under every rate the null allows, a different one each hour included (Turner & Grünwald, "Exact anytime-valid confidence
 * intervals for contingency tables and beyond", arXiv:2203.09785, Theorem 2; the null is a closed convex set). The alternative of an hour is
 * chosen from the hours before it, so the product over the hours — and the mean of several such products — starts at 1 and never
 * grows in expectation; Ville's inequality bounds the chance that it EVER reaches `1 / alpha` by `alpha`. No normal
 * approximation is made: 5 runs an hour at 2 % errors is as exact as 500. The looks are between blocks, never inside one, so
 * only an hour that is over counts.
 *
 * A part of the stake is kept back and put in at every hour (`stakeOf`), so evidence lost early — the first hours' alternatives are
 * guesses, and a variant may be sound for ten days and break on the eleventh — is not to be won back first. Stakes that add up to 1
 * keep the expectation at 1.
 */

/** How far beyond the limit the alternatives are: the evidence is the mean over them, so a small and a gross excess are both found. */
const EXCESSES = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.4, 0.8] as const;

/** What control's rate is taken to be before its first run: one event in twenty, as if seen over ten runs. */
const PRIOR = { events: 0.5, runs: 10 } as const;

/** A rate no outcome is impossible at. */
const LEAST_RATE = 0.001;

/** Closer to 0 or 1 than this the edge is not searched. */
const NEAR_ZERO = 1e-9;

const clamped = (rate: number): number => Math.min(1 - LEAST_RATE, Math.max(LEAST_RATE, rate));

/** `events` of `runs` under `rate`, as a log-likelihood relative to `other`. */
const logRatio = (events: number, runs: number, rate: number, other: number): number =>
  events * Math.log(rate / other) + (runs - events) * Math.log((1 - rate) / (1 - other));

/**
 * Control's rate at the point of the null's edge `variant = control + limit` nearest to `(c, v)`, `v > c + limit`: the divergence
 * is convex along the edge and its slope changes sign between `c` and `v − limit` (where both rates are rates), so a bisection
 * finds it.
 */
function nearestOnEdge(hour: Stratum, c: number, v: number, limit: number): number {
  let low = Math.max(c, -limit + NEAR_ZERO);
  let high = Math.min(v - limit, 1 - NEAR_ZERO);
  for (let step = 0; step < 40; step += 1) {
    const at = (low + high) / 2;
    const slope =
      (hour.controlRuns * (at - c)) / (at * (1 - at)) +
      (hour.variantRuns * (at + limit - v)) / ((at + limit) * (1 - at - limit));
    if (slope < 0) low = at;
    else high = at;
  }
  return (low + high) / 2;
}

/** What part of the stake is put in at the `at`-th matched hour (from 0): a half, a sixth, a twelfth … adding up to 1. */
const stakeOf = (at: number): number => 1 / ((at + 1) * (at + 2));

/** What is kept back after `count` hours. */
const keptBack = (count: number): number => 1 / (count + 1);

/** `log(exp(a) + b)`, with no overflow of `exp(a)`. */
const logPlus = (a: number, b: number): number => {
  const log = Math.log(b);
  const most = Math.max(a, log);
  return most + Math.log1p(Math.exp(Math.min(a, log) - most));
};

/** The mean of `exp(logs)`. */
function meanOfExp(logs: readonly number[]): number {
  return logs.reduce((sum, log) => sum + Math.exp(log), 0) / logs.length;
}

/**
 * The most evidence any look over `hours` — oldest first — has had against `rate(variant) − rate(control) <= limit`: `1` with
 * nothing seen. The null is rejected at `alpha` when it is `1 / alpha` or more. `limit` may be negative (non-inferiority).
 */
export function evidenceOver(hours: readonly Stratum[], limit: number): number {
  const logs = EXCESSES.map(() => Number.NEGATIVE_INFINITY);
  let matched = 0;
  let events: number = PRIOR.events;
  let runs: number = PRIOR.runs;
  let most = 1;
  for (const hour of hours) {
    if (hour.controlRuns > 0 && hour.variantRuns > 0) {
      const c = clamped(events / runs);
      const stake = stakeOf(matched);
      EXCESSES.forEach((excess, at) => {
        const before = logPlus(logs[at] ?? 0, stake);
        logs[at] = before;
        const v = clamped(c + limit + excess);
        // an alternative the clamp pushed back into the null bets nothing in this hour
        if (v <= c + limit) return;
        const near = nearestOnEdge(hour, c, v, limit);
        logs[at] =
          before +
          logRatio(hour.controlEvents, hour.controlRuns, c, near) +
          logRatio(hour.variantEvents, hour.variantRuns, v, near + limit);
      });
      matched += 1;
      most = Math.max(most, keptBack(matched) + meanOfExp(logs));
    }
    events += hour.controlEvents;
    runs += hour.controlRuns;
  }
  return most;
}

/**
 * The lower end of the always-valid confidence sequence of `rate(variant) − rate(control)` at `1 − alpha`: the greatest limit the
 * hours reject, found by bisection; `-1` when they reject none. Of every look the best counts (the running intersection).
 */
export function lowerBoundOf(hours: readonly Stratum[], alpha: number): number {
  let low = -1;
  let high = 1;
  for (let step = 0; step < 20; step += 1) {
    const middle = (low + high) / 2;
    if (evidenceOver(hours, middle) >= 1 / alpha) low = middle;
    else high = middle;
  }
  return low;
}

/** The rates above the limit that the one-sided evidence is the mean over: from just above it to nearly every run. */
const SHARES = [0.1, 0.25, 0.5, 0.75, 0.95] as const;

/**
 * The evidence that a rate is over `limit`, with no control to compare with: the mean over fixed alternatives of the likelihood
 * ratio against `limit`. It is a product over single runs, so it may be looked at after every run, inside an hour too.
 */
export function evidenceOfRate(events: number, runs: number, limit: number): number {
  if (limit >= 1) return 1;
  const least = clamped(limit);
  return meanOfExp(
    SHARES.map((share) => logRatio(events, runs, clamped(limit + share * (1 - limit)), least)),
  );
}
