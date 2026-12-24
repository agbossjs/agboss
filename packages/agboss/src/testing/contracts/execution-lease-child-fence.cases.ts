import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { days } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  LEASE,
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  nothingHeld,
  ownersTrees,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * The leases of child executions in the GC of fence rows (#1689). A child's fenced writes read the tree's marks on the ROOT's
 * fence row, so that row stays while any execution of the tree may still write under a lease of its own, and once it went no
 * execution of the tree is taken — not even a child that never had a lease, which left no last token of its own.
 */

export const LEASE_CHILD_FENCE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689 child lease: the root's fence row stays while a child of the tree has a lease row, and goes once that is swept too",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "tree");
      const child = await first.acquire(TENANT, "tree/child", days(3));
      if (child === undefined) throw new Error("the child's lease must be free");
      await leasesSwept(instances);

      expect(await collect(second, clock.now(), 10, nothingHeld)).toEqual([]);
      expect(await ownersTrees(first, "owner-of-tree")).toEqual(["tree"]);

      await first.release(child);
      await clock.advance(days(3));
      expect(await collect(second, clock.now(), 10, nothingHeld)).toEqual([]);
      await leasesSwept(instances);
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["tree"]);
    },
  },
  {
    name: "#1689 child lease: a child taken while the stores are asked keeps the root's fence row",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "tree");
      await leasesSwept(instances);

      const gone = await collect(second, clock.now(), 10, async () => {
        expect((await first.acquire(TENANT, "tree/child", LEASE))?.token).toBe(1);
        return false;
      });

      expect(gone).toEqual([]);
      expect(await ownersTrees(first, "owner-of-tree")).toEqual(["tree"]);
    },
  },
  {
    name: "#1689 child lease: a child whose lease was retired (its work is over) does not keep the root's fence row",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "tree");
      const child = await first.acquire(TENANT, "tree/child", LEASE);
      if (child === undefined) throw new Error("the child's lease must be free");
      await first.retire(child);
      await leasesSwept(instances);

      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["tree"]);
      expect(await first.acquire(TENANT, "tree/child", LEASE)).toBeUndefined();
    },
  },
  {
    name: "#1689 child lease: a child of a collected tree is never taken, though it never had a lease: the marks its writes are checked against are gone",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "tree");
      await leasesSwept(instances);
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["tree"]);

      expect(await second.acquire(TENANT, "tree/child", LEASE)).toBeUndefined();
    },
  },
];
