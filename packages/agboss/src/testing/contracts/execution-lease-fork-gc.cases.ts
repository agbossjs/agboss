import { expect } from "vitest";
import { ForkSourceGoneError } from "../../core/erasure-errors.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { days, seconds } from "../../units/index.js";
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
import {
  claimedFork,
  endedFork,
  expectNothingClaimed,
  forksOf,
} from "./execution-lease-forks.cases.js";

/** What the GC of fence rows (#1689) does with a row a fork names. */
export const LEASE_FORK_GC_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1621 GC: of A <- B <- C with C alive, neither B nor A loses its row, however long they are over; after C ends they go, the last fork first",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "a");
      await endedFork(first, "b", "a");
      await claimedFork(first, "c", "b");
      const live = await first.acquire(TENANT, "c", days(500));
      await leasesSwept(instances);
      await clock.advance(days(400));

      expect(await collect(second, clock.now(), 10, nothingHeld)).toEqual([]);
      expect(await forksOf(first, "a")).toEqual(["b"]);
      expect(await forksOf(first, "b")).toEqual(["c"]);

      if (live === undefined) throw new Error("a free tree's first acquire must take it");
      await first.release(live);
      // a released lease is swept after the end it was taken for
      await clock.advance(days(200));
      await leasesSwept(instances);
      // a store that declares it keeps its rows collects none, and the chain stays whole
      const collects = second.deleteCollectableFencesBefore !== undefined;
      for (const root of ["c", "b", "a"])
        expect(rootsOf(await collect(second, clock.now(), 10, nothingHeld))).toEqual(
          collects ? [root] : [],
        );
    },
  },
  {
    name: "#1621 GC: an erased fork keeps its own row for good, and no longer its source's",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "a");
      await endedFork(first, "b", "a");
      await leasesSwept(instances);
      await first.markErased({ tenantId: TENANT, rootExecutionId: "b" });

      const gone = await collect(second, clock.now(), 10, nothingHeld);

      expect(rootsOf(gone)).toEqual(
        second.deleteCollectableFencesBefore === undefined ? [] : ["a"],
      );
      expect(await ownersTrees(first, "owner-of-b")).toEqual(["b"]);
    },
  },
  {
    name: "#1621 race: a fork claimed while another instance collects its source, after the stores answered, keeps the source's row",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "b");
      await leasesSwept(instances);
      let claimed: unknown = "not tried";

      const gone = await collect(second, clock.now(), 10, async () => {
        claimed = await claimedFork(first, "c", "b");
        return false;
      });

      if (second.deleteCollectableFencesBefore === undefined) return;
      expect(claimed).toBe(true);
      expect(gone).toEqual([]);
      expect(await forksOf(second, "b")).toEqual(["c"]);
      expect(await ownersTrees(second, "owner-of-b")).toEqual(["b"]);
    },
  },
  {
    name: "#1621 race: a fork claimed after its source's row was collected is refused, and the row is not written again",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "b");
      await leasesSwept(instances);
      const gone = await collect(second, clock.now(), 10, nothingHeld);
      if (second.deleteCollectableFencesBefore === undefined) return;
      expect(rootsOf(gone)).toEqual(["b"]);

      const known = { rootExecutionId: "b", ownerId: "owner-of-b", threadId: "thread-of-b" };
      await expect(claimedFork(first, "c", known)).rejects.toBeInstanceOf(ForkSourceGoneError);

      expect(await ownersTrees(second, "owner-of-b")).toEqual([]);
      expect(await forksOf(second, "b")).toEqual([]);
      await expectNothingClaimed(first, "c");
      await clock.advance(seconds(1));
      expect(await first.acquire(TENANT, "b", LEASE)).toBeUndefined();
    },
  },
];
