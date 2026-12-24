import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ProbedTree } from "../../infrastructure/tree-data-probe.js";
import { seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  nothingHeld,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * The GC of fence rows, by page and by key (#1689 review): one ask reads one page of candidates and the next goes on after
 * it (so the sweep's budget is checked between pages and rows the stores keep never starve the ones behind them); a row
 * of no owner is asked about without its thread; a tree claimed with no key has no fence row to collect.
 */

/** Every root the stores were asked about, in order; they hold everything. */
function recorder(): {
  readonly asked: string[];
  readonly holdsData: (tree: ProbedTree) => Promise<boolean>;
} {
  const asked: string[] = [];
  return {
    asked,
    holdsData: (tree) => {
      asked.push(tree.rootExecutionId);
      return Promise.resolve(true);
    },
  };
}

export const LEASE_FENCE_GC_PAGE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689 pages: one ask reads one page of candidates, in the order of their lease's end; the next goes on after it, and after the last it starts over",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      // ended in the order opposite to their names: the order is the lease's end, not the key
      for (const root of ["page-c", "page-b", "page-a"]) {
        await endedTree(first, root);
        await clock.advance(seconds(1));
      }
      await leasesSwept(instances);
      // a row the sweep never stamped (its lease still held) is no candidate, never asked about
      await first.claimExecutionId({
        tenantId: TENANT,
        executionId: "page-live",
        ownerId: "o",
        threadId: "t",
      });
      await first.acquire(TENANT, "page-live", seconds(30));
      const { asked, holdsData } = recorder();

      for (let ask = 0; ask < 5; ask += 1) await collect(second, clock.now(), 1, holdsData);

      // the fourth ask finds nothing after the last candidate: the fifth starts over
      expect(asked).toEqual(["page-c", "page-b", "page-a", "page-c"]);
    },
  },
  {
    name: "#1689 pages: rows whose lease ended at the same moment are read in the order of their keys, one page each",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      for (const root of ["tie-y", "tie-z", "tie-x"]) await endedTree(first, root);
      await leasesSwept(instances);
      const { asked, holdsData } = recorder();

      for (let ask = 0; ask < 5; ask += 1) await collect(second, clock.now(), 1, holdsData);

      expect(asked).toEqual(["tie-x", "tie-y", "tie-z", "tie-x"]);
    },
  },
  {
    name: "#1689 horizon: a row whose lease ended exactly at the cutoff stays; a millisecond later it goes",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const lease = await endedTree(first, "edge");
      await leasesSwept(instances);
      const ended = lease.expiresAt.getTime();

      expect(await collect(second, new Date(ended), 10, nothingHeld)).toEqual([]);
      expect(rootsOf(await collect(second, new Date(ended + 1), 10, nothingHeld))).toEqual([
        "edge",
      ]);
      expect(clock.now().getTime()).toBeGreaterThan(ended);
    },
  },
  {
    name: "#1689: a row of no owner locates no thread for one — it is asked about without its thread, needs no other row, and goes",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "threaded-only", { thread: "thread-of-nobody" });
      await endedTree(first, "owned-only", { owner: "owner-without-thread" });
      await leasesSwept(instances);
      const threads: (string | undefined)[] = [];

      const gone = await collect(second, clock.now(), 10, (tree) => {
        threads.push(tree.threadId);
        return Promise.resolve(false);
      });

      expect(rootsOf(gone)).toEqual(["owned-only", "threaded-only"]);
      expect(threads).toEqual([undefined, undefined]);
    },
  },
  {
    name: "#1689: a tree claimed with no key has no fence row — the lease sweep writes none, and the GC of fence rows has nothing to take",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "keyless", {});
      await leasesSwept(instances);

      expect(await collect(second, clock.now(), 10, nothingHeld)).toEqual([]);
      expect(await second.acquire(TENANT, "keyless", seconds(30))).toBeUndefined();
    },
  },
  {
    name: "#1689 race: a row another instance collects while the stores are asked is not removed twice, nor counted",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "taken-meanwhile");
      await leasesSwept(instances);
      let inner: readonly unknown[] = [];

      const gone = await collect(second, clock.now(), 10, async () => {
        inner = rootsOf(await collect(first, clock.now(), 10, nothingHeld));
        return false;
      });

      expect(inner).toEqual(["taken-meanwhile"]);
      expect(gone).toEqual([]);
    },
  },
  {
    name: "#1689 race: a row of no thread relies on no other row — its twin collected meanwhile does not keep it",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const keys = { owner: "twin-owner" };
      await endedTree(first, "twin-a", keys);
      await clock.advance(seconds(1));
      await endedTree(first, "twin-b", keys);
      await leasesSwept(instances);
      // the first instance's cursor past twin-a (kept): its next ask reads twin-b alone, never marks twin-a again
      expect(await collect(first, clock.now(), 1, () => Promise.resolve(true))).toEqual([]);

      const gone = await collect(second, clock.now(), 1, async (tree) => {
        if (tree.rootExecutionId === "twin-a")
          expect(rootsOf(await collect(first, clock.now(), 1, nothingHeld))).toEqual(["twin-b"]);
        return false;
      });

      expect(rootsOf(gone)).toEqual(["twin-a"]);
    },
  },
];
