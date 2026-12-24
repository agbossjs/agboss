/**
 * #1664 AC4 (ADR-0037): what an erasure of each scope does to the reflection rollups, on the in-memory and the SQLite store: a
 * tenant's erasure deletes its buckets and its samples; an owner's, a thread's and a root's delete the samples they reach and
 * leave the buckets (counters and names, no person's data) and every other sample.
 */
import { describe, expect, it } from "vitest";
import { keysOf } from "../../src/app/erase-scope.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import { recordSample, sampleOf } from "../../src/testing/contracts/reflection-rollup-data.js";
import {
  bucketsOf,
  inMemoryStack,
  samplesOf,
  sqliteStack,
  type Stack,
} from "./contracts/reflection-stack.js";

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
});
