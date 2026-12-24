import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { TreeGone } from "../../infrastructure/tree-gone.js";
import { days } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  LEASE,
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * What bounds the two sweeps of ended trees (#1689 re-review): the lease sweep removes no more than it was asked for and, cut
 * short by its budget, goes on behind the trees it kept; a store that fails while it is asked leaves no mark. And what a store
 * outside the lease store's transaction reads of those marks (`treeGoneOf`).
 */

/** Four ended trees, their leases released in this order. */
async function endedInOrder({ first, clock }: Instances): Promise<void> {
  for (const root of ["kept-1", "kept-2", "kept-3", "over"]) {
    await endedTree(first, root);
    await clock.advance(days(1));
  }
}

const goneOf = (store: ExecutionLeaseRepository, executionId: string) =>
  store.treeGoneOf({ tenantId: TENANT, executionId });

export const LEASE_ENDED_TREE_BOUND_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689: the lease sweep removes at most `limit` leases an ask, the rest at the next ones",
    run: async (instances: Instances): Promise<void> => {
      const { clock, second } = instances;
      await endedInOrder(instances);
      const ask = () =>
        second.deleteEndedTreeMetadataBefore(clock.now(), 3, () => Promise.resolve(true));

      const firstAsk = await ask();
      const nextAsk = await ask();

      expect(firstAsk).toHaveLength(3);
      expect(rootsOf([...firstAsk, ...nextAsk])).toEqual(["kept-1", "kept-2", "kept-3", "over"]);
    },
  },
  {
    name: "#1689: a lease sweep whose budget is over goes on behind the trees it kept at the next ask — they never starve the ones after them",
    run: async (instances: Instances): Promise<void> => {
      const { clock, second } = instances;
      await endedInOrder(instances);
      const gone: string[] = [];

      // each ask decides one candidate at least, so four reach the last one
      for (let ask = 0; ask < 4; ask += 1)
        gone.push(
          ...rootsOf(
            await second.deleteEndedTreeMetadataBefore(
              clock.now(),
              10,
              (tree) => Promise.resolve(tree.rootExecutionId === "over"),
              () => true,
            ),
          ),
        );

      expect(gone).toEqual(["over"]);
    },
  },
  {
    name: "#1689: a store that fails while it is asked fails the ask and leaves no mark: the row stays, the tree's writes are taken again",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "probe-fails");
      await leasesSwept(instances);

      await expect(
        collect(second, clock.now(), 10, () => Promise.reject(new Error("a store failed"))),
      ).rejects.toThrow("a store failed");

      expect(await goneOf(first, "probe-fails")).toBeUndefined();
      expect(rootsOf(await collect(first, clock.now(), 10, () => Promise.resolve(false)))).toEqual([
        "probe-fails",
      ]);
    },
  },
  {
    name: "#1689 treeGoneOf: a tree is said to be collecting while the stores are asked, collected once its row went — by any id of the tree — and neither when a store holds it",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "goes");
      await endedTree(first, "stays");
      await leasesSwept(instances);
      expect(await goneOf(first, "goes")).toBeUndefined();
      const during: unknown[] = [];

      await collect(second, clock.now(), 10, async ({ rootExecutionId }) => {
        during.push(await goneOf(first, `${rootExecutionId}/child`));
        return rootExecutionId === "stays";
      });

      expect(during).toEqual([TreeGone.Collecting, TreeGone.Collecting]);
      expect(await goneOf(first, "goes")).toBe(TreeGone.Collected);
      expect(await goneOf(first, "goes/child")).toBe(TreeGone.Collected);
      expect(await goneOf(first, "stays")).toBeUndefined();
      expect(await first.treeGoneOf({ tenantId: "other", executionId: "goes" })).toBeUndefined();
    },
  },
  {
    name: "#1689 closeUnusedExecutionId: an id nothing ran under is never taken or claimed again and its fence row is collected past the horizon; a tree that has a lease, and an id that only waits, stay as they are",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      const claim = (executionId: string) =>
        first.claimExecutionId({
          ...{ tenantId: TENANT, executionId },
          ...{ ownerId: "one-owner", threadId: `thread-of-${executionId}` },
        });
      await claim("unused");
      await claim("taken");
      const lease = await first.acquire(TENANT, "taken", LEASE);
      if (lease === undefined) throw new Error("the free tree is taken");

      for (const executionId of ["unused", "taken", "never-claimed"])
        await second.closeUnusedExecutionId?.({ tenantId: TENANT, executionId });

      expect(await first.renew(lease, LEASE)).toBeDefined();
      const free = () => Promise.resolve(false);
      // not due yet: it counts as ended now
      expect(await collect(first, clock.now(), 10, free)).toEqual([]);
      await first.release(lease);
      await claim("waiting");
      await clock.advance(days(1));
      // the question says that nothing ran under the closed id; one that was only claimed waits, and is not asked about
      const asked: [string, boolean][] = [];
      const again = await second.acquire(TENANT, "taken", LEASE);
      if (again === undefined) throw new Error("a tree that ran is taken again");
      expect(again.token).toBe(lease.token + 1);
      await second.release(again);
      await clock.advance(days(1));
      const gone = rootsOf(
        await collect(first, clock.now(), 10, (tree) => {
          asked.push([tree.rootExecutionId, tree.isUnused === true]);
          return free();
        }),
      );
      if (first.keepsFenceRows === undefined) {
        expect(asked).toEqual([["unused", true]]);
        expect(gone, "a store that collects closes unused ids").toEqual(["unused"]);
        expect(await second.acquire(TENANT, "unused", LEASE)).toBeUndefined();
        // a tree that ran is never called unused, not even one that ran once
        await second.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
        await clock.advance(days(1));
        const ran: (boolean | undefined)[] = [];
        await collect(first, clock.now(), 10, (tree) => {
          ran.push(tree.isUnused === true);
          return Promise.resolve(true);
        });
        expect(ran).toEqual([false]);
      }
      expect(await claim("unused")).toBe(false);
    },
  },
  {
    name: "#1876 isLeaseRemoved: only of a key whose lease the sweep removed, so a wait for it ends; a free, held, released, retired or unknown one, and another tenant's, is not removed",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const removed = async (executionId: string, tenantId = TENANT) =>
        second.isLeaseRemoved?.({ tenantId, rootExecutionId: executionId });
      await endedTree(first, "goes");
      expect(await removed("goes"), "a store that ends trees says which").toBe(false);
      await leasesSwept(instances);
      await endedTree(first, "free");
      await endedTree(first, "held");
      await endedTree(first, "retired");
      const held = await first.acquire(TENANT, "held", days(2));
      const retired = await first.acquire(TENANT, "retired", LEASE);
      if (held === undefined || retired === undefined) throw new Error("a free tree is taken");
      await first.retire(retired);

      expect(await second.acquire(TENANT, "goes", LEASE)).toBeUndefined();
      expect(await removed("goes")).toBe(true);
      for (const executionId of ["free", "held", "retired", "never-claimed"])
        expect(await removed(executionId), executionId).toBe(false);
      expect(await removed("goes", "other")).toBe(false);

      // and still, once the fence row went too: for the root and for a child that never had a lease
      await clock.advance(days(1));
      await collect(second, clock.now(), 10, () => Promise.resolve(false));
      expect(await removed("goes")).toBe(true);
      if (second.keepsFenceRows === undefined) expect(await removed("goes/child")).toBe(true);
    },
  },
];
