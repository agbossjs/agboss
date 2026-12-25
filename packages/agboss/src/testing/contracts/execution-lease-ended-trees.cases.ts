import { expect } from "vitest";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { days, seconds } from "../../units/index.js";
import { pingOf, registerContract, type ContractCase } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { LEASE_CHILD_FENCE_CASES } from "./execution-lease-child-fence.cases.js";
import { LEASE_CHILD_LEASE_CASES } from "./execution-lease-child-leases.cases.js";
import { LEASE_ENDED_TREE_BOUND_CASES } from "./execution-lease-ended-trees-bounds.cases.js";
import { LEASE_FORK_GC_CASES } from "./execution-lease-fork-gc.cases.js";
import { LEASE_FENCE_GC_CASES } from "./execution-lease-fence-gc-races.cases.js";
import type { ContractInstances } from "./instance-context.js";

/**
 * The sweep of ended trees' lease rows (#1661): a lease released before the cutoff, of a tree the caller calls ended, goes —
 * the tree is then never taken again (#1689: its last token is kept); a live lease, a tree not ended and an erased one stay. The fence row and the
 * execution ids stay always: after the sweep an erasure by owner, thread or tenant still finds the tree, whatever other
 * store holds its data. A store that sweeps (`deleteEndedTreeMetadataBefore`) runs them with `endedTreeMetadataContract`.
 */

type Instances = ContractInstances<ExecutionLeaseRepository>;

const LEASE = seconds(30);
const ended = () => Promise.resolve(true);

/** A tree claimed for an owner and a thread, its lease taken and released. */
async function endedTree(store: ExecutionLeaseRepository, root: string): Promise<ExecutionLease> {
  await store.claimExecutionId({
    tenantId: "default",
    executionId: root,
    rootExecutionId: root,
    ownerId: `owner-of-${root}`,
    threadId: `thread-of-${root}`,
  });
  const lease = await store.acquire("default", root, LEASE);
  if (lease === undefined) throw new Error("a free tree's first acquire must take it");
  await store.release(lease);
  return lease;
}

const found = async (
  store: ExecutionLeaseRepository,
  scope: Parameters<ExecutionLeaseRepository["treesOfScope"]>[0],
) =>
  (await store.treesOfScope(scope, { limit: 10 })).items.map(
    ({ rootExecutionId }) => rootExecutionId,
  );

export const LEASE_ENDED_TREE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "a lease released before the cutoff goes: the tree is never taken again; its fence and ids stay, so an erasure still finds it",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      await endedTree(first, "root-1");
      await clock.advance(days(1));

      const gone = await second.deleteEndedTreeMetadataBefore(clock.now(), 10, ended);

      expect(gone).toEqual([{ tenantId: "default", rootExecutionId: "root-1" }]);
      expect(
        await found(first, {
          kind: ErasureKind.Owner,
          tenantId: "default",
          ownerId: "owner-of-root-1",
        }),
      ).toEqual(["root-1"]);
      expect(
        await found(first, {
          kind: ErasureKind.Thread,
          tenantId: "default",
          threadId: "thread-of-root-1",
        }),
      ).toEqual(["root-1"]);
      expect(await found(first, { kind: ErasureKind.Tenant, tenantId: "default" })).toEqual([
        "root-1",
      ]);
      expect(
        await first.claimExecutionId({
          tenantId: "default",
          executionId: "root-1",
          rootExecutionId: "root-1",
        }),
      ).toBe(false);
      // #1689: the sweep kept the tree's last token: a collected tree is never taken again (no token restarts at 1)
      expect(await second.acquire("default", "root-1", LEASE)).toBeUndefined();
    },
  },
  {
    name: "a live lease, a lease released after the cutoff and a tree the caller does not call ended keep their rows",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      await endedTree(first, "not-ended");
      await endedTree(first, "recent");
      await first.acquire("default", "live", days(30));
      await clock.advance(days(1));
      const cutoff = new Date(clock.now().getTime() - days(1) + seconds(40));

      const gone = await second.deleteEndedTreeMetadataBefore(cutoff, 10, (tree) =>
        Promise.resolve(tree.rootExecutionId !== "not-ended"),
      );

      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["recent"]);
      expect((await second.acquire("default", "not-ended", LEASE))?.token).toBe(2);
      expect(await second.acquire("default", "live", LEASE)).toBeUndefined();
    },
  },
  {
    name: "an erased tree keeps its lease row and its tombstone for good",
    run: async ({ clock, first, second }: Instances): Promise<void> => {
      await endedTree(first, "erased-root");
      await first.markErased({
        tenantId: "default",
        rootExecutionId: "erased-root",
        ownerId: undefined,
        threadId: undefined,
      });
      await clock.advance(days(400));

      const gone = await second.deleteEndedTreeMetadataBefore(clock.now(), 10, ended);

      expect(gone).toEqual([]);
      expect(await found(first, { kind: ErasureKind.Tenant, tenantId: "default" })).toEqual([
        "erased-root",
      ]);
    },
  },
];

/**
 * The contract of a lease store that sweeps the lease rows of ended trees (#1661, `deleteEndedTreeMetadataBefore`) and their
 * fence rows (#1689, `deleteCollectableFencesBefore`): a store with the defaults (it keeps every row) does not run it. A lease store's own `executionLeaseContract` runs beside it.
 */
export function endedTreeMetadataContract(target: ContractTarget<ExecutionLeaseRepository>): void {
  registerContract(
    "ended trees' lease rows",
    target,
    [
      { cases: LEASE_ENDED_TREE_CASES },
      { title: "what bounds the sweeps (#1689)", cases: LEASE_ENDED_TREE_BOUND_CASES },
      { title: "the leases of child executions (#1689)", cases: LEASE_CHILD_LEASE_CASES },
      { title: "the GC of their fence rows (#1689)", cases: LEASE_FENCE_GC_CASES },
      { title: "child executions in that GC (#1689)", cases: LEASE_CHILD_FENCE_CASES },
      { title: "the forks of a tree in that GC (#1621)", cases: LEASE_FORK_GC_CASES },
    ],
    pingOf,
  );
}
