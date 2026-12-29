/**
 * Seeded experiments for the error and the power of `evaluateVariants` (#1665 B1, B2): two weeks of hourly traffic, every counter
 * drawn at its rate, and the hour of the first rollback. The evidence of a look is the most any look before it had, so a rollback
 * at the last look is a rollback at the first look that found it: a search over the looks finds that hour without making them all.
 */
import { evaluateVariants, type EvaluationInput } from "../../src/experiments/evaluator.js";
import type { ObservedHour } from "../../src/experiments/observation.js";
import { eventsOf, seededRandom } from "./seeded-random.js";

export const HOUR_MS = 3_600_000;
export const START_MS = Date.UTC(2026, 0, 5);
/** Fourteen days of hourly looks. */
export const LOOKS = 336;

export interface Traffic {
  readonly control: number;
  readonly variant: number;
  readonly variants: number;
}

/** The error rate of control and of the first variant; the other variants are like control. A variant may break at an hour. */
export interface Rates {
  readonly control: number;
  readonly variant: number;
  readonly breaksAt?: number;
}

export interface SimulatedExperiment {
  readonly control: readonly ObservedHour[];
  readonly variants: Readonly<Record<string, { readonly hours: readonly ObservedHour[] }>>;
}

/** An hour whose every rate is random: errors at `rate`; spins 3 %, guardrail blocks 5 %, stalled pauses 2 %; a wide spread of times. */
function hourOf(random: () => number, at: number, runs: number, rate: number): ObservedHour {
  const durationBuckets = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let run = 0; run < runs; run += 1) {
    const left = random();
    const bin = left < 0.5 ? 2 : left < 0.75 ? 3 : left < 0.9 ? 4 : left < 0.96 ? 5 : 6;
    durationBuckets[bin] = (durationBuckets[bin] ?? 0) + 1;
  }
  return {
    bucketStartMs: START_MS + at * HOUR_MS,
    totalRuns: runs,
    failedRuns: eventsOf(random, runs, rate),
    toolSpinRuns: eventsOf(random, runs, 0.03),
    guardrailBlockedRuns: eventsOf(random, runs, 0.05),
    stalledPauseRuns: eventsOf(random, runs, 0.02),
    pauseCohortRuns: runs,
    pausesOpened: 0,
    pausesClosed: 0,
    totalSpendMicros: runs * 1_000,
    durationBuckets,
  };
}

const HOURS = Array.from({ length: LOOKS }, (_, at) => at);

/** One experiment of `traffic` at `rates`, over every look. */
export function simulatedExperiment(
  random: () => number,
  traffic: Traffic,
  rates: Rates,
): SimulatedExperiment {
  const rateOf = (variant: number, at: number): number =>
    variant === 0 && at >= (rates.breaksAt ?? 0) ? rates.variant : rates.control;
  return {
    control: HOURS.map((at) => hourOf(random, at, traffic.control, rates.control)),
    variants: Object.fromEntries(
      Array.from({ length: traffic.variants }, (_, variant) => [
        `v${String(variant)}`,
        { hours: HOURS.map((at) => hourOf(random, at, traffic.variant, rateOf(variant, at))) },
      ]),
    ),
  };
}

/** What a look after `hours` hours sees. */
export const lookAt = (experiment: SimulatedExperiment, hours: number): EvaluationInput => ({
  nowMs: START_MS + hours * HOUR_MS,
  startedAtMs: START_MS,
  guardrails: {},
  criteria: {},
  control: experiment.control.slice(0, hours),
  variants: Object.fromEntries(
    Object.entries(experiment.variants).map(([id, one]) => [
      id,
      { hours: one.hours.slice(0, hours) },
    ]),
  ),
});

/** The variants a look after `hours` hours rolls back. */
export const rolledBackAt = (experiment: SimulatedExperiment, hours: number): readonly string[] =>
  Object.entries(evaluateVariants(lookAt(experiment, hours)))
    .filter(([, verdict]) => verdict.kind === "rollback")
    .map(([id]) => id);

/** Whether `variantId` is rolled back by a look after `hours` hours, keeping the whole experiment's family size. */
export const isRolledBackAt = (
  experiment: SimulatedExperiment,
  variantId: string,
  hours: number,
): boolean => {
  const variant = experiment.variants[variantId];
  if (variant === undefined) return false;
  const verdict = evaluateVariants({
    ...lookAt({ control: experiment.control, variants: { [variantId]: variant } }, hours),
    variantCount: Object.keys(experiment.variants).length,
  })[variantId];
  return verdict?.kind === "rollback";
};

/** How many of `count` experiments from `seed` roll `v0` back by hour `by`. */
export async function stoppedBy(
  seed: number,
  count: number,
  traffic: Traffic,
  rates: Rates,
  by: number,
): Promise<number> {
  const random = seededRandom(seed);
  let stopped = 0;
  for (let one = 0; one < count; one += 1) {
    const experiment = simulatedExperiment(random, traffic, rates);
    if (isRolledBackAt(experiment, "v0", by)) stopped += 1;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return stopped;
}

/** The first look that rolls `variantId` back; `undefined` when none of them does. */
export function firstRollbackOf(
  experiment: SimulatedExperiment,
  variantId: string,
): number | undefined {
  if (!rolledBackAt(experiment, LOOKS).includes(variantId)) return undefined;
  let before = 0;
  let found = LOOKS;
  while (found - before > 1) {
    const middle = Math.floor((before + found) / 2);
    if (rolledBackAt(experiment, middle).includes(variantId)) found = middle;
    else before = middle;
  }
  return found;
}

export interface Simulated {
  /** The share of the experiments that rolled any variant back within the two weeks. */
  readonly rolledBack: number;
  /** The hours after which the first variant was rolled back, ascending; only of the experiments that did. */
  readonly hours: readonly number[];
}

/**
 * `count` experiments from `seed`. With `isTimed` the hour of the first variant's rollback is searched for too. The event loop gets a
 * turn after each: a worker that computes for a minute on end loses vitest's call to it (#1587).
 */
export async function simulated(
  seed: number,
  count: number,
  traffic: Traffic,
  rates: Rates,
  isTimed = false,
): Promise<Simulated> {
  const random = seededRandom(seed);
  let rolled = 0;
  const hours: number[] = [];
  for (let one = 0; one < count; one += 1) {
    const experiment = simulatedExperiment(random, traffic, rates);
    if (rolledBackAt(experiment, LOOKS).length > 0) rolled += 1;
    const first = isTimed ? firstRollbackOf(experiment, "v0") : undefined;
    if (first !== undefined) hours.push(first);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { rolledBack: rolled / count, hours: hours.sort((a, b) => a - b) };
}
