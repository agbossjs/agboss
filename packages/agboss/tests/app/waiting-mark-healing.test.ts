/**
 * #1616: a mark the holder gave up on lands after a newer one, on the real queues. Two of those no token refuses: a `false` and then a
 * `true` are written under one token, and a queue that cannot see the leases takes a former holder's `true`. At a cap of 1 the first one
 * holds the child, and with it the tree; the next renewal of the lease writes the state again and heals both.
 */
import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { afterEach, describe, expect, it } from "vitest";
import { executionLeasesOf, type HeldExecutionLease } from "../../src/app/execution-leases.js";
import type { MarkedRows } from "../../src/app/waiting-mark.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteChildExecutionQueueRepository } from "../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import {
  applicationOn,
  connectionTo,
  temporarySqlitePath,
} from "../infrastructure/contracts/store-kinds.js";

const CAP_OF_ONE = {
  strategy: QueueBalancingStrategy.TenantRoundRobin,
  maxConcurrentPerTenant: 1,
};
/** Past one renewal of the lease, which comes every quarter of it. */
const RENEWAL = seconds(8);

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** The queue and the leases of one kind of store; `elsewhere` puts the leases in a database of their own. */
function storesOf(kind: "in-memory" | "SQLite", clock: VirtualClock, elsewhere: boolean) {
  const application = applicationOn("healing", "w-1");
  if (kind === "in-memory") {
    const database = new InMemoryDatabase();
    return {
      queue: new InMemoryChildExecutionQueueRepository(clock, application, database),
      leases: new InMemoryExecutionLeaseRepository(
        storeClockOf(clock),
        application,
        elsewhere ? new InMemoryDatabase() : database,
      ),
    };
  }
  const path = temporarySqlitePath();
  return {
    queue: new SqliteChildExecutionQueueRepository(connectionTo(path), clock, application),
    leases: new SqliteExecutionLeaseRepository(
      connectionTo(elsewhere ? temporarySqlitePath() : path),
      storeClockOf(clock),
      application,
    ),
  };
}

const held: HeldExecutionLease[] = [];
afterEach(async () => {
  await Promise.all(held.splice(0).map((lease) => lease.release().catch(() => undefined)));
});

/** A child at work that launched another one, its tenant at a cap of 1. */
async function parentAtWork(kind: "in-memory" | "SQLite", areLeasesElsewhere: boolean) {
  const clock = new VirtualClock();
  const { queue, leases } = storesOf(kind, clock, areLeasesElsewhere);
  await queue.saveIfAbsent(queuedChild("parent", { tenantId: "a", depth: 1 }));
  await queue.claimFirstByStatusQueuedOrderByDepthDesc();
  await queue.saveIfAbsent(queuedChild("child", { tenantId: "a", depth: 2 }));
  const waitingRows: MarkedRows = { queue, areLeasesElsewhere };
  const holders = executionLeasesOf(leases, clock, { ...NO_LOSS, waitingRows });
  const share = { ...CAP_OF_ONE, areLeasesElsewhere };
  return {
    clock,
    queue,
    hold: async (): Promise<HeldExecutionLease> => {
      const lease = await holders.hold(
        { tenantId: "a", rootExecutionId: "parent" },
        undefined,
        TEST_TAKE,
      );
      held.push(lease);
      return lease;
    },
    mayRun: () => queue.hasQueuedUnderCap(share),
    claimed: async () =>
      (await queue.claimFirstByStatusQueuedOrderByDepthDesc(undefined, share))?.executionId,
  };
}

describe.each(["in-memory", "SQLite"] as const)("#1616: a mark that landed late, %s", (kind) => {
  it("a `false` after the `true` of the same token holds the child until the next renewal, and no longer", async () => {
    const { clock, queue, hold, mayRun, claimed } = await parentAtWork(kind, false);
    const lease = await hold();
    await lease.yieldWhile(() => Promise.resolve());
    // the run goes on under token 2 and waits again under it
    void lease.yieldWhile(() => new Promise(() => undefined));
    await settled();
    expect(await mayRun()).toBe(true);

    // the `false` of the first way back, given up on, reaches the store only now
    expect(await queue.markWaitingForChildren("a", "parent", false, 2)).toBe(true);
    expect(await mayRun()).toBe(false);
    expect(await claimed()).toBeUndefined();
    await clock.advance(RENEWAL);
    await settled();

    expect(await claimed()).toBe("child");
  });

  it("the `true` of a former holder, where the queue cannot see the leases, stands until the next renewal, and no longer", async () => {
    const { clock, queue, hold, mayRun } = await parentAtWork(kind, true);
    const former = await hold();
    await former.release();
    await hold();
    expect(await mayRun()).toBe(false);

    expect(await queue.markWaitingForChildren("a", "parent", true, 1)).toBe(true);
    expect(await mayRun()).toBe(true);
    await clock.advance(RENEWAL);
    await settled();

    expect(await mayRun()).toBe(false);
  });
});
