/**
 * #1471 (ADR-0037), the security review of part 1 — the claim of an execution id against the erasure block and
 * the tree's fence row: a child claim is checked under BOTH the keys it is given and the keys its root's fence
 * row carries (either blocked refuses it), and a claim whose tree was erased is refused for good.
 */
import { describe, expect, it } from "vitest";
import { ErasureInProgressError } from "../../src/core/erasure-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { ErasureKind, type ErasureScope } from "../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = () =>
  applicationContextOf({
    name: "claim-keys-application",
    version: "1.0.0",
    instanceId: "instance-1",
    startedAt: new Date(0),
    profiles: ["test"],
  });

function inMemory(): ExecutionLeaseRepository {
  return new InMemoryExecutionLeaseRepository(
    storeClockOf(new VirtualClock()),
    context(),
    new InMemoryDatabase(),
  );
}

function sqlite(): ExecutionLeaseRepository {
  return new SqliteExecutionLeaseRepository(
    connectionTo(temporarySqlitePath()),
    storeClockOf(new VirtualClock()),
    context(),
  );
}

const owner = (ownerId: string): ErasureScope => ({
  kind: ErasureKind.Owner,
  tenantId: "default",
  ownerId,
});
const thread = (threadId: string): ErasureScope => ({
  kind: ErasureKind.Thread,
  tenantId: "default",
  threadId,
});

describe.each([
  ["in memory", inMemory],
  ["SQLite", sqlite],
])("#1471 review: the claim against the block and the fence row, %s", (_name, make) => {
  it("a child given another owner is still refused when its root's owner is blocked", async () => {
    const leases = make();
    await leases.claimExecutionId({
      executionId: "root",
      tenantId: "default",
      ownerId: "u1",
      threadId: "t1",
    });
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await expect(
      leases.claimExecutionId({
        executionId: "child",
        tenantId: "default",
        rootExecutionId: "root",
        ownerId: "someone-else",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("a child given another thread is still refused when its root's thread is blocked", async () => {
    const leases = make();
    await leases.claimExecutionId({
      executionId: "root",
      tenantId: "default",
      ownerId: "u1",
      threadId: "t1",
    });
    await leases.openErasure({ jobId: "j", selector: thread("t1"), options: "{}" });
    await expect(
      leases.claimExecutionId({
        executionId: "child",
        tenantId: "default",
        rootExecutionId: "root",
        threadId: "t-other",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("a child given a blocked key is refused although its root's keys are free", async () => {
    const leases = make();
    await leases.claimExecutionId({
      executionId: "root",
      tenantId: "default",
      ownerId: "u2",
      threadId: "t2",
    });
    await leases.openErasure({ jobId: "j", selector: owner("u1"), options: "{}" });
    await expect(
      leases.claimExecutionId({
        executionId: "child",
        tenantId: "default",
        rootExecutionId: "root",
        ownerId: "u1",
      }),
    ).rejects.toBeInstanceOf(ErasureInProgressError);
  });

  it("a claim whose root is erased is refused as erased, a child's and the root's own", async () => {
    const leases = make();
    await leases.claimExecutionId({ executionId: "root", tenantId: "default", ownerId: "u1" });
    await leases.markErased({ tenantId: "default", rootExecutionId: "root" });
    for (const identity of [
      { executionId: "child", tenantId: "default", rootExecutionId: "root" },
      { executionId: "root", tenantId: "default" },
    ]) {
      const refused = await leases.claimExecutionId(identity).catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: "execution.erased" });
      expect(refused).toBeInstanceOf(ExecutionError.Erased);
    }
    // a tree of another root, and the same root of another tenant, are not refused
    expect(await leases.claimExecutionId({ executionId: "other", tenantId: "default" })).toBe(true);
    expect(
      await leases.claimExecutionId({
        executionId: "child-2",
        tenantId: "elsewhere",
        rootExecutionId: "root",
      }),
    ).toBe(true);
  });

  it("an erased root refuses a claim although no erasure blocks anything", async () => {
    const leases = make();
    await leases.markErased({ tenantId: "default", rootExecutionId: "never-started" });
    await expect(
      leases.claimExecutionId({
        executionId: "late-child",
        tenantId: "default",
        rootExecutionId: "never-started",
        ownerId: "u9",
      }),
    ).rejects.toMatchObject({ code: "execution.erased" });
  });
});
