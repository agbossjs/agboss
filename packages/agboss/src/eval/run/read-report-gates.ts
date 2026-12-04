import { z } from "zod";
import { EvalParetoMetric } from "./compare-gates.js";

/** The parts of a run artifact that read what the gates beyond the cases kept (#864): numbers, cohorts, budgets, policy. */

const count = z.number().int().nonnegative();

/** A case's `metrics`: what it cost and how it went per executed run. */
export const MetricsSchema = z.looseObject({
  usd: z.number(),
  tokens: z.number(),
  latencyMs: z.number().optional(),
  retryRate: z.number(),
});

/** A comparison's `slices`: the pass rate of each cohort on both sides. */
export const SlicesSchema = z.array(
  z.looseObject({
    cohort: z.string(),
    cases: count,
    baselineRate: z.number(),
    candidateRate: z.number(),
    tolerance: z.number(),
    isRegressed: z.boolean(),
  }),
);

/** A comparison's `pareto`: the budgets the run is over. */
export const ParetoBreachesSchema = z.array(
  z.looseObject({
    metric: z.enum(EvalParetoMetric),
    baseline: z.number().optional(),
    candidate: z.number(),
    limit: z.number(),
  }),
);

/** A run's `policy`: what its suite said of the gate, resolved. */
export const PolicySchema = z.looseObject({
  sliceTolerance: z.number(),
  driftMinSamples: z.number().optional(),
  pareto: z
    .looseObject({
      maxCostDelta: z.number().optional(),
      maxTokenDelta: z.number().optional(),
      maxLatencyDelta: z.number().optional(),
      maxRetryRate: z.number().optional(),
    })
    .optional(),
  ratchetNoiseFloor: z.looseObject({ cost: z.number(), tokens: z.number(), latency: z.number() }),
});
