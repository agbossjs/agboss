import { expect } from "vitest";
import type {
  ReflectionBucketMetrics,
  ReflectionRollupRepository,
  ReflectionRunPhase,
} from "../../infrastructure/reflection-rollup.repository.js";
import type { ContractCase } from "./define.js";
import {
  deltaOf,
  everyBucket,
  feedbackOf,
  HOUR,
  HOUR_MS,
  metricsOf,
  recordSample,
  sampleOf,
} from "./reflection-rollup-data.js";
import type { ReflectionRollupTarget } from "./reflection-rollup-target.js";

/**
 * The reflection rollup contract's exactly-once rule (#1664): however often one run's end is delivered — a retry after a lost
 * answer, a takeover that saves the same end, two instances at once — it is counted once; and a write is all or nothing.
 */

const totalOf = async (store: ReflectionRollupRepository): Promise<number> =>
  (await everyBucket(store)).reduce((sum, bucket) => sum + bucket.totalRuns, 0);

const idsOf = async (store: ReflectionRollupRepository): Promise<readonly string[]> =>
  (await store.listAnomalies({ tenantId: "acme", limit: 100 })).map((one) => one.anomalyId);

const REFLECTION_ONCE_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "a run delivered again is counted once, whichever instance, bucket or sample the repeat names",
    run: async ({ first, second }) => {
      const run = { rootExecutionId: "run-again" };
      await first.recordRunDelta(deltaOf(run));
      await first.recordRunDelta(deltaOf(run));
      await second.recordRunDelta(deltaOf({ ...run, bucketStartMs: HOUR + HOUR_MS }));
      await recordSample(second, sampleOf("again", 1, { executionId: "run-again" }));

      expect(await totalOf(first)).toBe(1);
      expect(await everyBucket(first)).toHaveLength(1);
      expect(await idsOf(first)).toEqual([]);
    },
  },
  {
    name: "one run delivered by two instances at once is counted once, with one sample",
    run: async ({ first, second }) => {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          recordSample(
            index % 2 === 0 ? first : second,
            sampleOf(`copy-${String(index)}`, index, { executionId: "run-raced" }),
          ),
        ),
      );

      expect(await totalOf(first)).toBe(1);
      expect(await idsOf(second)).toHaveLength(1);
    },
  },
  {
    name: "a run that rested held and then ended counts in both phases, each once; another tenant's run of the same id counts too",
    run: async ({ first, second }) => {
      const run = { rootExecutionId: "run-held" };
      const held = { ...run, runPhase: "held", metrics: metricsOf({ heldRuns: 1 }) } as const;
      await first.recordRunDelta(deltaOf(held));
      await second.recordRunDelta(deltaOf(held));
      await first.recordRunDelta(deltaOf(run));
      await second.recordRunDelta(deltaOf(run));
      await second.recordRunDelta(deltaOf({ ...run, tenantId: "globex" }));

      const [own] = await everyBucket(first, "acme");
      expect(own).toMatchObject({ heldRuns: 1, totalRuns: 1 });
      expect(await totalOf(first)).toBe(2);
    },
  },
  {
    name: "a pause that opened, was found stalled and closed counts in each phase once, and another pause of its run beside it",
    run: async ({ first, second }) => {
      const run = { rootExecutionId: "run-paused" };
      const opened = metricsOf({ pausesOpened: 1 });
      const of = (runPhase: ReflectionRunPhase, metrics: ReflectionBucketMetrics) =>
        deltaOf({ ...run, runPhase, metrics });
      for (const store of [first, second]) {
        await store.recordRunDelta(of("pause-opened:a", opened));
        await store.recordRunDelta(of("pause-cohort:1", metricsOf({ pauseCohortRuns: 1 })));
        await store.recordRunDelta(of("pause-stalled:run", metricsOf({ stalledPauseRuns: 1 })));
        await store.recordRunDelta(of("pause-closed:a", metricsOf({ pausesClosed: 1 })));
        await store.recordRunDelta(of("pause-opened:b", opened));
      }

      const [bucket] = await everyBucket(first);
      expect(bucket).toMatchObject({
        pausesOpened: 2,
        pausesClosed: 1,
        stalledPauseRuns: 1,
        pauseCohortRuns: 1,
      });
      expect(await totalOf(second)).toBe(0);
    },
  },
  {
    name: "a pause's phase keeps its whole name, up to 64 characters after the colon: two that differ in the last one count apart, each once",
    run: async ({ first, second }) => {
      const run = { rootExecutionId: "run-long-names" };
      const phases = [
        ["pause-opened", { pausesOpened: 1 }],
        ["pause-cohort", { pauseCohortRuns: 1 }],
        ["pause-stalled", { stalledPauseRuns: 1 }],
        ["pause-closed", { pausesClosed: 1 }],
      ] as const;
      for (const store of [first, second])
        for (const [phase, adds] of phases)
          for (const last of ["a", "b"])
            await store.recordRunDelta(
              deltaOf({
                ...run,
                runPhase: `${phase}:${"0123456789abcdef".repeat(4).slice(0, -1)}${last}`,
                metrics: metricsOf(adds),
              }),
            );

      const [bucket] = await everyBucket(first);
      expect(bucket).toMatchObject({
        pausesOpened: 2,
        pauseCohortRuns: 2,
        stalledPauseRuns: 2,
        pausesClosed: 2,
      });
    },
  },
  {
    name: "a feedback on a counted run still adds, and its run still counts after a feedback",
    run: async ({ first, second }) => {
      const run = { rootExecutionId: "run-rated" };
      await first.recordFeedbackDelta(feedbackOf({ ...run, feedbackNegative: 1 }));
      await second.recordRunDelta(deltaOf(run));
      await first.recordFeedbackDelta(feedbackOf({ ...run, feedbackNegative: 1 }));

      const [bucket] = await everyBucket(first);
      expect(bucket).toMatchObject({ totalRuns: 1, feedbackNegative: 2 });
    },
  },
  {
    name: "the row that counts a run once goes with the sweep after its countedUntil, not before",
    run: async ({ first, second }) => {
      const at = (day: number): Date => new Date(Date.UTC(2027, 0, day));
      const run = { rootExecutionId: "run-swept", countedUntil: at(3), expiresAt: at(20) };
      await first.recordRunDelta(deltaOf(run));

      expect(await second.deleteExpiredBefore(at(2), 10)).toBe(0);
      await second.recordRunDelta(deltaOf(run));
      expect(await totalOf(first)).toBe(1);
      expect(await second.deleteExpiredBefore(at(3), 10)).toBe(1);
      expect(await second.deleteExpiredBefore(at(3), 10)).toBe(0);
      expect(await totalOf(first)).toBe(1);
    },
  },
  {
    // PostgreSQL refuses the text, SQLite and memory keep it: either way nothing is half written
    name: "a write whose sample the database may refuse is all or nothing: the count, the sample and the once-row together",
    run: async ({ first, second }) => {
      const hard = sampleOf("hard", 1, { executionId: "run-hard", threadId: "a\u0000b" });
      const isWritten = await recordSample(first, hard).then(
        () => true,
        () => false,
      );

      expect(await totalOf(second)).toBe(isWritten ? 1 : 0);
      expect(await idsOf(second)).toEqual(isWritten ? ["hard"] : []);
      await recordSample(second, sampleOf("soft", 2, { executionId: "run-hard" }));
      expect(await totalOf(first)).toBe(1);
      expect(await idsOf(first)).toEqual([isWritten ? "hard" : "soft"]);
    },
  },
];

/** The exactly-once cases, and the tree's terminal fence as `target` sets it. */
export const reflectionOnceCases = (
  target: ReflectionRollupTarget,
): readonly ContractCase<ReflectionRollupRepository>[] => [
  ...REFLECTION_ONCE_CASES,
  {
    name: "a run, its sample and a feedback written for an erased tree are refused with nothing kept; another tenant's tree of the same id is not",
    run: async ({ first, second }) => {
      const gone = { tenantId: "acme", rootExecutionId: "run-gone" };
      await target.markTreeErased(gone);
      const late = sampleOf("late", 1, { executionId: "run-gone" });

      const erased = { code: "execution.erased" };
      await expect(first.recordRunDelta(deltaOf(gone))).rejects.toMatchObject(erased);
      await expect(recordSample(second, late)).rejects.toMatchObject(erased);
      await expect(first.recordFeedbackDelta(feedbackOf(gone), late)).rejects.toMatchObject(erased);
      expect(await everyBucket(first)).toEqual([]);
      expect(await idsOf(first)).toEqual([]);

      await second.recordRunDelta(deltaOf({ ...gone, tenantId: "globex" }));
      expect(await totalOf(first)).toBe(1);
    },
  },
];
