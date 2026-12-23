/**
 * #1616 Q3: a cap on what a tenant runs must never keep a tree from finishing. With `maxConcurrentPerTenant: 2`, two running
 * roots of one tenant that each wait for an `AnyWorker` child fill the cap; the children are claimed all the same (a child
 * of depth 2 or more is never held by the cap, though it counts toward it), so both trees go on. A bounded loop on a fake clock.
 */
import { describe, expect, it } from "vitest";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const context = applicationContextOf({
  name: "deadlock",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

const capped = { strategy: QueueBalancingStrategy.TenantRoundRobin, maxConcurrentPerTenant: 2 };

function inMemory() {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  return {
    clock,
    roots: new InMemoryRootExecutionQueueRepository(clock, context, database),
    children: new InMemoryChildExecutionQueueRepository(clock, context, database),
  };
}

function sqlite() {
  const clock = new VirtualClock();
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    clock,
    roots: new SqliteRootExecutionQueueRepository(connection, clock, applicationOn(path)),
    children: new SqliteChildExecutionQueueRepository(connection, clock, applicationOn(path)),
  };
}

describe.each([
  ["in-memory", inMemory],
  ["SQLite", sqlite],
] as const)("#1616 Q3: the cap and the children of running roots (%s)", (_name, make) => {
  it("two roots at the cap, each waiting for a child: both children are claimed within a bounded number of looks", async () => {
    const { clock, roots, children } = make();
    for (const id of ["r-1", "r-2", "r-3"]) await roots.enqueue(queuedRoot(id, { tenantId: "a" }));
    expect((await roots.claimNextQueued(undefined, undefined, capped))?.executionId).toBe("r-1");
    expect((await roots.claimNextQueued(undefined, undefined, capped))?.executionId).toBe("r-2");
    // the tenant is at its cap: a third root waits
    expect(await roots.claimNextQueued(undefined, undefined, capped)).toBeUndefined();
    for (const id of ["c-1", "c-2"])
      await children.saveIfAbsent(queuedChild(id, { tenantId: "a", rootExecutionId: "r-1" }));

    const claimed: string[] = [];
    for (let look = 0; look < 10 && claimed.length < 2; look += 1) {
      const child = await children.claimFirstByStatusQueuedOrderByDepthDesc(undefined, capped);
      if (child !== undefined) claimed.push(child.executionId);
      await clock.advance(seconds(1));
    }

    expect(claimed).toEqual(["c-1", "c-2"]);
    // the children count toward the cap: no fourth root runs while they do
    expect(await roots.claimNextQueued(undefined, undefined, capped)).toBeUndefined();
  });
});
