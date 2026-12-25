import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { LatencyBuckets } from "../../infrastructure/reflection-rollup-types.js";
import type { ContractCase } from "./define.js";
import {
  deltaOf,
  everyBucket,
  LAST,
  latencyOf,
  metricsOf,
  nodeOf,
  recordSample,
  sampleOf,
} from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's bounds (#1664): every bucket of a histogram, counters wider than 32 bits, a sum that stops at the largest whole number a
 * reader can hold, at most 200 names per bucket with the rest under `other`, one limit rule and one order of names in every store.
 */

/** Beyond a 32-bit column, signed or not. */
const WIDE = 2 ** 33;
/** What a bucket keeps by name: 200 nodes and 200 error codes. */
const NAMES = 200;

const REFLECTION_BOUND_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a histogram adds every one of its buckets: the run's, the queue wait's and a node's",
    run: async ({ first, second }) => {
      const up = latencyOf().map((_, bucket) => bucket + 1);
      const tens = up.map((count) => 10 * count);
      const down = [...up].reverse();
      const written = (
        durationBuckets: LatencyBuckets,
        queueWaitBuckets: LatencyBuckets,
        latencyBuckets: LatencyBuckets,
      ) => {
        const nodes = { triage: nodeOf(1, { latencyBuckets }) };
        return deltaOf({ metrics: metricsOf({ durationBuckets, queueWaitBuckets, nodes }) });
      };

      await first.recordRunDelta(written(up, down, tens));
      await second.recordRunDelta(written(tens, up, down));

      const [bucket] = await first.queryBuckets({ tenantId: "acme", scope: "primary" });
      expect(bucket?.durationBuckets).toEqual(up.map((count) => 11 * count));
      expect(bucket?.queueWaitBuckets).toEqual(up.map(() => up.length + 1));
      expect(bucket?.nodes.triage?.latencyBuckets).toEqual(
        up.map((count, at) => 10 * count + (down[at] ?? 0)),
      );
    },
  },
  {
    name: "counters, histograms, nodes, error codes and a sample's spend hold numbers beyond 32 bits",
    run: async ({ first, second }) => {
      const wide = metricsOf({
        totalRuns: WIDE,
        totalInputTokens: WIDE,
        totalSpendMicros: WIDE,
        durationBuckets: latencyOf({ 0: WIDE, [LAST]: WIDE }),
        nodes: {
          triage: nodeOf(WIDE, {
            spendMicros: WIDE,
            latencyBuckets: latencyOf({ 2: WIDE }),
          }),
        },
        errorCodeCounts: { "tool.timeout": WIDE },
      });
      const sample = sampleOf("wide", 1, { spendMicros: WIDE, durationMs: WIDE + 0.5 });
      await recordSample(first, sample, { metrics: wide });
      await second.recordRunDelta(deltaOf({ metrics: wide }));

      const [bucket] = await first.queryBuckets({ tenantId: "acme", scope: "primary" });
      expect(bucket).toMatchObject({
        totalRuns: 2 * WIDE,
        totalInputTokens: 2 * WIDE,
        totalSpendMicros: 2 * WIDE,
        durationBuckets: latencyOf({ 0: 2 * WIDE, [LAST]: 2 * WIDE }),
        errorCodeCounts: { "tool.timeout": 2 * WIDE },
      });
      expect(bucket?.nodes.triage).toEqual(
        nodeOf(2 * WIDE, {
          spendMicros: 2 * WIDE,
          latencyBuckets: latencyOf({ 2: 2 * WIDE }),
        }),
      );
      expect(await second.findAnomalyByExecutionId("acme", sample.executionId)).toMatchObject({
        spendMicros: WIDE,
        durationMs: WIDE + 0.5,
      });
    },
  },
  {
    name: "a sum beyond the largest safe whole number stops there, and the bucket stays readable",
    run: async ({ first, second }) => {
      const most = Number.MAX_SAFE_INTEGER;
      const metrics = metricsOf({
        totalInputTokens: most,
        queueWaitBuckets: latencyOf({ 0: most }),
        nodes: { triage: nodeOf(most) },
        errorCodeCounts: { a: most },
      });
      await first.recordRunDelta(deltaOf({ metrics }));
      await second.recordRunDelta(deltaOf({ metrics }));

      const [bucket] = await first.queryBuckets({ tenantId: "acme", scope: "primary" });
      expect(bucket).toMatchObject({
        totalInputTokens: most,
        queueWaitBuckets: latencyOf({ 0: most }),
        errorCodeCounts: { a: most },
      });
      expect(bucket?.nodes.triage?.visits).toBe(most);
    },
  },
  {
    name: "a bucket keeps its first 200 node names and error codes and counts every later one under other, losing no count",
    run: async ({ first, second }) => {
      const codes = Array.from({ length: NAMES + 10 }, (_, index) => `code-${String(index)}`);
      await first.recordRunDelta(
        deltaOf({
          metrics: metricsOf({
            errorCodeCounts: Object.fromEntries(codes.slice(0, NAMES - 1).map((code) => [code, 1])),
            nodes: Object.fromEntries(codes.map((code) => [code, nodeOf(1)])),
          }),
        }),
      );
      await second.recordRunDelta(
        deltaOf({
          metrics: metricsOf({
            errorCodeCounts: Object.fromEntries(codes.map((code) => [code, 1])),
            nodes: { "code-0": nodeOf(1), fresh: nodeOf(3) },
          }),
        }),
      );

      const [bucket] = await everyBucket(first);
      const counts = bucket?.errorCodeCounts ?? {};
      expect(Object.keys(counts)).toHaveLength(NAMES + 1);
      expect(counts).toMatchObject({ "code-0": 2, "code-199": 1, other: 10 });
      const nodes = bucket?.nodes ?? {};
      expect(Object.keys(nodes)).toHaveLength(NAMES + 1);
      expect(nodes["code-0"]).toEqual(nodeOf(2));
      expect(nodes.other).toEqual(nodeOf(13));
    },
  },
  {
    name: "a limit that is no whole number from 1 is refused by every read and sweep that takes one",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("a", 1));
      for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(first.listAnomalies({ tenantId: "acme", limit })).rejects.toBeInstanceOf(
          RangeError,
        );
        await expect(first.deleteExpiredBefore(new Date(0), limit)).rejects.toBeInstanceOf(
          RangeError,
        );
      }
      expect(await first.listAnomalies({ tenantId: "acme", limit: 1 })).toHaveLength(1);
    },
  },
  {
    name: "names outside ASCII come in the order of their UTF-8 bytes, never a language's or UTF-16's",
    run: async ({ first }) => {
      // U+FF5E is before U+1F600 in UTF-8 and after its surrogates in UTF-16
      const ordered = ["Z", "a", "z", "\u00e9", "\uff5e", "\u{1f600}"];
      for (const workflow of [...ordered].reverse())
        await first.recordRunDelta(deltaOf({ workflow }));

      expect((await everyBucket(first)).map((bucket) => bucket.workflow)).toEqual(ordered);
    },
  },
];

export const reflectionBoundCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_BOUND_CASES;
