import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import {
  everyBucket,
  HOUR,
  idsOf,
  metricsOf,
  recordFeedbackSample,
  recordSample,
  sampleOf,
} from "./reflection-rollup-data.js";

/** The reflection rollup contract's samples (#1664): kept as given, read by kind, workflow, time, scope and slice, newest first. */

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
      await recordSample(first, full);
      await recordSample(first, sampleOf("a-2", 4));

      expect(await second.findAnomalyByExecutionId("acme", "exec-a-1")).toEqual(full);
      expect(await second.findAnomalyByExecutionId("acme", "exec-a-2")).toEqual(
        sampleOf("a-2", 4, { isShadowDryRun: false }),
      );
    },
  },
  {
    name: "an experiment and a variant select the samples of their slice",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("p", 1));
      await recordSample(first, sampleOf("b", 2, { experimentId: "exp-1", variantId: "b" }));
      await recordSample(first, sampleOf("c", 3, { experimentId: "exp-1", variantId: "c" }));
      await recordSample(first, sampleOf("x", 4, { experimentId: "exp-2", variantId: "b" }));

      expect(await idsOf(first, { experimentId: "exp-1" })).toEqual(["c", "b"]);
      expect(await idsOf(first, { variantId: "b" })).toEqual(["x", "b"]);
      expect(await idsOf(first, { experimentId: "exp-1", variantId: "b" })).toEqual(["b"]);
      expect(await idsOf(first, { experimentId: "exp-1", scope: "primary" })).toEqual([]);
    },
  },
  {
    name: "a ring of 0 keeps no sample, and its delta is still counted",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("a"), {
        anomalyReservoirPerBucket: 0,
        metrics: metricsOf({ totalRuns: 1 }),
      });

      expect(await idsOf(first)).toEqual([]);
      expect((await everyBucket(first))[0]?.totalRuns).toBe(1);
    },
  },
  {
    name: "a sample with the id of a kept one replaces it",
    run: async ({ first, second }) => {
      const negative = { bucketKind: "negative-feedback" } as const;
      await recordFeedbackSample(first, sampleOf("a", 1, { ...negative, spendMicros: 1 }));
      await recordFeedbackSample(second, sampleOf("a", 2, { ...negative, spendMicros: 2 }));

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
      await recordFeedbackSample(first, sampleOf("a", 1, { bucketKind: "negative-feedback" }));
      await recordFeedbackSample(first, sampleOf("b", 2, { bucketKind: "negative-feedback" }), {
        anomalyReservoirPerBucket: 0,
      });

      expect(await idsOf(first, { bucketKind: "negative-feedback" })).toEqual(["a"]);
    },
  },
  {
    name: "a read of samples comes newest first, to its limit, by kind, workflow and time",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("a", 1));
      await recordSample(first, sampleOf("b", 2, { bucketKind: "cycle-saturation" }));
      await recordSample(first, sampleOf("c", 3, { workflow: "billing" }));
      await recordSample(first, sampleOf("d", 4));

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
      await recordSample(first, sampleOf("control", 1));
      await recordSample(first, sampleOf("live", 2, { isShadowDryRun: false }));
      await recordSample(first, sampleOf("canary", 3, { experimentId: "exp-1" }));
      await recordSample(first, sampleOf("dry", 4, { isShadowDryRun: true }));
      await recordSample(
        first,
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
    name: "the primary scope leaves out the samples of an experiment's variants, not of its control",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("a", 1));
      await recordSample(first, sampleOf("b", 2, { experimentId: "" }));
      await recordSample(first, sampleOf("c", 3, { experimentId: "exp-1", variantId: "b" }));
      const control = { experimentId: "exp-1", variantId: "control" } as const;
      await recordSample(first, sampleOf("d", 4, control));
      await recordSample(first, sampleOf("e", 5, { ...control, isShadowDryRun: true }));

      expect(await idsOf(first, { scope: "primary" })).toEqual(["d", "b", "a"]);
      expect(await idsOf(first, { scope: "include-canaries" })).toEqual(["d", "c", "b", "a"]);
    },
  },
  {
    name: "the sample of an execution is its newest, and of its tenant only",
    run: async ({ first }) => {
      await recordSample(first, sampleOf("a", 1, { executionId: "run-1" }));
      await recordFeedbackSample(
        first,
        sampleOf("b", 2, { executionId: "run-1", bucketKind: "negative-feedback" }),
      );
      await recordSample(first, sampleOf("c", 3, { tenantId: "globex", executionId: "run-1" }));

      expect((await first.findAnomalyByExecutionId("acme", "run-1"))?.anomalyId).toBe("b");
      expect((await first.findAnomalyByExecutionId("globex", "run-1"))?.anomalyId).toBe("c");
      expect(await first.findAnomalyByExecutionId("acme", "run-2")).toBeUndefined();
    },
  },
];

export const reflectionAnomalyCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REFLECTION_ANOMALY_CASES;
