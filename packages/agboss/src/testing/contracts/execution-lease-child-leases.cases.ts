import { expect } from "vitest";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { days } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  LEASE,
  TENANT,
  endedTree,
  rootsOf,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * The leases of child executions in the sweep of ended trees (#1689): a child that runs on another instance holds a lease of
 * its own, keyed by the CHILD's execution id, and releases it un-retired when it pauses. Its key is no root: the sweep must
 * resolve it to the root it was claimed under (`claimExecutionId`) and read "ended", "held" and "erased" of that root, where
 * it looks and again where it removes. Read by the child's own id every one of them says "nothing here", and a child that
 * waits for a person longer than the horizon would be barred for good while its tree still waits for it.
 */

const treeOf = (rootExecutionId: string) => ({ tenantId: TENANT, rootExecutionId });

const HOLD = { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-a" };

/** The lease of `executionId` taken and given up un-retired: what a child that pauses leaves for its resume. */
export async function leasedOnce(
  store: ExecutionLeaseRepository,
  executionId: string,
): Promise<void> {
  const lease = await store.acquire(TENANT, executionId, LEASE);
  if (lease === undefined) throw new Error(`the lease of ${executionId} must be free`);
  await store.release(lease);
}

/** A tree with a child and a grandchild, both claimed under the top root, each with a released lease. */
async function treeWithChildren(store: ExecutionLeaseRepository, root: string): Promise<void> {
  await endedTree(store, root);
  await store.claimExecutionId({
    tenantId: TENANT,
    executionId: `${root}/child/grandchild`,
    rootExecutionId: root,
  });
  await leasedOnce(store, `${root}/child`);
  await leasedOnce(store, `${root}/child/grandchild`);
}

/** The sweep a day later, with `answer` for every tree it asks about; the lease keys removed, and the ids asked. */
async function sweptWith(
  { clock, second }: Instances,
  answer: (root: string) => boolean | Promise<boolean>,
): Promise<{ readonly gone: string[]; readonly asked: string[] }> {
  await clock.advance(days(1));
  const asked: string[] = [];
  const gone = await second.deleteEndedTreeMetadataBefore(clock.now(), 100, async (tree) => {
    asked.push(tree.rootExecutionId);
    return answer(tree.rootExecutionId);
  });
  return { gone: rootsOf(gone), asked };
}

const CHILDREN = ["root/child", "root/child/grandchild"];

/** Each child's next take goes on from its old token: its lease row stayed. */
async function expectTakenAgain(store: ExecutionLeaseRepository): Promise<void> {
  for (const child of CHILDREN)
    expect((await store.acquire(TENANT, child, LEASE))?.token, child).toBe(2);
}

/** What happens to the root between the sweep's question and its removal. */
const RACES: readonly (readonly [string, (store: ExecutionLeaseRepository) => Promise<unknown>])[] =
  [
    ["held", (store) => store.raiseFrameworkHold(treeOf("root"), HOLD)],
    [
      "erased",
      (store) => store.markErased({ ...treeOf("root"), ownerId: undefined, threadId: undefined }),
    ],
  ];

export const LEASE_CHILD_LEASE_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "a paused child's lease stays while its root has not ended: the question names the root, never the child (nested children too), and the next take continues at token 2",
    run: async (instances: Instances): Promise<void> => {
      await treeWithChildren(instances.first, "root");

      const { gone, asked } = await sweptWith(instances, (root) => root !== "root");

      expect([...new Set(asked)]).toEqual(["root"]);
      expect(gone).toEqual([]);
      await expectTakenAgain(instances.second);
    },
  },
  {
    name: "a child's lease of a held tree stays, whatever the caller calls ended: the hold is on the root's fence row",
    run: async (instances: Instances): Promise<void> => {
      await treeWithChildren(instances.first, "root");
      await instances.first.raiseFrameworkHold(treeOf("root"), HOLD);

      const { gone, asked } = await sweptWith(instances, () => true);

      expect({ gone, asked }).toEqual({ gone: [], asked: [] });
      await expectTakenAgain(instances.second);
    },
  },
  {
    name: "a child's lease of an erased tree stays like its root's: the tombstone is on the root's fence row",
    run: async (instances: Instances): Promise<void> => {
      await treeWithChildren(instances.first, "root");
      await instances.first.markErased({
        ...treeOf("root"),
        ownerId: undefined,
        threadId: undefined,
      });

      expect(await sweptWith(instances, () => true)).toEqual({ gone: [], asked: [] });
    },
  },
  ...RACES.map(([what, change]): ContractCase<ExecutionLeaseRepository> => ({
    name: `a child's lease stays when its root is ${what} between the question and the removal`,
    run: async (instances: Instances): Promise<void> => {
      await treeWithChildren(instances.first, "root");

      const { gone } = await sweptWith(instances, async () => {
        await change(instances.first);
        return true;
      });

      expect(gone).toEqual([]);
    },
  })),
  {
    name: "a child's lease of an ended tree goes with it, and the child is never taken again",
    run: async (instances: Instances): Promise<void> => {
      await treeWithChildren(instances.first, "root");

      const { gone } = await sweptWith(instances, () => true);

      expect(gone).toEqual(["root", ...CHILDREN]);
      for (const child of CHILDREN)
        expect(await instances.first.acquire(TENANT, child, LEASE), child).toBeUndefined();
    },
  },
  {
    name: "a lease whose id its tenant never claimed stays and is not asked about: no tree is known for it, so nothing says that tree ended",
    run: async (instances: Instances): Promise<void> => {
      await instances.first.claimExecutionId({
        tenantId: "another-tenant",
        executionId: "elsewhere",
        rootExecutionId: "root-elsewhere",
      });
      await leasedOnce(instances.first, "unclaimed");
      await leasedOnce(instances.first, "elsewhere");

      expect(await sweptWith(instances, () => true)).toEqual({ gone: [], asked: [] });

      for (const id of ["unclaimed", "elsewhere"])
        expect((await instances.second.acquire(TENANT, id, LEASE))?.token, id).toBe(2);
    },
  },
];
