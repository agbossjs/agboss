import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import { HOUR, HOUR_MS, LONG_AFTER, recordSample, sampleOf } from "./reflection-rollup-data.js";

/** The reflection rollup contract's expiry (#1664): the sweep removes what ran out, buckets first, to its limit. */

const idsOf = async (store: ReflectionRollupRepository): Promise<readonly string[]> =>
  (await store.listAnomalies({ tenantId: "acme", scope: "primary", limit: 100 })).map(
    (sample) => sample.anomalyId,
  );

const REFLECTION_EXPIRY_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "deleteExpiredBefore removes the buckets and samples that expired by now, to its limit, and counts them",
    run: async ({ first, second }) => {
      const countedUntil = new Date(Date.UTC(2027, 0, 20));
      const at = (day: number): Date => new Date(Date.UTC(2027, 0, day));
      await recordSample(first, sampleOf("a", 1, { expiresAt: at(2) }), {
        countedUntil,
        bucketStartMs: HOUR,
        expiresAt: at(1),
      });
      await recordSample(first, sampleOf("b", 2, { expiresAt: at(4) }), {
        countedUntil,
        bucketStartMs: HOUR + HOUR_MS,
        expiresAt: at(3),
      });
      await recordSample(first, sampleOf("c", 3, { expiresAt: at(9) }), {
        countedUntil,
        bucketStartMs: HOUR + 2 * HOUR_MS,
        expiresAt: at(9),
      });

      // the rows that count a run once stay to the end here (`countedUntil`): they have a case of their own
      // the buckets go first: two expired buckets use the whole limit, the expired sample waits
      expect(await second.deleteExpiredBefore(at(3), 2)).toBe(2);
      expect(await second.queryBuckets({ scope: "primary" })).toHaveLength(1);
      expect(await idsOf(second)).toEqual(["c", "b", "a"]);
      expect(await second.deleteExpiredBefore(at(3), 10)).toBe(1);
      expect(await idsOf(second)).toEqual(["c", "b"]);
      expect(await second.deleteExpiredBefore(at(4), 10)).toBe(1);
      expect(await idsOf(second)).toEqual(["c"]);
      expect(await second.deleteExpiredBefore(at(4), 10)).toBe(0);
      expect(await second.deleteExpiredBefore(LONG_AFTER, 10)).toBe(5);
      expect(await second.queryBuckets({ scope: "primary" })).toEqual([]);
      expect(await idsOf(second)).toEqual([]);
    },
  },
];

export const reflectionExpiryCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_EXPIRY_CASES;
