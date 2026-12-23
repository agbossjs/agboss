/** #1664: the recorder writes a run's rollup and never fails the run for it. */
import { describe, expect, it } from "vitest";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import type { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { ReflectionRecorder, type ReflectionLog } from "../../src/reflection/recorder.js";
import { errorOf, runOf, SETTINGS, visit } from "./run-facts.js";

const warnings: { code: string; text: string }[] = [];
const log: ReflectionLog = { warn: (code, text) => void warnings.push({ code, text }) };

const newRecorder = (repository?: ReflectionRollupRepository) => {
  warnings.length = 0;
  const store = repository ?? new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  return { store, recorder: new ReflectionRecorder(store, SETTINGS, log) };
};

const ALL = { scope: "primary" } as const;

describe("the reflection recorder (#1664)", () => {
  it("writes the run's bucket and its sample", async () => {
    const { store, recorder } = newRecorder();

    await recorder.recordEnded(
      runOf([visit("a", 1, { error: errorOf("limit.visits") })], {
        status: ExecutionHistoryStatus.Failed,
      }),
    );

    expect((await store.queryBuckets(ALL))[0]?.failedRuns).toBe(1);
    expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toHaveLength(1);
  });

  it("adds the runs of one hour to one bucket", async () => {
    const { store, recorder } = newRecorder();

    await recorder.recordEnded(runOf([visit("a", 1)]));
    await recorder.recordEnded(runOf([visit("a", 1)], { executionId: "run-2" }));

    const buckets = await store.queryBuckets(ALL);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ totalRuns: 2, succeededRuns: 2 });
  });

  it("writes a feedback into the hour it was given in", async () => {
    const { store, recorder } = newRecorder();
    const run = runOf([visit("a", 1)]);

    await recorder.recordFeedback(run, {
      recordedAt: new Date(Date.UTC(2026, 11, 25, 1)),
      score: -1,
    });

    const [bucket] = await store.queryBuckets(ALL);
    expect(bucket).toMatchObject({
      bucketStartMs: Date.UTC(2026, 11, 25, 1),
      feedbackNegative: 1,
      totalRuns: 0,
    });
    expect((await store.listAnomalies({ tenantId: "acme", limit: 9 }))[0]?.bucketKind).toBe(
      "negative-feedback",
    );
  });

  it("writes a run whose clock went back, and its sample, with no time at all: the store takes no negative duration", async () => {
    const { store, recorder } = newRecorder();
    const failed = { status: ExecutionHistoryStatus.Failed, error: errorOf("model.timeout") };

    for (const [executionId, durationMs] of [
      ["back", -5],
      ["never", Number.NaN],
    ] as const) {
      const run = { ...runOf([visit("a", 1)], { ...failed, executionId }), durationMs };
      await recorder.recordEnded(run);
      await recorder.recordFeedback(run, { recordedAt: run.startedAt, score: -1 });
    }

    expect((await store.queryBuckets(ALL))[0]).toMatchObject({
      failedRuns: 2,
      feedbackNegative: 2,
    });
    const samples = await store.listAnomalies({ tenantId: "acme", limit: 9 });
    expect(samples.map((sample) => sample.durationMs)).toEqual([0, 0, 0, 0]);
  });

  it("refuses a run whose name no store may key by: nothing is written, the refusal is a warning", async () => {
    const { store, recorder } = newRecorder();

    await recorder.recordEnded(runOf([visit("__proto__", 1)]));

    expect(await store.queryBuckets(ALL)).toEqual([]);
    expect(warnings).toEqual([
      { code: "reflection.refused", text: expect.stringContaining("run-1") as string },
    ]);
  });

  it("never throws for a store that fails: a warning names the run, never the error's text", async () => {
    const { store, recorder } = newRecorder();
    const failing: ReflectionRollupRepository = Object.create(store, {
      recordRunDelta: { value: () => Promise.reject(new Error("secret connection string")) },
      recordFeedbackDelta: { value: () => Promise.reject(new Error("secret connection string")) },
    });
    const broken = new ReflectionRecorder(failing, SETTINGS, log);
    warnings.length = 0;

    await expect(broken.recordEnded(runOf([visit("a", 1)]))).resolves.toBeUndefined();
    await expect(
      broken.recordFeedback(runOf([visit("a", 1)]), { recordedAt: new Date(0), score: -1 }),
    ).resolves.toBeUndefined();

    expect(warnings.map((one) => one.code)).toEqual(["reflection.failed", "reflection.failed"]);
    expect(warnings[0]?.text).toContain("run-1");
    expect(warnings.map((one) => one.text).join()).not.toContain("secret");
  });
});
