/** #1664: the recorder writes a run's rollup and never fails the run for it. */
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import type { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { ReflectionRecorder, type ReflectionLog } from "../../src/reflection/recorder.js";
import { erasedWriteOf } from "../../src/infrastructure/erasure-write.js";
import { until } from "../helpers/until.js";
import { errorOf, recordNow, runOf, SETTINGS, visit } from "./run-facts.js";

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

    await recordNow(
      recorder,
      runOf([visit("a", 1, { error: errorOf("limit.visits") })], {
        status: ExecutionHistoryStatus.Failed,
      }),
    );

    expect((await store.queryBuckets(ALL))[0]?.failedRuns).toBe(1);
    expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toHaveLength(1);
  });

  it("adds the runs of one hour to one bucket", async () => {
    const { store, recorder } = newRecorder();

    await recordNow(recorder, runOf([visit("a", 1)]));
    await recordNow(recorder, runOf([visit("a", 1)], { executionId: "run-2" }));

    const buckets = await store.queryBuckets(ALL);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({ totalRuns: 2, succeededRuns: 2 });
  });

  it("writes a feedback into the hour it was given in", async () => {
    const { store, recorder } = newRecorder();
    const run = runOf([visit("a", 1)]);

    recorder.recordFeedback(run, { recordedAt: new Date(Date.UTC(2026, 11, 25, 1)), score: -1 });
    await recorder.flush();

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
      await recordNow(recorder, run);
      recorder.recordFeedback(run, { recordedAt: run.startedAt, score: -1 });
      await recorder.flush();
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

    await recordNow(recorder, runOf([visit("__proto__", 1)]));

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

    broken.recordEnded(runOf([visit("a", 1)]));
    broken.recordFeedback(runOf([visit("a", 1)]), { recordedAt: new Date(0), score: -1 });
    await expect(broken.flush()).resolves.toBeUndefined();

    expect(warnings.map((one) => one.code)).toEqual(["reflection.failed", "reflection.failed"]);
    expect(warnings[0]?.text).toContain("run-1");
    expect(warnings.map((one) => one.text).join()).not.toContain("secret");
  });
});

/** A store whose run writes wait until `open()`; the ids it was given, in order. */
function gatedStore() {
  const real = new InMemoryReflectionRollupRepository(new InMemoryDatabase());
  const asked: string[] = [];
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const store: ReflectionRollupRepository = Object.create(real, {
    recordRunDelta: {
      value: async (...delta: Parameters<ReflectionRollupRepository["recordRunDelta"]>) => {
        asked.push(delta[0].rootExecutionId);
        await gate;
        return real.recordRunDelta(...delta);
      },
    },
  });
  return { store, real, asked, open };
}

const run = (executionId: string) => runOf([visit("a", 1)], { executionId });

describe("the recorder's queue (#1664)", () => {
  it("gives control back at once: the store is asked after the caller went on, one rollup at a time", async () => {
    const { store, asked, open } = gatedStore();
    const { recorder } = newRecorder(store);

    recorder.recordEnded(run("one"));
    recorder.recordEnded(run("two"));
    expect(asked).toEqual([]);

    await until(() => asked.length > 0, "the first write is asked");
    expect(asked).toEqual(["one"]);
    open();
    await recorder.flush();
    expect(asked).toEqual(["one", "two"]);
    expect(recorder.droppedRollups).toBe(0);
  });

  it("drops the oldest that waits when it is full, counts it, and says so in one line", async () => {
    const { store, real, asked, open } = gatedStore();
    newRecorder();
    const recorder = new ReflectionRecorder(store, SETTINGS, log, 2);

    recorder.recordEnded(run("written"));
    await until(() => asked.length > 0, "the first write is asked");
    for (const id of ["lost-1", "lost-2", "kept-1", "kept-2"]) recorder.recordEnded(run(id));
    open();
    await recorder.flush();

    expect(asked).toEqual(["written", "kept-1", "kept-2"]);
    expect((await real.queryBuckets(ALL))[0]?.totalRuns).toBe(3);
    expect(recorder.droppedRollups).toBe(2);
    expect(warnings.map((one) => one.code)).toEqual(["reflection.dropped"]);
    expect(warnings[0]?.text).toContain("2 reflection rollups");
  });

  it("stops waiting for a store that never answers when the deadline comes, and counts what it left", async () => {
    const { store, asked } = gatedStore();
    const { recorder } = newRecorder(store);
    const deadline = new AbortController();
    for (const id of ["hangs", "left-1", "left-2"]) recorder.recordEnded(run(id));
    await until(() => asked.length > 0, "the first write is asked");

    const flushed = recorder.flush(deadline.signal);
    deadline.abort();
    await flushed;

    expect(recorder.droppedRollups).toBe(2);
    await expect(recorder.flush(AbortSignal.abort())).resolves.toBeUndefined();
  });

  it("writes all that waits before a deadline that does not come", async () => {
    const { store, recorder } = newRecorder();
    for (const id of ["one", "two", "three"]) recorder.recordEnded(run(id));

    await recorder.flush(new AbortController().signal);

    expect((await store.queryBuckets(ALL))[0]?.totalRuns).toBe(3);
    expect(recorder.droppedRollups).toBe(0);
  });

  it("does not drop a rollup added right before flush finishes when deadline is not aborted", async () => {
    const { store, real, asked, open } = gatedStore();
    const { recorder } = newRecorder(store);

    recorder.recordEnded(run("first"));
    await until(() => asked.length > 0, "the first write is asked");
    const hook = recorder.written().then(() => {
      recorder.recordEnded(run("late"));
    });
    const flushing = recorder.flush();
    open();
    await Promise.all([hook, flushing]);
    await recorder.written();

    expect(recorder.droppedRollups).toBe(0);
    expect(warnings).toEqual([]);
    expect((await real.queryBuckets(ALL))[0]?.totalRuns).toBe(2);
  });

  it("writes a run again when its write failed after it was kept: it is one run", async () => {
    const { store } = newRecorder();
    let calls = 0;
    const lossy: ReflectionRollupRepository = Object.create(store, {
      recordRunDelta: {
        value: async (...delta: Parameters<ReflectionRollupRepository["recordRunDelta"]>) => {
          calls += 1;
          await store.recordRunDelta(...delta);
          if (calls === 1) throw new Error("the answer was lost");
        },
      },
    });

    await recordNow(new ReflectionRecorder(lossy, SETTINGS, log), run("one"));

    expect(calls).toBe(2);
    expect((await store.queryBuckets(ALL))[0]?.totalRuns).toBe(1);
    expect(warnings).toEqual([]);
  });

  it("writes a feedback once: a repeat would count it twice", async () => {
    const { store } = newRecorder();
    let calls = 0;
    const failing: ReflectionRollupRepository = Object.create(store, {
      recordFeedbackDelta: {
        value: () => {
          calls += 1;
          return Promise.reject(new Error("no answer"));
        },
      },
    });
    const recorder = new ReflectionRecorder(failing, SETTINGS, log);

    recorder.recordFeedback(run("one"), { recordedAt: new Date(0), score: 1 });
    await recorder.flush();

    expect(calls).toBe(1);
    expect(warnings.map((one) => one.code)).toEqual(["reflection.failed"]);
  });

  it("takes the late facts of the run when it writes it", async () => {
    const { store, recorder } = newRecorder();
    const failed = runOf([visit("a", 1, { error: errorOf("limit.visits") })], {
      ownerId: undefined,
      durationMs: undefined,
    });

    recorder.recordEnded(failed, () => Promise.resolve({ ownerId: "ann", durationMs: 700 }));
    await recorder.flush();

    const [sample] = await store.listAnomalies({ tenantId: "acme", limit: 9 });
    expect(sample).toMatchObject({ ownerId: "ann", durationMs: 700 });
  });

  it("keeps nothing of a run that was erased while its rollup waited, and warns of nothing", async () => {
    const { store } = newRecorder();
    const erased: ReflectionRollupRepository = Object.create(store, {
      recordRunDelta: {
        value: () => Promise.reject(new ErasureInProgressError()),
      },
    });

    await recordNow(new ReflectionRecorder(erased, SETTINGS, log), run("one"));

    expect(warnings).toEqual([]);
  });

  describe("a feedback refused because the tree of its run is being collected (#1689)", () => {
    const collected = (refusals: number) => {
      const { store } = newRecorder();
      let left = refusals;
      const marked: ReflectionRollupRepository = Object.create(store, {
        recordRunDelta: { value: store.recordRunDelta.bind(store) },
        recordFeedbackDelta: {
          value: (...write: Parameters<ReflectionRollupRepository["recordFeedbackDelta"]>) => {
            left -= 1;
            const tree = { tenantId: "acme", rootExecutionId: "one" };
            return left < 0
              ? store.recordFeedbackDelta(...write)
              : Promise.reject(erasedWriteOf(tree, "recordReflection"));
          },
        },
      });
      const recorder = new ReflectionRecorder(marked, SETTINGS, log);
      recorder.recordFeedback(run("one"), { recordedAt: run("one").endedAt, score: -1 });
      return { store, recorder };
    };
    const negativeOf = async (store: ReflectionRollupRepository) =>
      (await store.queryBuckets(ALL)).reduce((sum, bucket) => sum + bucket.feedbackNegative, 0);

    it("is written with the next rollup once the collection was called off, and counts once", async () => {
      const { store, recorder } = collected(1);
      await recorder.written();
      expect(await negativeOf(store)).toBe(0);

      recorder.recordEnded(run("two"));
      await recorder.written();
      recorder.recordEnded(run("three"));
      await recorder.flush();

      expect(await negativeOf(store)).toBe(1);
      expect(warnings).toEqual([]);
    });

    it("is written when the instance closes, with no rollup after it", async () => {
      const { store, recorder } = collected(1);
      await recorder.written();

      await recorder.flush();

      expect(await negativeOf(store)).toBe(1);
    });

    it("refused again, it is dropped with a warning", async () => {
      const { store, recorder } = collected(2);

      await recorder.flush();
      await recorder.flush();

      expect(await negativeOf(store)).toBe(0);
      expect(warnings.map(({ code }) => code)).toEqual(["reflection.failed"]);
    });

    it("an ended run refused as erased is dropped quietly without warning or retry", async () => {
      const { store } = newRecorder();
      const recordRunDelta = vi.fn(() =>
        Promise.reject(erasedWriteOf({ tenantId: "acme", rootExecutionId: "one" }, "recordRun")),
      );
      const marked: ReflectionRollupRepository = Object.create(store, {
        recordRunDelta: { value: recordRunDelta },
      });
      const recorder = new ReflectionRecorder(marked, SETTINGS, log);
      recorder.recordEnded(run("one"));
      await recorder.flush();
      await recorder.flush();

      expect(recordRunDelta).toHaveBeenCalledTimes(1);
      expect(warnings).toEqual([]);
    });
  });

  it("writes outside the scope of the run that woke it", async () => {
    const scope = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    const { recorder } = newRecorder();

    scope.run("the run's lease", () => {
      recorder.recordEnded(run("one"), () => {
        seen.push(scope.getStore());
        return Promise.resolve({});
      });
    });
    await recorder.flush();

    expect(seen).toEqual([undefined]);
  });
});
