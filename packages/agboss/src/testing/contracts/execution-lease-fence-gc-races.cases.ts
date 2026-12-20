import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ProbedTree } from "../../infrastructure/tree-data-probe.js";
import { days, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { LEASE_FENCE_GC_COLLECTED_CASES } from "./execution-lease-fence-gc-collected.cases.js";
import {
  LEASE,
  LEASE_FENCE_GC_KEEP_CASES,
  collect,
  TENANT,
  endedTree,
  leasesSwept,
  nothingHeld,
  ownersTrees,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * The GC of ended trees' fence rows (#1689), continued: rows that are not due, a block of an unfinished erasure, the races
 * between the stores' answer and the removal (a takeover, the sibling row going), and the last holder's late calls after it.
 */

const LATER_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689: a row whose lease ended after the cutoff, or whose lease row was never swept, stays",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "swept-late");
      await leasesSwept(instances);
      await endedTree(first, "not-swept");
      await leasesSwept(instances, "not-swept");
      // the cutoff before "swept-late"'s lease ended: nothing is due
      const early = new Date(clock.now().getTime() - days(3));
      expect(await collect(second, early, 10, nothingHeld)).toEqual([]);

      const gone = await collect(second, clock.now(), 10, nothingHeld);

      expect(rootsOf(gone)).toEqual(["swept-late"]);
      expect(await ownersTrees(first, "owner-of-not-swept")).toEqual(["not-swept"]);
    },
  },
  {
    name: "#1689: a row whose keys an unfinished erasure blocks stays until the erasure ends",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "blocked");
      await leasesSwept(instances);
      await first.openErasure({
        jobId: "job-1",
        selector: { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "owner-of-blocked" },
        options: "{}",
      });

      expect(await collect(second, clock.now(), 10, nothingHeld)).toEqual([]);

      await first.cancelErasure("job-1");
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["blocked"]);
    },
  },
  {
    name: "#1689 race: a take between the stores' answer and the removal is refused (the lease's last token was kept), and the row goes with the tree never taken again",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "raced");
      await leasesSwept(instances);
      let taken: unknown = "not tried";

      const gone = await collect(second, clock.now(), 10, async () => {
        taken = await first.acquire(TENANT, "raced", LEASE);
        return false;
      });

      expect(taken).toBeUndefined();
      expect(rootsOf(gone)).toEqual(["raced"]);
      expect(await first.acquire(TENANT, "raced", LEASE)).toBeUndefined();
    },
  },
  {
    name: "#1689 race: the sibling row the look relied on going before the removal keeps the row — the thread is never left without a locator",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const keys = { owner: "owner-r", thread: "thread-r" };
      await endedTree(first, "a", keys);
      await clock.advance(seconds(1));
      await endedTree(first, "b", keys);
      await leasesSwept(instances);
      const threadHeld = (tree: ProbedTree): boolean => tree.threadId === "thread-r";

      const gone = await collect(second, clock.now(), 1, async (tree) => {
        // while "a" is asked about (relying on "b"), another instance collects "b" (relying on "a")
        if (tree.rootExecutionId === "a")
          await collect(first, clock.now(), 10, (other) =>
            Promise.resolve(other.rootExecutionId === "a" || threadHeld(other)),
          );
        return threadHeld(tree);
      });

      expect(gone).toEqual([]);
      expect(await ownersTrees(first, "owner-r")).toEqual(["a"]);
    },
  },
  {
    name: "#1689 late write: after the GC the last holder's renew, yield and reclaim find no lease, and a release changes nothing",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const lease = await endedTree(first, "zombie");
      await leasesSwept(instances);
      expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(["zombie"]);

      expect(await first.renew(lease, LEASE)).toBeUndefined();
      expect(await first.yield(lease)).toBeUndefined();
      expect(await first.reclaim(lease, LEASE)).toBeUndefined();
      await first.release(lease);
      expect(await ownersTrees(first, "owner-of-zombie")).toEqual([]);
    },
  },
];

/** Every case of the GC of fence rows, on the lease store. */
export const LEASE_FENCE_GC_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  ...LEASE_FENCE_GC_KEEP_CASES,
  ...LATER_CASES,
  ...LEASE_FENCE_GC_COLLECTED_CASES,
];
