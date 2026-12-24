import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import { idsOf, recordSample, sampleOf } from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's rings (#1664): each ring — of a tenant, workflow and kind, and of one experiment, variant and
 * shadow flag — holds its newest `anomalyReservoirPerBucket`, however many instances write at once.
 */
const REFLECTION_RING_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a ring holds its newest samples: the oldest go first, an id breaking a tie",
    run: async ({ first }) => {
      const size = { anomalyReservoirPerBucket: 3 };
      for (const [id, minute] of [
        ["a", 5],
        ["b", 1],
        ["c", 3],
        ["d", 3],
        ["e", 2],
      ] as const)
        await recordSample(first, sampleOf(id, minute), size);

      expect(await idsOf(first)).toEqual(["a", "d", "c"]);
    },
  },
  {
    name: "each tenant, workflow and kind has a ring of its own",
    run: async ({ first }) => {
      const size = { anomalyReservoirPerBucket: 1 };
      await recordSample(first, sampleOf("a", 1), size);
      await recordSample(first, sampleOf("b", 2, { bucketKind: "negative-feedback" }), size);
      await recordSample(first, sampleOf("c", 3, { workflow: "billing" }), size);
      await recordSample(first, sampleOf("d", 4, { tenantId: "globex" }), size);
      await recordSample(first, sampleOf("e", 5), size);

      expect(await idsOf(first)).toEqual(["e", "c", "b"]);
      expect(await idsOf(first, { tenantId: "globex" })).toEqual(["d"]);
    },
  },
  {
    name: "a canary's and a shadow run's samples have rings of their own: they never push out a primary one, nor each other's",
    run: async ({ first, second }) => {
      const size = { anomalyReservoirPerBucket: 2 };
      await recordSample(first, sampleOf("p-1", 1), size);
      // no experiment and the empty one are the same slice
      await recordSample(first, sampleOf("p-2", 2, { experimentId: "" }), size);
      for (const [slice, over] of [
        ["b", { experimentId: "exp-1", variantId: "b" }],
        ["c", { experimentId: "exp-1", variantId: "c" }],
        ["x", { experimentId: "exp-2", variantId: "b" }],
        ["m", { experimentId: "exp-1", variantId: "b", isShadowDryRun: true }],
        ["s", { isShadowDryRun: true }],
      ] as const)
        for (const minute of [3, 4, 5])
          await recordSample(second, sampleOf(`${slice}-${String(minute)}`, minute, over), size);

      expect(await idsOf(first, { scope: "primary" })).toEqual(["p-2", "p-1"]);
      expect([...(await idsOf(first))].sort()).toEqual([
        "b-4",
        "b-5",
        "c-4",
        "c-5",
        "p-1",
        "p-2",
        "x-4",
        "x-5",
      ]);
      expect([...(await idsOf(first, { scope: "shadow-only" }))].sort()).toEqual([
        "m-4",
        "m-5",
        "s-4",
        "s-5",
      ]);
      await recordSample(first, sampleOf("p-3", 6), size);
      expect(await idsOf(first, { scope: "primary" })).toEqual(["p-3", "p-2"]);
    },
  },
  {
    name: "concurrent writes of two instances never overshoot the ring",
    run: async ({ first, second }) => {
      await Promise.all(
        Array.from({ length: 30 }, (_, index) =>
          recordSample(
            index % 2 === 0 ? first : second,
            sampleOf(`s-${String(index).padStart(2, "0")}`, index),
            { anomalyReservoirPerBucket: 5 },
          ),
        ),
      );

      expect(await idsOf(first)).toEqual(["s-29", "s-28", "s-27", "s-26", "s-25"]);
    },
  },
];

export const reflectionRingCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_RING_CASES;
