import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type {
  LatencyBuckets,
  ReflectionAnomalySample,
  ReflectionBucketMetrics,
  ReflectionFeedbackDelta,
  ReflectionRollupDelta,
} from "../../infrastructure/reflection-rollup-types.js";
import type { ContractCase } from "./define.js";
import {
  deltaOf,
  everyBucket,
  feedbackOf,
  metricsOf,
  nodeOf,
  recordFeedbackSample,
  recordSample,
  sampleOf,
} from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's refusals (#1664): what is no delta rejects with `reflection.invalid-delta` before anything
 * is written — `assertReflectionWrite` of `@agboss/core/stores` is the check — so no counter of a bucket is ever poisoned.
 */

const refused = { code: "reflection.invalid-delta" };
const NO_COUNTS = [
  ["negative", -1],
  ["NaN", Number.NaN],
  ["infinite", Number.POSITIVE_INFINITY],
  ["fractional", 0.5],
  ["too large", Number.MAX_SAFE_INTEGER + 1],
] as const;

/** A histogram as a caller in plain JS can hand one over: of any length. */
const histogram = (counts: readonly number[]): LatencyBuckets => {
  const made: number[] & LatencyBuckets = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  made.splice(0, made.length, ...counts);
  return made;
};

/** `value` under the own name `name`, `__proto__` included. */
const named = <T>(name: string, value: T): Record<string, T> => Object.fromEntries([[name, value]]);

/** Refused by both, and the store holds what it held: nothing. */
async function refusesRun(
  store: ReflectionRollupRepository,
  over: Partial<ReflectionRollupDelta>,
): Promise<void> {
  await expect(recordSample(store, sampleOf("a"), over)).rejects.toMatchObject(refused);
  expect(await everyBucket(store)).toEqual([]);
  expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toEqual([]);
}

async function refusesFeedback(
  store: ReflectionRollupRepository,
  over: Partial<ReflectionFeedbackDelta>,
): Promise<void> {
  await expect(recordFeedbackSample(store, sampleOf("a"), over)).rejects.toMatchObject(refused);
  expect(await everyBucket(store)).toEqual([]);
  expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toEqual([]);
}

/** Refused for its sample: `over` makes the sample differ from what its delta was built of. */
async function refusesSample(
  store: ReflectionRollupRepository,
  over: Partial<ReflectionAnomalySample>,
): Promise<void> {
  const sample = sampleOf("a", 1, { executionId: "run-a" });
  await expect(
    store.recordRunDelta(deltaOf({ rootExecutionId: "run-a" }), { ...sample, ...over }),
  ).rejects.toMatchObject(refused);
  await expect(
    store.recordFeedbackDelta(feedbackOf({ rootExecutionId: "run-a" }), { ...sample, ...over }),
  ).rejects.toMatchObject(refused);
  expect(await everyBucket(store)).toEqual([]);
  expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toEqual([]);
}

const metrics = (more: Partial<ReflectionBucketMetrics>): Partial<ReflectionRollupDelta> => ({
  metrics: metricsOf(more),
});

const REFLECTION_REFUSED_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  ...NO_COUNTS.map(([what, value]) => ({
    name: `a ${what} counter, spend, node counter, error count or histogram entry is refused`,
    run: async ({ first }: { readonly first: ReflectionRollupRepository }) => {
      await refusesRun(first, metrics({ totalRuns: value }));
      await refusesRun(first, metrics({ totalSpendMicros: value }));
      await refusesRun(first, metrics({ durationBuckets: [0, 0, 0, 0, 0, 0, 0, 0, value] }));
      await refusesRun(first, metrics({ nodes: { triage: nodeOf(1, { spendMicros: value }) } }));
      await refusesRun(
        first,
        metrics({
          nodes: { triage: nodeOf(1, { latencyBuckets: [value, 0, 0, 0, 0, 0, 0, 0, 0] }) },
        }),
      );
      await refusesRun(first, metrics({ errorCodeCounts: { "tool.timeout": value } }));
      await refusesFeedback(first, { feedbackNegative: value });
      await refusesFeedback(first, { feedbackPositive: value });
      await refusesFeedback(first, { judgeHumanDisagreements: value });
    },
  })),
  {
    name: "a histogram of other than nine buckets is refused",
    run: async ({ first }) => {
      await refusesRun(first, metrics({ durationBuckets: histogram([1, 0, 0, 0, 0, 0, 0, 0]) }));
      await refusesRun(
        first,
        metrics({ queueWaitBuckets: histogram([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }),
      );
      await refusesRun(
        first,
        metrics({ nodes: { triage: nodeOf(1, { latencyBuckets: histogram([]) }) } }),
      );
    },
  },
  {
    name: "a width that is not positive and an expiry that is no date are refused",
    run: async ({ first }) => {
      for (const bucketWidthMs of [0, -1, Number.NaN]) {
        await refusesRun(first, { bucketWidthMs });
        await refusesFeedback(first, { bucketWidthMs });
      }
      await refusesRun(first, { expiresAt: new Date(Number.NaN) });
      await refusesFeedback(first, { expiresAt: new Date(Number.NaN) });
    },
  },
  {
    name: "a node or an error code named like the prototype is refused, and no prototype changes",
    run: async ({ first }) => {
      for (const name of ["__proto__", "constructor", "prototype"]) {
        await refusesRun(first, metrics({ nodes: named(name, nodeOf(1)) }));
        await refusesRun(first, metrics({ errorCodeCounts: named(name, 1) }));
      }
      expect(Object.keys(Object.prototype)).toEqual([]);
    },
  },
  {
    name: "a sample with a spend or a duration that is no such number, or an Invalid Date, is refused with its delta",
    run: async ({ first }) => {
      for (const [, spendMicros] of NO_COUNTS) await refusesSample(first, { spendMicros });
      for (const durationMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])
        await refusesSample(first, { durationMs });
      await refusesSample(first, { recordedAt: new Date(Number.NaN) });
      await refusesSample(first, { expiresAt: new Date(Number.NaN) });
    },
  },
  {
    name: "a sample of another tenant, run, workflow or slice than its delta is refused, and nobody finds it",
    run: async ({ first, second }) => {
      await refusesSample(first, { tenantId: "globex" });
      await refusesSample(first, { executionId: "run-other" });
      await refusesSample(first, { workflow: "billing" });
      await refusesSample(first, { experimentId: "exp-1" });
      await refusesSample(first, { variantId: "b" });
      await refusesSample(first, { isShadowDryRun: true });

      expect(await second.listAnomalies({ tenantId: "globex", limit: 9 })).toEqual([]);
    },
  },
  {
    name: "a run with no id, no phase or no date until which it counts once is refused",
    run: async ({ first }) => {
      await refusesRun(first, { rootExecutionId: "" });
      await refusesFeedback(first, { rootExecutionId: "" });
      await refusesRun(first, { countedUntil: new Date(Number.NaN) });
      // a caller in plain JS
      await refusesRun(first, JSON.parse('{"runPhase":"paused"}') as object);
    },
  },
  {
    name: "a refused delta leaves the bucket it would have added to as it was",
    run: async ({ first, second }) => {
      await first.recordRunDelta(deltaOf());
      await expect(
        second.recordRunDelta(deltaOf(metrics({ totalRuns: 1, failedRuns: -1 }))),
      ).rejects.toMatchObject(refused);

      expect((await first.queryBuckets({ scope: "primary" })).map((one) => one.totalRuns)).toEqual([
        1,
      ]);
    },
  },
];

export const reflectionRefusedCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_REFUSED_CASES;
