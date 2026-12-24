import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import {
  deltaOf,
  everyBucket,
  feedbackOf,
  HOUR,
  metricsOf,
  sampleOf,
} from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's reservoir (#1664): a sample is kept as given, each ring — of a tenant, workflow and
 * kind, and of one experiment, variant and shadow flag — holds its newest `anomalyReservoirPerBucket`, however many
 * instances write at once, and `0` keeps none.
 */

const idsOf = async (
  store: ReflectionRollupRepository,
  more: Partial<Parameters<ReflectionRollupRepository["listAnomalies"]>[0]> = {},
): Promise<readonly string[]> =>
  (
    await store.listAnomalies({ tenantId: "acme", scope: "include-canaries", limit: 100, ...more })
  ).map((sample) => sample.anomalyId);

const REFLECTION_ANOMALY_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a sample is kept as given, its optional fields as given or absent",
    run: async ({ first, second }) => {
      const full = sampleOf("a-1", 3, {
        ownerId: "ann",
        experimentId: "exp-1",
        variantId: "b",
        isShadowDryRun: true,
        primaryNode: "triage",
        errorCode: "tool.spin",
        spinPattern: "ping-pong",
        maskedPreviewPayload: "sealed:abc",
      });
      await first.recordRunDelta(deltaOf(), full);
      await first.recordRunDelta(deltaOf(), sampleOf("a-2", 4));

      expect(await second.findAnomalyByExecutionId("acme", "exec-a-1")).toEqual(full);
      expect(await second.findAnomalyByExecutionId("acme", "exec-a-2")).toEqual(
        sampleOf("a-2", 4, { isShadowDryRun: false }),
      );
    },
  },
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
        await first.recordRunDelta(deltaOf(size), sampleOf(id, minute));

      expect(await idsOf(first)).toEqual(["a", "d", "c"]);
    },
  },
  {
    name: "each tenant, workflow and kind has a ring of its own",
    run: async ({ first }) => {
      const size = { anomalyReservoirPerBucket: 1 };
      await first.recordRunDelta(deltaOf(size), sampleOf("a", 1));
      await first.recordRunDelta(
        deltaOf(size),
        sampleOf("b", 2, { bucketKind: "negative-feedback" }),
      );
      await first.recordRunDelta(deltaOf(size), sampleOf("c", 3, { workflow: "billing" }));
      await first.recordRunDelta(deltaOf(size), sampleOf("d", 4, { tenantId: "globex" }));
      await first.recordRunDelta(deltaOf(size), sampleOf("e", 5));

      expect(await idsOf(first)).toEqual(["e", "c", "b"]);
      expect(await idsOf(first, { tenantId: "globex" })).toEqual(["d"]);
    },
  },
  {
    name: "a canary's and a shadow run's samples have rings of their own: they never push out a primary one, nor each other's",
    run: async ({ first, second }) => {
      const size = { anomalyReservoirPerBucket: 2 };
      await first.recordRunDelta(deltaOf(size), sampleOf("p-1", 1));
      // no experiment and the empty one are the same slice
      await first.recordRunDelta(deltaOf(size), sampleOf("p-2", 2, { experimentId: "" }));
      for (const [slice, over] of [
        ["b", { experimentId: "exp-1", variantId: "b" }],
        ["c", { experimentId: "exp-1", variantId: "c" }],
        ["x", { experimentId: "exp-2", variantId: "b" }],
        ["m", { experimentId: "exp-1", variantId: "b", isShadowDryRun: true }],
        ["s", { isShadowDryRun: true }],
      ] as const)
        for (const minute of [3, 4, 5])
          await second.recordRunDelta(
            deltaOf(size),
            sampleOf(`${slice}-${String(minute)}`, minute, over),
          );

      expect(await idsOf(first, { scope: "primary" })).toEqual(["p-2", "p-1"]);
      expect([...(await idsOf(first))].sort()).toEqual(
        ["b-4", "b-5", "c-4", "c-5", "p-1", "p-2", "x-4", "x-5"],
      );
      expect([...(await idsOf(first, { scope: "shadow-only" }))].sort()).toEqual(
        ["m-4", "m-5", "s-4", "s-5"],
      );
      await first.recordRunDelta(deltaOf(size), sampleOf("p-3", 6));
      expect(await idsOf(first, { scope: "primary" })).toEqual(["p-3", "p-2"]);
    },
  },
  {
    name: "an experiment and a variant select the samples of their slice",
    run: async ({ first }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("p", 1));
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("b", 2, { experimentId: "exp-1", variantId: "b" }),
      );
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("c", 3, { experimentId: "exp-1", variantId: "c" }),
      );
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("x", 4, { experimentId: "exp-2", variantId: "b" }),
      );

      expect(await idsOf(first, { experimentId: "exp-1" })).toEqual(["c", "b"]);
      expect(await idsOf(first, { variantId: "b" })).toEqual(["x", "b"]);
      expect(await idsOf(first, { experimentId: "exp-1", variantId: "b" })).toEqual(["b"]);
      expect(await idsOf(first, { experimentId: "exp-1", scope: "primary" })).toEqual([]);
    },
  },
  {
    name: "concurrent writes of two instances never overshoot the ring",
    run: async ({ first, second }) => {
      await Promise.all(
        Array.from({ length: 30 }, (_, index) =>
          (index % 2 === 0 ? first : second).recordRunDelta(
            deltaOf({ anomalyReservoirPerBucket: 5 }),
            sampleOf(`s-${String(index).padStart(2, "0")}`, index),
          ),
        ),
      );

      expect(await idsOf(first)).toEqual(["s-29", "s-28", "s-27", "s-26", "s-25"]);
    },
  },
  {
    name: "a ring of 0 keeps no sample, and its delta is still counted",
    run: async ({ first }) => {
      await first.recordRunDelta(
        deltaOf({ anomalyReservoirPerBucket: 0, metrics: metricsOf({ totalRuns: 1 }) }),
        sampleOf("a"),
      );

      expect(await idsOf(first)).toEqual([]);
      expect((await everyBucket(first))[0]?.totalRuns).toBe(1);
    },
  },
  {
    name: "a sample with the id of a kept one replaces it",
    run: async ({ first, second }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("a", 1, { spendMicros: 1 }));
      await second.recordRunDelta(deltaOf(), sampleOf("a", 2, { spendMicros: 2 }));

      expect(
        (await first.listAnomalies({ tenantId: "acme", scope: "include-canaries", limit: 9 })).map(
          (one) => one.spendMicros,
        ),
      ).toEqual([2]);
    },
  },
  {
    name: "a feedback keeps its sample in the same ring",
    run: async ({ first }) => {
      await first.recordFeedbackDelta(
        feedbackOf(),
        sampleOf("a", 1, { bucketKind: "negative-feedback" }),
      );
      await first.recordFeedbackDelta(
        feedbackOf({ anomalyReservoirPerBucket: 0 }),
        sampleOf("b", 2, { bucketKind: "negative-feedback" }),
      );

      expect(await idsOf(first, { bucketKind: "negative-feedback" })).toEqual(["a"]);
    },
  },
  {
    name: "a read of samples comes newest first, to its limit, by kind, workflow and time",
    run: async ({ first }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("a", 1));
      await first.recordRunDelta(deltaOf(), sampleOf("b", 2, { bucketKind: "cycle-saturation" }));
      await first.recordRunDelta(deltaOf(), sampleOf("c", 3, { workflow: "billing" }));
      await first.recordRunDelta(deltaOf(), sampleOf("d", 4));

      expect(await idsOf(first)).toEqual(["d", "c", "b", "a"]);
      expect(await idsOf(first, { limit: 2 })).toEqual(["d", "c"]);
      expect(await idsOf(first, { bucketKind: "tool-spin" })).toEqual(["d", "c", "a"]);
      expect(await idsOf(first, { workflow: "billing" })).toEqual(["c"]);
      expect(await idsOf(first, { sinceMs: HOUR + 2 * 60_000 })).toEqual(["d", "c", "b"]);
    },
  },
  {
    name: "the default scope is the primary one, a shadow run's sample is read only by the shadow scope",
    run: async ({ first, second }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("control", 1));
      await first.recordRunDelta(deltaOf(), sampleOf("live", 2, { isShadowDryRun: false }));
      await first.recordRunDelta(deltaOf(), sampleOf("canary", 3, { experimentId: "exp-1" }));
      await first.recordRunDelta(deltaOf(), sampleOf("dry", 4, { isShadowDryRun: true }));
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("mirror", 5, { experimentId: "exp-1", isShadowDryRun: true }),
      );

      expect(await idsOf(second, { scope: undefined })).toEqual(["live", "control"]);
      expect(await idsOf(second, { scope: "primary" })).toEqual(["live", "control"]);
      expect(await idsOf(second, { scope: "include-canaries" })).toEqual([
        "canary",
        "live",
        "control",
      ]);
      expect(await idsOf(second, { scope: "shadow-only" })).toEqual(["mirror", "dry"]);
      expect(await idsOf(second, { scope: "shadow-only", limit: 1 })).toEqual(["mirror"]);
    },
  },
  {
    name: "the primary scope leaves out the samples of an experiment",
    run: async ({ first }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("a", 1));
      await first.recordRunDelta(deltaOf(), sampleOf("b", 2, { experimentId: "" }));
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("c", 3, { experimentId: "exp-1", variantId: "b" }),
      );

      expect(await idsOf(first, { scope: "primary" })).toEqual(["b", "a"]);
      expect(await idsOf(first, { scope: "include-canaries" })).toEqual(["c", "b", "a"]);
    },
  },
  {
    name: "the sample of an execution is its newest, and of its tenant only",
    run: async ({ first }) => {
      await first.recordRunDelta(deltaOf(), sampleOf("a", 1, { executionId: "run-1" }));
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("b", 2, { executionId: "run-1", bucketKind: "negative-feedback" }),
      );
      await first.recordRunDelta(
        deltaOf(),
        sampleOf("c", 3, { tenantId: "globex", executionId: "run-1" }),
      );

      expect((await first.findAnomalyByExecutionId("acme", "run-1"))?.anomalyId).toBe("b");
      expect((await first.findAnomalyByExecutionId("globex", "run-1"))?.anomalyId).toBe("c");
      expect(await first.findAnomalyByExecutionId("acme", "run-2")).toBeUndefined();
    },
  },
];

export const reflectionAnomalyCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_ANOMALY_CASES;
