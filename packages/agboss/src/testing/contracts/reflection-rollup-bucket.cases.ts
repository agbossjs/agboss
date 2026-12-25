import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import {
  deltaOf,
  everyBucket,
  feedbackOf,
  HOUR,
  HOUR_MS,
  LAST,
  latencyOf,
  metricsOf,
  nodeOf,
} from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's buckets (#1664): a delta adds, to whichever instance's store it
 * is given and however many are at once; the experiment slice and the shadow flag are part of the key.
 */

const ALL = { tenantId: "acme", scope: "primary" } as const;

const REFLECTION_BUCKET_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a delta makes its bucket, read back as written",
    run: async ({ first, second }) => {
      await first.recordRunDelta(
        deltaOf({
          metrics: metricsOf({
            totalRuns: 2,
            failedRuns: 1,
            totalSpendMicros: 500,
            durationBuckets: latencyOf({ 0: 1, [LAST]: 1 }),
            nodes: {
              triage: nodeOf(2, { toolSpins: 1, latencyBuckets: latencyOf({ 1: 2 }) }),
            },
            errorCodeCounts: { "tool.timeout": 1 },
          }),
        }),
      );

      const [bucket] = await second.queryBuckets(ALL);
      expect(bucket).toMatchObject({
        tenantId: "acme",
        bucketStartMs: HOUR,
        bucketWidthMs: HOUR_MS,
        workflow: "support",
        buildId: "build-1",
        profile: "default",
        experimentId: "",
        variantId: "",
        isShadowDryRun: false,
        totalRuns: 2,
        failedRuns: 1,
        totalSpendMicros: 500,
        durationBuckets: latencyOf({ 0: 1, [LAST]: 1 }),
        errorCodeCounts: { "tool.timeout": 1 },
        expiresAt: new Date(Date.UTC(2027, 0, 1)),
      });
      expect(bucket?.nodes).toEqual({
        triage: nodeOf(2, { toolSpins: 1, latencyBuckets: latencyOf({ 1: 2 }) }),
      });
    },
  },
  {
    name: "deltas of one key add counters, histograms, nodes by name and error codes",
    run: async ({ first, second }) => {
      await first.recordRunDelta(
        deltaOf({
          metrics: metricsOf({
            totalRuns: 1,
            pausesOpened: 2,
            queueWaitBuckets: latencyOf({ 0: 1 }),
            nodes: { triage: nodeOf(1, { inputTokens: 10 }), answer: nodeOf(1) },
            errorCodeCounts: { a: 1 },
          }),
        }),
      );
      await second.recordRunDelta(
        deltaOf({
          metrics: metricsOf({
            totalRuns: 2,
            pausesOpened: 1,
            pausesClosed: 2,
            queueWaitBuckets: latencyOf({ [LAST]: 4 }),
            nodes: { triage: nodeOf(3, { inputTokens: 5 }), extra: nodeOf(7) },
            errorCodeCounts: { a: 2, b: 1 },
          }),
        }),
      );

      const [bucket] = await first.queryBuckets(ALL);
      expect(bucket).toMatchObject({
        totalRuns: 3,
        pausesOpened: 3,
        pausesClosed: 2,
        queueWaitBuckets: latencyOf({ 0: 1, [LAST]: 4 }),
        errorCodeCounts: { a: 3, b: 1 },
      });
      expect(bucket?.nodes).toEqual({
        triage: nodeOf(4, { inputTokens: 15 }),
        answer: nodeOf(1),
        extra: nodeOf(7),
      });
    },
  },
  {
    name: "concurrent deltas of two instances to one bucket lose nothing",
    run: async ({ first, second }) => {
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          (index % 2 === 0 ? first : second).recordRunDelta(
            deltaOf({ metrics: metricsOf({ totalRuns: 1, nodes: { triage: nodeOf(1) } }) }),
          ),
        ),
      );

      const buckets = await first.queryBuckets(ALL);
      expect(buckets).toHaveLength(1);
      expect(buckets[0]?.totalRuns).toBe(20);
      expect(buckets[0]?.nodes.triage?.visits).toBe(20);
    },
  },
  {
    name: "the experiment, the variant, the shadow flag, the build, the profile, the hour, the width and the tenant each make a bucket of their own",
    run: async ({ first }) => {
      const overs = [
        {},
        { experimentId: "exp-1" },
        { experimentId: "exp-1", variantId: "b" },
        { isShadowDryRun: true },
        { buildId: "build-2" },
        { profile: "cheap" },
        { bucketStartMs: HOUR + HOUR_MS },
        { bucketWidthMs: 24 * HOUR_MS },
        { tenantId: "globex" },
      ];
      for (const over of overs) await first.recordRunDelta(deltaOf(over));

      expect(await everyBucket(first)).toHaveLength(overs.length);
    },
  },
  {
    name: "an hour and a day that start at one midnight stay two rows, the narrower first: a changed window corrupts neither",
    run: async ({ first, second }) => {
      const midnight = { bucketStartMs: Date.UTC(2026, 11, 23) };
      const day = { ...midnight, bucketWidthMs: 24 * HOUR_MS };
      await first.recordRunDelta(deltaOf({ ...day, metrics: metricsOf({ totalRuns: 5 }) }));
      await second.recordRunDelta(deltaOf({ ...midnight, metrics: metricsOf({ totalRuns: 1 }) }));
      await first.recordRunDelta(deltaOf({ ...day, metrics: metricsOf({ totalRuns: 7 }) }));
      await second.recordFeedbackDelta(feedbackOf({ ...midnight, feedbackNegative: 1 }));

      expect(
        (await first.queryBuckets(ALL)).map((one) => [
          one.bucketWidthMs,
          one.totalRuns,
          one.feedbackNegative,
        ]),
      ).toEqual([
        [HOUR_MS, 1, 1],
        [24 * HOUR_MS, 12, 0],
      ]);
    },
  },
  {
    name: "a bucket keeps the later expiry it was given",
    run: async ({ first, second }) => {
      await first.recordRunDelta(deltaOf({ expiresAt: new Date(Date.UTC(2027, 3, 1)) }));
      await second.recordRunDelta(deltaOf({ expiresAt: new Date(Date.UTC(2027, 1, 1)) }));

      const [bucket] = await first.queryBuckets(ALL);
      expect(bucket?.expiresAt).toEqual(new Date(Date.UTC(2027, 3, 1)));

      await second.recordRunDelta(deltaOf({ expiresAt: new Date(Date.UTC(2027, 5, 1)) }));
      expect((await first.queryBuckets(ALL))[0]?.expiresAt).toEqual(new Date(Date.UTC(2027, 5, 1)));
    },
  },
  {
    name: "a feedback adds its three counters to the bucket and nothing else",
    run: async ({ first, second }) => {
      await first.recordRunDelta(deltaOf());
      await second.recordFeedbackDelta(
        feedbackOf({ feedbackPositive: 2, feedbackNegative: 1, judgeHumanDisagreements: 3 }),
      );

      const [bucket] = await first.queryBuckets(ALL);
      expect(bucket).toMatchObject({
        totalRuns: 1,
        feedbackPositive: 2,
        feedbackNegative: 1,
        judgeHumanDisagreements: 3,
        succeededRuns: 1,
        failedRuns: 0,
      });
    },
  },
];

export const reflectionBucketCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_BUCKET_CASES;
