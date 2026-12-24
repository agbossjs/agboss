/**
 * #1664 AC4 (ADR-0037): what an erasure of each scope does to the reflection rollups, on the in-memory and the SQLite store: a
 * tenant's erasure deletes its buckets and its samples; an owner's, a thread's and a root's delete the samples they reach and
 * leave the buckets (counters and names, no person's data) and every other sample.
 */
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import type { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteReflectionRollupRepository } from "../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  deltaOf,
  recordFeedbackSample,
  recordSample,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";
import type { ErasableStore } from "../../src/infrastructure/execution-erasure.js";

interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly store: ReflectionRollupRepository & ErasableStore;
}

const context = applicationContextOf({
  name: "reflection-erasure",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

function inMemoryStack(): Stack {
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    ),
    store: new InMemoryReflectionRollupRepository(database),
  };
}

function sqliteStack(): Stack {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(new VirtualClock()),
      applicationOn(path),
    ),
    store: new SqliteReflectionRollupRepository(connection),
  };
}

/** Four samples of tenant "acme" (two owners, two threads) and one of "globex", each with a bucket. */
const SAMPLES = [
  { id: "a", owner: "u-1", thread: "t-1", root: "run-a" },
  { id: "b", owner: "u-1", thread: "t-2", root: "run-b" },
  { id: "c", owner: "u-2", thread: "t-3", root: "run-c" },
  { id: "d", owner: "u-2", thread: "t-3", root: "run-d" },
  { id: "e", owner: "u-1", thread: "t-1", root: "run-e", tenantId: "globex" },
] as const;

async function seed(stack: Stack): Promise<void> {
  for (const row of SAMPLES) {
    const tenantId = "tenantId" in row ? row.tenantId : "acme";
    await stack.leases.claimExecutionId({
      executionId: row.root,
      tenantId,
      ownerId: row.owner,
      threadId: row.thread,
    });
    await recordSample(
      stack.store,
      sampleOf(row.id, 0, {
        tenantId,
        workflow: `w-${row.id}`,
        ownerId: row.owner,
        threadId: row.thread,
        executionId: row.root,
        structuralSummaryJson: `{"secret":"${row.id}"}`,
        maskedPreviewPayload: `sealed-${row.id}`,
      }),
    );
  }
}

const erasedBy = (stack: Stack, scope: ErasureScope) =>
  stack.store.eraseData({ scope, keys: () => keysOf({ leases: stack.leases }, scope) });

const samplesOf = async (stack: Stack, tenantId: string): Promise<readonly string[]> =>
  (await stack.store.listAnomalies({ tenantId, limit: 100 }))
    .map((sample) => sample.anomalyId)
    .sort();

const bucketsOf = async (stack: Stack): Promise<number> =>
  (await stack.store.queryBuckets({ scope: "include-canaries" })).length;

describe.each([
  ["in-memory", inMemoryStack],
  ["SQLite", sqliteStack],
] as const)("#1664: the reflection rollups under an erasure of each scope (%s)", (_name, make) => {
  it("a tenant's erasure deletes its buckets and its samples, and no other tenant's", async () => {
    const stack = make();
    await seed(stack);

    await erasedBy(stack, { kind: ErasureKind.Tenant, tenantId: "acme" });

    expect(await samplesOf(stack, "acme")).toEqual([]);
    expect(await samplesOf(stack, "globex")).toEqual(["e"]);
    expect(await bucketsOf(stack)).toBe(1);
  });

  it("an owner's erasure deletes the samples of its runs and keeps the buckets and the other owner's samples", async () => {
    const stack = make();
    await seed(stack);

    const done = await erasedBy(stack, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "u-1",
    });

    expect(await samplesOf(stack, "acme")).toEqual(["c", "d"]);
    expect(await samplesOf(stack, "globex")).toEqual(["e"]);
    expect(await bucketsOf(stack)).toBe(5);
    expect(done.erased).toMatchObject({ agboss_reflection_anomalies: 2 });
  });

  it("a thread's erasure deletes the samples of that thread only", async () => {
    const stack = make();
    await seed(stack);

    await erasedBy(stack, { kind: ErasureKind.Thread, tenantId: "acme", threadId: "t-3" });

    expect(await samplesOf(stack, "acme")).toEqual(["a", "b"]);
  });

  it("an erasure that is run again finds nothing more and changes nothing", async () => {
    const stack = make();
    await seed(stack);
    const owner = { kind: ErasureKind.Owner, tenantId: "acme", ownerId: "u-2" } as const;
    await erasedBy(stack, owner);

    const again = await erasedBy(stack, owner);

    expect(again.erased.agboss_reflection_anomalies ?? 0).toBe(0);
    expect(await samplesOf(stack, "acme")).toEqual(["a", "b"]);
  });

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

  it("an owner's erasure removes the rows that count its runs once, and no other's", async () => {
    const stack = make();
    await seed(stack);

    const done = await erasedBy(stack, {
      kind: ErasureKind.Owner,
      tenantId: "acme",
      ownerId: "u-1",
    });

    expect(done.erased).toMatchObject({ agboss_reflection_counted_runs: 2 });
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
