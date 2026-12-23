/**
 * #1616 Q3: a cap on what a tenant runs must never keep a tree from finishing. The running roots of a tenant that wait for their
 * `AnyWorker` children fill its cap; the children (depth 2 or more, their own children too) are claimed all the same, though
 * they count toward it, so every running tree drains — and no new root of the tenant is claimed while its running roots and
 * children are at the cap. With a cap of 1 and of 2, a root waiting, on the in-memory and the SQLite queues.
 */
import { describe, expect, it } from "vitest";
import { ChildPlacement } from "../../src/flow/child-placement.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import type { QueueClaimFairness } from "../../src/infrastructure/tenant-fairness.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = applicationContextOf({
  name: "deadlock",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

const cappedAt = (maxConcurrentPerTenant: number): QueueClaimFairness => ({
  strategy: QueueBalancingStrategy.TenantRoundRobin,
  maxConcurrentPerTenant,
});

/** A child on any worker, of the tenant `a`: `depth` 2 is a root's, 3 a child's. */
const childOf = (parentExecutionId: string, rootExecutionId: string, depth: number) =>
  queuedChild(`${parentExecutionId}-c`, {
    tenantId: "a",
    parentExecutionId,
    rootExecutionId,
    depth,
    placement: ChildPlacement.AnyWorker,
  });

/** The roots wait in the order of their names, `waiting` the last. */
const queuedAtOf = (id: string): Date =>
  new Date(Date.UTC(2026, 0, 5, 9, 0, id === "waiting" ? 30 : Number(id.slice(2))));

function inMemory() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    roots: new InMemoryRootExecutionQueueRepository(clock, context, database),
    children: new InMemoryChildExecutionQueueRepository(clock, context, database),
  };
}

function sqlite() {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    roots: new SqliteRootExecutionQueueRepository(connection, clock, applicationOn(path)),
    children: new SqliteChildExecutionQueueRepository(connection, clock, applicationOn(path)),
  };
}

describe.each([
  ["in-memory", inMemory],
  ["SQLite", sqlite],
] as const)("#1616 Q3: the cap and the children of running roots (%s)", (_name, make) => {
  it.each([1, 2])(
    "cap %i, every place a root that waits for nested children: the trees drain, then the waiting root is claimed",
    async (cap) => {
      const { roots, children } = make();
      const nextRoot = async () =>
        (await roots.claimNextQueued(undefined, undefined, cappedAt(cap)))?.executionId;
      const nextChild = async () =>
        (await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, cappedAt(cap)))
          ?.executionId;
      const running = Array.from({ length: cap }, (_, index) => `r-${String(index + 1)}`);
      for (const id of [...running, "waiting"])
        await roots.enqueue(queuedRoot(id, { tenantId: "a", queuedAt: queuedAtOf(id) }));
      for (const id of running) expect(await nextRoot()).toBe(id);
      expect(await nextRoot()).toBeUndefined();

      // each running root waits for a child, and each child for a child of its own
      for (const id of running) await children.saveIfAbsent(childOf(id, id, 2));
      for (const id of running) expect(await nextChild()).toBe(`${id}-c`);
      for (const id of running) await children.saveIfAbsent(childOf(`${id}-c`, id, 3));
      for (const id of running) expect(await nextChild()).toBe(`${id}-c-c`);
      expect(await nextRoot()).toBeUndefined();

      // the trees drain from the leaves; the roots alone still fill the cap
      const end = { status: ExecutionRecordStatus.Answered };
      for (const suffix of ["-c-c", "-c"])
        for (const id of running) {
          expect(await children.completeByTenantIdAndExecutionId("a", `${id}${suffix}`, end)).toBe(
            true,
          );
          expect(await nextRoot()).toBeUndefined();
        }
      expect(
        await roots.completeByTenantIdAndExecutionId("a", "r-1", ExecutionRecordStatus.Answered),
      ).toBe(true);
      expect(await nextRoot()).toBe("waiting");
    },
  );

  it("a running child takes a place of the cap: no new root while the root and its child fill it, one once the child ends", async () => {
    const { roots, children } = make();
    const capped = cappedAt(2);
    await roots.enqueue(queuedRoot("r-1", { tenantId: "a", queuedAt: queuedAtOf("r-1") }));
    await roots.claimNextQueued(undefined, undefined, capped);
    await children.saveIfAbsent(childOf("r-1", "r-1", 2));
    await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, capped);
    await roots.enqueue(queuedRoot("waiting", { tenantId: "a", queuedAt: queuedAtOf("waiting") }));

    expect(await roots.claimNextQueued(undefined, undefined, capped)).toBeUndefined();
    await children.completeByTenantIdAndExecutionId("a", "r-1-c", {
      status: ExecutionRecordStatus.Answered,
    });
    expect((await roots.claimNextQueued(undefined, undefined, capped))?.executionId).toBe(
      "waiting",
    );
  });
});
