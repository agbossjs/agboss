/**
 * #1664 AC4: a run's rollup written late — after its tree was erased, or while an unfinished erasure blocks the keys it names or its
 * tree was started for — is refused with nothing written, on the in-memory and the SQLite store.
 */
import { describe, expect, it } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import {
  deltaOf,
  recordFeedbackSample,
  recordSample,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";
import { bucketsOf, inMemoryStack, samplesOf, sqliteStack } from "./contracts/reflection-stack.js";

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1664: a reflection rollup written behind an erasure (%s)", (_name, make) => {
  it("refuses a delta and its sample written for a tree that was erased: nothing of it is kept, counters included", async () => {
    const stack = make();
    await stack.leases.markErased({
      tenantId: "acme",
      rootExecutionId: "run-gone",
      threadId: "t-9",
      ownerId: "u-9",
    });
    const late = sampleOf("late", 0, { executionId: "run-gone", ownerId: "u-9", threadId: "t-9" });

    await expect(recordSample(stack.store, late)).rejects.toThrow(/erased/u);
    await expect(recordFeedbackSample(stack.store, late)).rejects.toThrow(/erased/u);

    expect(await bucketsOf(stack)).toBe(0);
    expect(await samplesOf(stack, "acme")).toEqual([]);
  });

  it("keeps writing for the runs of a tree that was not erased, and of another tenant's tree of the same id", async () => {
    const stack = make();
    await stack.leases.markErased({
      tenantId: "globex",
      rootExecutionId: "run-1",
      threadId: "t-9",
      ownerId: "u-9",
    });

    await recordSample(stack.store, sampleOf("kept", 0, { executionId: "run-1" }));

    expect(await samplesOf(stack, "acme")).toEqual(["kept"]);
  });

  it.each([
    ["the owner", { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" }],
    ["the thread", { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t-1" }],
    ["the tenant", { kind: ErasureKind.Tenant, tenantId: "acme" }],
  ] as const)(
    "refuses a delta and its sample while an unfinished erasure blocks %s, and writes them once it is over",
    async (_what, selector) => {
      const stack = make();
      await stack.leases.openErasure({ jobId: "job-1", selector, options: "{}" });
      const sample = sampleOf("s", 0, { ownerId: "u-1", threadId: "t-1" });

      await expect(recordSample(stack.store, sample)).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      await expect(recordFeedbackSample(stack.store, sample)).rejects.toBeInstanceOf(
        ErasureInProgressError,
      );
      expect(await bucketsOf(stack)).toBe(0);
      expect(await samplesOf(stack, "acme")).toEqual([]);

      await stack.leases.cancelErasure("job-1");
      await recordSample(stack.store, sample);
      expect(await samplesOf(stack, "acme")).toEqual(["s"]);
    },
  );

  it("refuses a run with no sample too while an erasure blocks the owner its tree was started for: the row that counts it once names the run", async () => {
    const stack = make();
    await stack.leases.claimExecutionId({ executionId: "run-1", tenantId: "acme", ownerId: "u-1" });
    await stack.leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" },
      options: "{}",
    });

    await expect(
      stack.store.recordRunDelta(deltaOf({ rootExecutionId: "run-1" })),
    ).rejects.toBeInstanceOf(ErasureInProgressError);

    expect(await bucketsOf(stack)).toBe(0);
  });

  it("refuses a sample that names no owner while an erasure blocks the owner its tree was started for", async () => {
    const stack = make();
    await stack.leases.claimExecutionId({
      executionId: "run-1",
      tenantId: "acme",
      ownerId: "u-1",
      threadId: "t-1",
    });
    await stack.leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" },
      options: "{}",
    });

    await expect(
      recordSample(stack.store, sampleOf("s", 0, { executionId: "run-1", threadId: "t-1" })),
    ).rejects.toBeInstanceOf(ErasureInProgressError);

    expect(await bucketsOf(stack)).toBe(0);
  });

  it("keeps counting, under an owner's erasure, a run with no sample (nobody started it by a key) and another owner's run and sample", async () => {
    const stack = make();
    await stack.leases.openErasure({
      jobId: "job-1",
      selector: { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-1" },
      options: "{}",
    });

    await stack.store.recordRunDelta(deltaOf());
    await recordSample(stack.store, sampleOf("other", 0, { ownerId: "u-2", threadId: "t-3" }));

    expect(await samplesOf(stack, "acme")).toEqual(["other"]);
    const [bucket] = await stack.store.queryBuckets({ scope: "primary" });
    expect(bucket?.totalRuns).toBe(2);
  });
});
