/**
 * #1614 x #1689: a root that `app.enqueue` accepted may have no record yet: the ingress leaves it to the worker when its write
 * fails. The sweep of ended trees asks the root queue before it takes a tree without a record for ended: the end is for good, no
 * worker could take the root afterwards. Judged by the application's own rule (`retentionSourcesOf`), on both core stores.
 */
import { describe, expect, it } from "vitest";
import type { AssembledApplication } from "../../src/application/assemble.js";
import { retentionSourcesOf } from "../../src/application/retention-sources.js";
import type { Infrastructure } from "../../src/infrastructure/contracts.js";
import type { ErasureStores } from "../../src/testing/contracts/erasure-data.js";
import { inWorld, type Case } from "../../src/testing/contracts/erasure-world.js";
import { queuedRoot } from "../../src/testing/contracts/queued-root.js";
import { TENANT, emptyTree } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { sqliteErasureTarget } from "../infrastructure/contracts/erasure-world.js";
import { inMemoryProbeTarget } from "../infrastructure/contracts/in-memory-probe-world.js";

type RootQueue = NonNullable<ErasureStores["rootQueue"]>;

/** What the application over the world's stores says of its ended trees, with this look at the root queue. */
function endedTreesOf(world: Case, rootQueue: Pick<RootQueue, "findByTenantIdAndExecutionId">) {
  const { leases, records } = world.world.stores;
  const { endedTrees } = retentionSourcesOf(
    asFixture<Infrastructure>({
      ...{ records, executionLeases: leases, clock: world.clock, checkpointer: {} },
      ...{ rootQueue, a2aFiles: {}, a2aTasks: {} },
    }),
    asFixture<AssembledApplication>({
      ...{ name: "ours", workflows: [], schedules: [], endpoints: [], componentOptions: new Map() },
      ...{ auditLogRetention: hours(24), ledgerEntryRetention: hours(24) },
      pauseRecordRetention: hours(24),
    }),
  );
  if (endedTrees === undefined) throw new Error("the application sweeps ended trees");
  return endedTrees;
}

/** One look of the lease sweep, as the application over the world's stores makes it. */
async function sweep(world: Case, rootQueue: Pick<RootQueue, "findByTenantIdAndExecutionId">) {
  const { leases } = world.world.stores;
  const endedTrees = endedTreesOf(world, rootQueue);
  const cutoff = new Date(world.clock.now().getTime() - endedTrees.horizon);
  const gone = await leases.deleteEndedTreeMetadataBefore(cutoff, 10, endedTrees.isEnded);
  return gone.map(({ rootExecutionId }) => rootExecutionId);
}

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1614 x #1689: an accepted root without a record ($name)",
  (target) => {
    /** A root in the queue, its lease taken once and put back, no record of it, past the horizon. */
    const inWaiting = (body: (world: Case, queue: RootQueue) => Promise<void>): Promise<void> =>
      inWorld(target, async (world) => {
        const { leases, records, rootQueue } = world.world.stores;
        if (rootQueue === undefined || records === undefined)
          throw new Error("the set has a root queue and records");
        await emptyTree(leases, "accepted", "accepted-thread");
        // this application's own tree: its build identity is what says so once there is no record
        await records.builds.stampExecution({
          ...{ tenantId: TENANT, rootExecutionId: "accepted", application: "ours" },
          build: { buildId: "build-1", snapshotHash: "s", buildSequence: 1 },
        });
        await rootQueue.enqueue(
          queuedRoot("accepted", { tenantId: TENANT, threadId: "accepted-thread" }),
        );
        await world.clock.advance(days(400));
        await body(world, rootQueue);
      });
    const taken = (world: Case) =>
      world.world.stores.leases.acquire(TENANT, "accepted", seconds(30));

    it("one that waits in the queue is not ended: a worker still takes it", () =>
      inWaiting(async (world, queue) => {
        expect(await sweep(world, queue)).toEqual([]);
        expect((await taken(world))?.token).toBe(2);
      }));

    it("one that is paused in the queue is not ended (#1890)", () =>
      inWaiting(async (world, queue) => {
        expect(await queue.parkByTenantIdAndExecutionId(TENANT, "accepted")).toBe(true);
        expect(await sweep(world, queue)).toEqual([]);
        expect((await taken(world))?.token).toBe(2);
      }));

    it("one a worker claimed is not ended", () =>
      inWaiting(async (world, queue) => {
        const claimed = {
          findByTenantIdAndExecutionId: async (tenantId: string, id: string) => {
            const row = await queue.findByTenantIdAndExecutionId(tenantId, id);
            return row && { ...row, status: "running" as const };
          },
        };
        expect(await sweep(world, asFixture<RootQueue>(claimed))).toEqual([]);
        expect((await taken(world))?.token).toBe(2);
      }));

    it("one whose row is an erased root's has ended, whatever status the row says", () =>
      inWaiting(async (world, queue) => {
        const erased = {
          findByTenantIdAndExecutionId: async (tenantId: string, id: string) => {
            const row = await queue.findByTenantIdAndExecutionId(tenantId, id);
            return row && { ...row, erased: true };
          },
        };
        // the rule alone: the store looks at its own row too, and that one is not erased here
        const { isEnded } = endedTreesOf(world, erased);
        expect(await isEnded({ tenantId: TENANT, rootExecutionId: "accepted" })).toBe(true);
        const open = endedTreesOf(world, queue);
        expect(await open.isEnded({ tenantId: TENANT, rootExecutionId: "accepted" })).toBe(false);
      }));

    it("a look at the queue that fails is no proof of an end", () =>
      inWaiting(async (world) => {
        const failing = {
          findByTenantIdAndExecutionId: () => Promise.reject(new Error("the queue is away")),
        };
        expect(await sweep(world, failing)).toEqual([]);
        expect((await taken(world))?.token).toBe(2);
      }));

    it("once the queue has no row of it, a tree without a record has ended", () =>
      inWaiting(async (world, queue) => {
        expect(await queue.withdrawQueuedByExecutionId(TENANT, "accepted")).toBe(true);
        expect(await sweep(world, queue)).toEqual(["accepted"]);
        expect(await taken(world)).toBeUndefined();
      }));
  },
);
