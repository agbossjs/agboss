/**
 * #1616 AC2, AC3: the root workers of a cluster on one in-memory queue, a fake clock and runners the test ends by hand —
 * a tenant with a backlog never starves a tenant that came later, `maxConcurrentPerTenant` holds across two workers claiming at
 * once, `maxConcurrentPerTenantOnInstance` holds on one, and a claimer that died frees its tenant's places once its row is
 * queued again. No worker polls while a cap holds the rows: it is woken by an ended claim, a queued root or the sweep.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { startRootWorkers, type RootWorkers } from "../../src/app/remote/root-workers.js";
import { QueueFairnessWiring, type QuotaSkip } from "../../src/app/remote/queue-fairness-wiring.js";
import type { QueueFairness } from "../../src/application/queue-fairness.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { queuedChild } from "../../src/testing/contracts/queued-child.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { seconds } from "../../src/units/index.js";

const { TenantRoundRobin, Fifo } = QueueBalancingStrategy;
const START = Date.parse("2026-01-05T09:00:00Z");

/** Lets every promise a look began settle: a few turns of the event loop. */
const flush = async (): Promise<void> => {
  for (let turn = 0; turn < 8; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A cluster of root workers on one queue, each with `steps` step slots; a run ends when the test says so. */
function cluster(settings: QueueFairness, workerCount: number, steps: number) {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const contexts = (instanceId: string) =>
    applicationContextOf({
      name: "fair",
      version: "1.0.0",
      instanceId,
      startedAt: new Date(0),
      profiles: ["test"],
    });
  const queueOf = (instanceId: string) =>
    new InMemoryRootExecutionQueueRepository(clock, contexts(instanceId), database);
  const started: string[] = [];
  const ends = new Map<string, () => void>();
  const skips: QuotaSkip[] = [];
  const log = { info: () => undefined, warn: () => undefined, error: () => undefined };
  const stopped = new AbortController();
  const workers: RootWorkers[] = [];
  const claimCalls: ReturnType<typeof vi.spyOn>[] = [];
  const startWorker = (index: number): void => {
    const queue = queueOf(`w-${String(index)}`);
    claimCalls.push(vi.spyOn(queue, "claimNextQueued"));
    let busy = 0;
    workers.push(
      startRootWorkers({
        queue,
        childQueue: new InMemoryChildExecutionQueueRepository(
          clock,
          contexts(`w-${String(index)}`),
          database,
        ),
        records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
        clock,
        log,
        capacity: {
          maxConcurrentSteps: steps,
          busySlots: () => busy,
          waitingSteps: () => 0,
          freeSlots: () => steps - busy,
          holdsSlot: () => true,
        },
        interruption: stopped.signal,
        runners: new Map([
          [
            "items-workflow",
            (row) => {
              started.push(row.executionId);
              busy += 1;
              return new Promise((resolve) => {
                ends.set(row.executionId, () => {
                  busy -= 1;
                  resolve({ kind: "ended", status: ExecutionRecordStatus.Answered });
                });
              });
            },
          ],
        ]),
        fairness: new QueueFairnessWiring(settings, (skip) => skips.push(skip)),
      }),
    );
  };
  for (let index = 1; index <= workerCount; index += 1) startWorker(index);
  const runningOf = (tenantId: string): number =>
    [...database.rootQueue.values()].filter(
      (row) => row.tenantId === tenantId && row.status === ExecutionRecordStatus.Running,
    ).length;
  return {
    clock,
    database,
    started,
    skips,
    claimCalls,
    runningOf,
    queueOf,
    startWorker,
    async queue(tenantId: string, id: string, seconds_: number): Promise<void> {
      await queueOf("ingress").enqueue(
        queuedRoot(id, { tenantId, queuedAt: new Date(START + seconds_ * 1000) }),
      );
      await flush();
    },
    async end(id: string): Promise<void> {
      ends.get(id)?.();
      await flush();
    },
    async stop(): Promise<void> {
      stopped.abort();
      for (const id of [...ends.keys()]) ends.get(id)?.();
      await Promise.all(workers.map((worker) => worker.stop()));
    },
  };
}

let live: ReturnType<typeof cluster> | undefined;
/** The cluster, once every worker has made its first look (its watch is open: a root queued now wakes it). */
const made = async (...args: Parameters<typeof cluster>): Promise<ReturnType<typeof cluster>> => {
  const fair = cluster(...args);
  live = fair;
  await vi.waitFor(() => {
    for (const spy of fair.claimCalls) expect(spy.mock.calls.length).toBeGreaterThan(0);
  });
  return fair;
};
afterEach(async () => {
  await live?.stop();
  live = undefined;
});

describe("#1616 AC2: a tenant with a backlog never starves a tenant that came later", () => {
  it("one slot, round-robin: the later tenant is served on the very next free slot, then in turn", async () => {
    const fair = await made({ balancing: TenantRoundRobin }, 1, 1);
    // the worker's slot is taken by A-0 before anything else is queued
    await fair.queue("a", "A-0", 0);
    for (let index = 1; index <= 5; index += 1) await fair.queue("a", `A-${String(index)}`, index);
    await fair.queue("b", "B-1", 10);
    await fair.queue("b", "B-2", 11);

    for (const id of ["A-0", "B-1", "A-1", "B-2", "A-2"]) {
      expect(fair.started.at(-1)).toBe(id);
      await fair.end(id);
    }
    expect(fair.started).toEqual(["A-0", "B-1", "A-1", "B-2", "A-2", "A-3"]);
  });

  it("fifo is the order of 0.1.3: the later tenant waits behind the whole backlog", async () => {
    const plain = await made({ balancing: Fifo }, 1, 1);
    for (let index = 0; index < 4; index += 1) await plain.queue("a", `A-${String(index)}`, index);
    await plain.queue("b", "B-1", 10);

    for (const id of ["A-0", "A-1", "A-2"]) await plain.end(id);

    expect(plain.started).toEqual(["A-0", "A-1", "A-2", "A-3"]);
  });
});

describe("#1616 AC3: the cap of a tenant across the cluster and on an instance", () => {
  it("two workers claiming at once: the tenant never runs more than its cap, the other tenant takes the free slots, an ended root frees a place", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 2, 4);
    for (let index = 1; index <= 6; index += 1) await fair.queue("a", `A-${String(index)}`, index);
    await fair.queue("b", "B-1", 20);
    await fair.queue("b", "B-2", 21);

    expect(fair.runningOf("a")).toBe(2);
    expect(fair.runningOf("b")).toBe(2);
    await fair.end("A-1");
    expect(fair.runningOf("a")).toBe(2);
    await fair.end("A-2");
    await fair.end("A-3");
    expect(fair.runningOf("a")).toBe(2);
    expect(fair.started.filter((id) => id.startsWith("A-"))).toHaveLength(5);
  });

  it("a cap holds the rows without a poll: the claims counted stay put while nothing changes, and the skip is counted by its cap", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 }, 1, 3);
    await fair.queue("a", "A-1", 1);
    await fair.queue("a", "A-2", 2);
    const calls = (): number =>
      fair.claimCalls.reduce((total, spy) => total + spy.mock.calls.length, 0);
    const before = calls();

    for (let turn = 0; turn < 5; turn += 1) await flush();

    expect(calls()).toBe(before);
    expect(fair.skips.length).toBeGreaterThan(0);
    expect(fair.skips.every((skip) => skip.queue === "root" && skip.scope === "cluster")).toBe(
      true,
    );
    // the sweep looks again, finds the cap still holding, and does not spin
    await fair.clock.advance(seconds(31));
    expect(calls()).toBeGreaterThan(before);
    expect(calls()).toBeLessThanOrEqual(before + 2);
    await fair.end("A-1");
    expect(fair.started).toEqual(["A-1", "A-2"]);
  });

  it("maxConcurrentPerTenantOnInstance: one worker runs a tenant at most that many at once, and counts the skip as the instance's", async () => {
    const fair = await made(
      { balancing: TenantRoundRobin, maxConcurrentPerTenantOnInstance: 1 },
      1,
      3,
    );
    await fair.queue("a", "A-1", 1);
    await fair.queue("a", "A-2", 2);
    await fair.queue("b", "B-1", 3);

    expect(fair.started).toEqual(["A-1", "B-1"]);
    expect(fair.skips.at(-1)).toEqual({ queue: "root", scope: "instance" });
    await fair.end("A-1");
    expect(fair.started).toEqual(["A-1", "B-1", "A-2"]);
  });

  it("a worker that died leaves its tenant's places taken until its rows are queued again; then they are free, none leaked", async () => {
    const fair = await made({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, 0, 4);
    // a worker of another instance claimed two of A's roots and was killed: the rows stay Running
    const dead = fair.queueOf("dead");
    await dead.enqueue(queuedRoot("A-1", { tenantId: "a", queuedAt: new Date(START) }));
    await dead.enqueue(queuedRoot("A-2", { tenantId: "a", queuedAt: new Date(START + 1000) }));
    const lost = [await dead.claimNextQueued(), await dead.claimNextQueued()];
    // a live worker comes up with A's third root and B's first waiting
    await dead.enqueue(queuedRoot("A-3", { tenantId: "a", queuedAt: new Date(START + 5000) }));
    await dead.enqueue(queuedRoot("B-1", { tenantId: "b", queuedAt: new Date(START + 6000) }));
    fair.startWorker(1);
    await vi.waitFor(() => {
      expect(fair.started).toEqual(["B-1"]);
    });

    // the tenant is at its cap: its third root waits, the other tenant runs
    expect(fair.started).toEqual(["B-1"]);

    // the sweep of the live worker finds the two rows `Running` with no record that moved: it queues them again
    await fair.clock.advance(seconds(31));
    expect(lost.map((row) => row?.executionId)).toEqual(["A-1", "A-2"]);
    await flush();

    expect(fair.runningOf("a")).toBe(2);
    expect([...fair.started].sort()).toEqual(["A-1", "A-2", "B-1"]);
    await fair.end("A-1");
    expect(fair.started).toContain("A-3");
  });
});

describe("#1616: what a claim is asked to keep to", () => {
  const settings = (over: Partial<QueueFairness>): QueueFairness => ({ balancing: Fifo, ...over });

  it("nothing for fifo with no cap: the order of 0.1.3", () => {
    expect(new QueueFairnessWiring(settings({})).claim("root")).toBeUndefined();
    expect(new QueueFairnessWiring(settings({})).claim("child")).toBeUndefined();
  });

  it("the strategy and the cluster cap; the tenants at the instance's cap are excluded from the roots, never from the children", () => {
    const wiring = new QueueFairnessWiring(
      settings({
        balancing: TenantRoundRobin,
        maxConcurrentPerTenant: 3,
        maxConcurrentPerTenantOnInstance: 2,
      }),
    );
    wiring.entered("a");
    expect(wiring.claim("root")).toEqual({ strategy: TenantRoundRobin, maxConcurrentPerTenant: 3 });
    wiring.entered("a");
    wiring.entered("b");
    expect(wiring.claim("root")).toEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 3,
      excludeTenantIds: ["a"],
    });
    expect(wiring.claim("child")).toEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 3,
    });
    wiring.left("a");
    expect(wiring.claim("root")?.excludeTenantIds).toBeUndefined();
    wiring.left("a");
    wiring.left("a");
    expect(wiring.hasCaps).toBe(true);
    expect(new QueueFairnessWiring(settings({ balancing: TenantRoundRobin })).hasCaps).toBe(false);
  });

  it("Q3: with both caps at 1 and the root waiting for its child, the instance claims the child and no other root of the tenant", async () => {
    const clock = new VirtualClock();
    const database = new InMemoryDatabase();
    const context = applicationContextOf({
      name: "fair",
      version: "1.0.0",
      instanceId: "w-1",
      startedAt: new Date(0),
      profiles: ["test"],
    });
    const roots = new InMemoryRootExecutionQueueRepository(clock, context, database);
    const children = new InMemoryChildExecutionQueueRepository(clock, context, database);
    const wiring = new QueueFairnessWiring(
      settings({
        balancing: TenantRoundRobin,
        maxConcurrentPerTenant: 1,
        maxConcurrentPerTenantOnInstance: 1,
      }),
    );
    const nextRoot = () => roots.claimNextQueued(undefined, undefined, wiring.claim("root"));
    await roots.enqueue(queuedRoot("r-1", { tenantId: "a", queuedAt: new Date(START) }));
    await roots.enqueue(queuedRoot("r-2", { tenantId: "a", queuedAt: new Date(START + 1000) }));
    expect((await nextRoot())?.executionId).toBe("r-1");
    wiring.entered("a");
    await children.saveIfAbsent(queuedChild("c-1", { tenantId: "a", rootExecutionId: "r-1" }));

    const child = await children.claimFirstByStatusQueuedOrderByDepthDesc(
      undefined,
      wiring.claim("child"),
    );
    expect(child?.executionId).toBe("c-1");
    wiring.entered("a");
    expect(await nextRoot()).toBeUndefined();
  });

  it("an instance cap alone under fifo excludes by tenant and sets no cluster cap", () => {
    const wiring = new QueueFairnessWiring(settings({ maxConcurrentPerTenantOnInstance: 1 }));
    expect(wiring.claim("root")).toBeUndefined();
    wiring.entered("a");
    expect(wiring.claim("root")).toEqual({ strategy: Fifo, excludeTenantIds: ["a"] });
  });
});
