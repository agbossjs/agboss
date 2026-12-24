import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import type { ProbedTree } from "../../infrastructure/tree-data-probe.js";
import { days, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import { LEASE_FENCE_GC_COLLECTED_CASES } from "./execution-lease-fence-gc-collected.cases.js";
import { LEASE_FENCE_GC_CLAIM_CASES } from "./execution-lease-fence-gc-claims.cases.js";
import { LEASE_FENCE_GC_OVERLAP_CASES } from "./execution-lease-fence-gc-overlap.cases.js";
import { LEASE_FENCE_GC_PAGE_CASES } from "./execution-lease-fence-gc-pages.cases.js";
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
    name: "#1689 race: an erasure's mark between the stores' answer and the removal keeps the row for good (P9)",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "erased-meanwhile");
      await leasesSwept(instances);

      const gone = await collect(second, clock.now(), 10, async (tree) => {
        await first.markErased({ ...tree, ownerId: undefined, threadId: undefined });
        return false;
      });

      expect(gone).toEqual([]);
      expect(await ownersTrees(first, "owner-of-erased-meanwhile")).toEqual(["erased-meanwhile"]);
    },
  },
  {
    name: "#1689 thread locator: a row of the same owner and thread in another tenant is no sibling — each asks about its thread",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      for (const tenantId of [TENANT, "another-tenant"]) {
        // an id is one across tenants: each tenant's tree has its own
        const root = `root-of-${tenantId}`;
        const keys = { tenantId, executionId: root, rootExecutionId: root };
        await first.claimExecutionId({ ...keys, ownerId: "same-owner", threadId: "same-thread" });
        const lease = await first.acquire(tenantId, root, LEASE);
        if (lease === undefined) throw new Error("a free tree's first acquire must take it");
        await first.release(lease);
      }
      await leasesSwept(instances);
      const threads: (string | undefined)[] = [];

      await collect(second, clock.now(), 10, (tree) => {
        threads.push(tree.threadId);
        return Promise.resolve(true);
      });

      expect(threads).toEqual(["same-thread", "same-thread"]);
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
      // the first instance's cursor past "a" (kept): its next ask reads "b" alone and never marks "a" — the second's own
      // reading of the sibling, not a mark of the first's, is what keeps "a"
      expect(await collect(first, clock.now(), 1, () => Promise.resolve(true))).toEqual([]);

      const gone = await collect(second, clock.now(), 1, async (tree) => {
        // while "a" is asked about (relying on "b"), another instance collects "b" (relying on "a")
        if (tree.rootExecutionId === "a")
          expect(
            rootsOf(
              await collect(first, clock.now(), 1, (other) => Promise.resolve(threadHeld(other))),
            ),
          ).toEqual(["b"]);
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
  ...LEASE_FENCE_GC_OVERLAP_CASES,
  ...LEASE_FENCE_GC_CLAIM_CASES,
  ...LEASE_FENCE_GC_PAGE_CASES,
];
