/**
 * #1616, the review of #1806: which places a cap counts, whom a look yields to and what wakes it. A run whose worker died holds its
 * tenant's place no longer than a lease (B4); the children a cap holds hold no root of another tenant back (B3); a place freed by a
 * child wakes the roots' look (M3); a look is counted as a skip only when a cap held every row (M5); a root put back does not take
 * every turn (L3).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";
import { storeClockOf } from "../helpers/store-clock.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";
import { cluster, flush, START } from "./fixtures/fair-cluster.js";

const { TenantRoundRobin, Fifo } = QueueBalancingStrategy;

let live: ReturnType<typeof cluster> | undefined;
const made = (...args: Parameters<typeof cluster>): ReturnType<typeof cluster> => {
  live = cluster(...args);
  return live;
};
/** One worker, up once its watch is open: a root queued from now on wakes it. */
const startedWorker = async (fair: ReturnType<typeof cluster>): Promise<void> => {
  fair.startWorker(1);
  await flush();
};
afterEach(async () => {
  await live?.stop();
  live = undefined;
});

describe("#1616 B4: a run nobody moves holds no place", () => {
  it("a crashed root whose record stays running frees its tenant's cap after a lease's length", async () => {
    const running = { status: ExecutionRecordStatus.Running };
    const fair = made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 }, 0, 4, {
      records: { findByTenantIdAndRunId: () => Promise.resolve(running as never) },
    });
    const dead = fair.queueOf("dead");
    await dead.enqueue(queuedRoot("A-dead", { tenantId: "a", queuedAt: new Date(START) }));
    await dead.claimNextQueued();
    // its worker took the tree's lease, moved the record on and died: nobody renews it
    const leases = new InMemoryExecutionLeaseRepository(
      storeClockOf(fair.clock),
      applicationOn("fair", "dead"),
      fair.database,
    );
    await leases.acquire("a", "A-dead", seconds(30));
    // of another thread: a thread's own turns still go one after another
    const next = { tenantId: "a", threadId: "thread-2", queuedAt: new Date(START + 1) };
    await dead.enqueue(queuedRoot("A-new", next));
    await startedWorker(fair);
    expect(fair.started).toEqual([]);

    await fair.clock.advance(seconds(31));
    await flush();

    expect(fair.started).toEqual(["A-new"]);
    const row = await dead.findByTenantIdAndExecutionId("a", "A-dead");
    expect(row?.status).toBe(ExecutionRecordStatus.Running);
  });
});

describe("#1616 B3: a tenant's children hold back no root but their own tenant's", () => {
  it("fifty children of a tenant at its cap: another tenant's root starts at once, its own waits", async () => {
    const fair = made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 0, 4);
    for (let index = 0; index < 50; index += 1)
      await fair.children.saveIfAbsent(queuedChild(`c-${String(index)}`, { tenantId: "a" }));
    for (let index = 0; index < 2; index += 1)
      await fair.children.claimFirstByStatusQueuedOrderByDepthDesc();
    await startedWorker(fair);

    await fair.queue("a", "A-1", 1);
    await fair.queue("b", "B-1", 2);

    expect(fair.started).toEqual(["B-1"]);
  });

  it("a child that may run now still goes before any root", async () => {
    const fair = made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 0, 4);
    await fair.children.saveIfAbsent(queuedChild("c-1", { tenantId: "a" }));
    await startedWorker(fair);
    await fair.queue("b", "B-1", 2);
    expect(fair.started).toEqual([]);

    await fair.children.claimFirstByStatusQueuedOrderByDepthDesc();
    await fair.clock.advance(seconds(1));
    await flush();

    expect(fair.started).toEqual(["B-1"]);
  });

  it("the children of a tenant at the instance's cap hold back no root either", async () => {
    const settings = { balancing: Fifo, maxConcurrentPerTenantOnInstance: 1 };
    const fair = made(settings, 0, 4);
    await startedWorker(fair);
    fair.wirings[0]?.entered({ tenantId: "a", executionId: "c-0" });
    await fair.children.saveIfAbsent(queuedChild("c-1", { tenantId: "a" }));

    await fair.queue("b", "B-1", 2);

    expect(fair.started).toEqual(["B-1"]);
  });
});

describe("#1616 M3: a place a child leaves wakes the roots' look", () => {
  it("the tenant's root held by a cap starts when the instance's child ends, the clock never moving", async () => {
    const fair = made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 }, 0, 4);
    await fair.children.saveIfAbsent(queuedChild("c-1", { tenantId: "a" }));
    const child = await fair.children.claimFirstByStatusQueuedOrderByDepthDesc();
    if (child === undefined) throw new Error("the child is claimed");
    await startedWorker(fair);
    fair.wirings[0]?.entered(child);
    await fair.queue("a", "A-1", 1);
    expect(fair.started).toEqual([]);

    const end = { status: ExecutionRecordStatus.Answered } as const;
    await fair.children.completeByTenantIdAndExecutionId("a", "c-1", end);
    await flush();
    expect(fair.started).toEqual([]);
    fair.wirings[0]?.left(child);
    await flush();

    expect(fair.started).toEqual(["A-1"]);
  });
});

describe("#1616 M5: a skip is counted only when a cap held every waiting row", () => {
  it("a root this build may not start is no skip, whichever cap is set", async () => {
    const eligibility = () => Promise.resolve({ buildSequence: 1, entries: [] });
    for (const cap of [{ maxConcurrentPerTenantOnInstance: 2 }, { maxConcurrentPerTenant: 2 }]) {
      const fair = made({ balancing: Fifo, ...cap }, 0, 4, { eligibility });
      await fair
        .queueOf("ingress")
        .enqueue(queuedRoot("A-1", { tenantId: "a", snapshotHash: "h2", buildSequence: 1 }));
      await startedWorker(fair);
      const claim = fair.claimCalls[0];
      await vi.waitFor(() => {
        expect(claim).toHaveBeenCalled();
      });
      await flush();

      expect(fair.started).toEqual([]);
      expect(fair.skips).toEqual([]);
      await fair.stop();
    }
  });

  it("both caps set: the cluster's when it alone holds the rows, the instance's when a place of the cluster is free", async () => {
    const settings = {
      balancing: TenantRoundRobin,
      maxConcurrentPerTenant: 2,
      maxConcurrentPerTenantOnInstance: 1,
    };
    const fair = made(settings, 0, 4);
    await startedWorker(fair);
    await fair.queue("a", "A-1", 1);
    await fair.queue("a", "A-2", 2);
    expect(fair.started).toEqual(["A-1"]);
    expect(fair.skips.at(-1)).toEqual({ queue: "root", scope: "instance" });

    // another instance takes the cluster's second place
    await fair.queueOf("elsewhere").claimNextQueued();
    await fair.queue("a", "A-3", 3);

    expect(fair.skips.at(-1)).toEqual({ queue: "root", scope: "cluster" });
  });
});

describe("#1616 L3: a root put back does not take every turn", () => {
  /** One slot; every root of tenant `a` is locked elsewhere. */
  const lockedOfA = () =>
    made({ balancing: TenantRoundRobin }, 0, 1, {
      endAtOnce: (id) => (id.startsWith("A-") ? { kind: "locked" } : undefined),
    });

  it("one slot, a tenant whose root is locked elsewhere: the other tenant's root is served at the next look, at once", async () => {
    const fair = lockedOfA();
    const ingress = fair.queueOf("ingress");
    await ingress.enqueue(queuedRoot("A-1", { tenantId: "a", queuedAt: new Date(START) }));
    await ingress.enqueue(queuedRoot("B-1", { tenantId: "b", queuedAt: new Date(START + 1) }));

    await startedWorker(fair);

    // no time has passed: the locked root is skipped for its pause, and holds back nobody
    expect(fair.started).toEqual(["A-1", "B-1"]);
  });

  it("one slot, a tenant with several roots locked elsewhere: they do not all go before the other tenant's", async () => {
    const fair = lockedOfA();
    const ingress = fair.queueOf("ingress");
    for (const [index, id] of ["A-1", "A-2", "A-3"].entries())
      await ingress.enqueue(
        queuedRoot(id, { tenantId: "a", threadId: id, queuedAt: new Date(START + index) }),
      );
    await ingress.enqueue(queuedRoot("B-1", { tenantId: "b", queuedAt: new Date(START + 9) }));

    await startedWorker(fair);

    expect(fair.started).toEqual(["A-1", "B-1"]);
  });

  it("nothing else waits: the root put back is claimed again", async () => {
    const fair = made({ balancing: TenantRoundRobin }, 0, 1, {
      endAtOnce: (id) => (id === "A-locked" ? { kind: "locked" } : undefined),
    });
    await fair.queueOf("ingress").enqueue(queuedRoot("A-locked", { tenantId: "a" }));
    await startedWorker(fair);

    await fair.clock.advance(seconds(1));
    await flush();

    expect(fair.started).toEqual(["A-locked", "A-locked"]);
  });
});
