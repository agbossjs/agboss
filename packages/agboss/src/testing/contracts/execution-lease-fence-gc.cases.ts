import { expect } from "vitest";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { HoldReason } from "../../infrastructure/execution-hold.js";
import type { HoldsDataOfEach, ProbedTree } from "../../infrastructure/tree-data-probe.js";
import type { IsSweepOver } from "../../infrastructure/expiry.js";
import { days, seconds } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";

/**
 * The GC of ended trees' fence rows (#1689, decision C), on the lease store: what `deleteCollectableFencesBefore` removes and
 * what it never does. A row goes only when its lease ended before the cutoff and its lease row is gone, it is neither erased
 * nor held (P9) nor blocked by an unfinished erasure, the stores say they hold no data of the tree, and — the thread locator —
 * either another row of its owner and thread is left after it goes, or the stores hold no data of the thread. The execution
 * ids stay for good. The stores' answers are the case's (`holdsData`): the probes of the stores are proved on their own.
 */

export type Instances = ContractInstances<ExecutionLeaseRepository>;

/** What a case answers about one tree. */
export type HoldsData = (tree: ProbedTree) => Promise<boolean>;

/** The answers about a page of trees, each asked in its turn. */
export const eachOf =
  (holdsData: HoldsData): HoldsDataOfEach =>
  async (trees) => {
    const answers: boolean[] = [];
    for (const tree of trees) answers.push(await holdsData(tree));
    return answers;
  };

/**
 * The store's GC of fence rows, each tree of a page asked about in its turn. A store that declares it keeps them collects
 * nothing; one that has neither the GC nor a declaration fails the case by name.
 */
export const collect = async (
  store: ExecutionLeaseRepository,
  cutoff: Date,
  limit: number,
  holdsData: HoldsData,
  isOver?: IsSweepOver,
): Promise<readonly ExecutionTree[]> => {
  if (store.deleteCollectableFencesBefore !== undefined)
    return store.deleteCollectableFencesBefore(cutoff, limit, eachOf(holdsData), isOver);
  if (store.keepsFenceRows !== undefined) return [];
  throw new Error(
    `${store.constructor.name} has no deleteCollectableFencesBefore and does not say why (keepsFenceRows)`,
  );
};

export const LEASE = seconds(30);
export const TENANT = "default";
export const nothingHeld: HoldsData = () => Promise.resolve(false);

interface Keys {
  readonly owner?: string;
  readonly thread?: string;
}

/** A tree claimed with its keys (and a child execution), its lease taken and released. */
export async function endedTree(
  store: ExecutionLeaseRepository,
  root: string,
  keys: Keys = { owner: `owner-of-${root}`, thread: `thread-of-${root}` },
): Promise<ExecutionLease> {
  await store.claimExecutionId({
    tenantId: TENANT,
    executionId: root,
    rootExecutionId: root,
    ...(keys.owner === undefined ? {} : { ownerId: keys.owner }),
    ...(keys.thread === undefined ? {} : { threadId: keys.thread }),
  });
  await store.claimExecutionId({
    tenantId: TENANT,
    executionId: `${root}/child`,
    rootExecutionId: root,
  });
  const lease = await store.acquire(TENANT, root, LEASE);
  if (lease === undefined) throw new Error("a free tree's first acquire must take it");
  await store.release(lease);
  return lease;
}

/** A day later, the ended trees' lease rows swept (all but `kept`): their fence rows learn when their lease ended. */
export async function leasesSwept({ clock, second }: Instances, kept?: string): Promise<void> {
  await clock.advance(days(1));
  await second.deleteEndedTreeMetadataBefore(clock.now(), 100, (tree) =>
    Promise.resolve(tree.rootExecutionId !== kept),
  );
}

export const rootsOf = (trees: readonly { readonly rootExecutionId: string }[]): string[] =>
  trees.map(({ rootExecutionId }) => rootExecutionId).sort();

export const ownersTrees = async (
  store: ExecutionLeaseRepository,
  ownerId: string,
): Promise<string[]> =>
  rootsOf(
    (
      await store.treesOfScope(
        { kind: ErasureKind.Owner, tenantId: TENANT, ownerId },
        { limit: 10 },
      )
    ).items,
  );

/** Every question the stores were asked, and an answer of the case's. */
export function asking(answer: (tree: ProbedTree) => boolean): {
  readonly holdsData: HoldsData;
  readonly asked: ProbedTree[];
} {
  const asked: ProbedTree[] = [];
  return {
    asked,
    holdsData: (tree) => {
      asked.push(tree);
      return Promise.resolve(answer(tree));
    },
  };
}

/** The cases of what goes and what stays. */
export const LEASE_FENCE_GC_KEEP_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689: an ended tree no store holds data of loses its fence row — the stores are asked about its root and every execution id; its ids stay, never handed out again, and an erasure by its owner or thread no longer lists it",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "root-1");
      // an id of another tree is no execution of this one
      await first.claimExecutionId({ tenantId: TENANT, executionId: "another-root" });
      await leasesSwept(instances);
      const { holdsData, asked } = asking(() => false);

      const gone = await collect(second, clock.now(), 10, holdsData);

      expect(rootsOf(gone)).toEqual(["root-1"]);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ tenantId: TENANT, rootExecutionId: "root-1" });
      expect([...(asked[0]?.executionIds ?? [])].sort()).toEqual(["root-1", "root-1/child"]);
      expect(await ownersTrees(first, "owner-of-root-1")).toEqual([]);
      for (const executionId of ["root-1", "root-1/child"])
        expect(
          await first.claimExecutionId({
            tenantId: TENANT,
            executionId,
            rootExecutionId: "root-1",
          }),
        ).toBe(false);
    },
  },
  {
    name: "#1689: a tree a store still holds data of keeps its fence row, and an erasure by its owner still finds it",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "kept");
      await endedTree(first, "free");
      await leasesSwept(instances);

      const gone = await collect(second, clock.now(), 10, (tree) =>
        Promise.resolve(tree.rootExecutionId === "kept"),
      );

      expect(rootsOf(gone)).toEqual(["free"]);
      expect(await ownersTrees(first, "owner-of-kept")).toEqual(["kept"]);
    },
  },
  {
    name: "#1689 P9: an erased tree and a held tree keep their fence rows for good, whatever the stores say",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "erased");
      await endedTree(first, "held");
      await leasesSwept(instances);
      await first.markErased({
        tenantId: TENANT,
        rootExecutionId: "erased",
        ownerId: undefined,
        threadId: undefined,
      });
      await first.raiseFrameworkHold(
        { tenantId: TENANT, rootExecutionId: "held" },
        { reason: HoldReason.CheckpointUnreadable, heldByBuildId: "build-a" },
      );
      await clock.advance(days(400));

      const gone = await collect(second, clock.now(), 10, nothingHeld);

      expect(gone).toEqual([]);
      expect(await ownersTrees(first, "owner-of-erased")).toEqual(["erased"]);
      expect(await ownersTrees(first, "owner-of-held")).toEqual(["held"]);
    },
  },
  {
    name: "#1689 thread locator: of two rows of one owner and thread, the one with a sibling goes without the thread asked; the last one asks about the thread and stays while a store holds data of it",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      const keys = { owner: "owner-t", thread: "thread-t" };
      await endedTree(first, "older", keys);
      await clock.advance(seconds(1));
      await endedTree(first, "newer", keys);
      await leasesSwept(instances);
      const { holdsData, asked } = asking((tree) => tree.threadId === "thread-t");

      const gone = await collect(second, clock.now(), 10, holdsData);

      expect(gone).toHaveLength(1);
      expect(asked.filter((tree) => tree.threadId === undefined)).toHaveLength(1);
      expect(asked.filter((tree) => tree.threadId === "thread-t")).toHaveLength(1);
      // the thread is still found for its owner through the row that stayed
      expect(await ownersTrees(first, "owner-t")).toHaveLength(1);
      const again = await collect(second, clock.now(), 10, holdsData);
      expect(again).toEqual([]);
      // the thread's data gone, its last row goes too
      expect(await collect(second, clock.now(), 10, nothingHeld)).toHaveLength(1);
      expect(await ownersTrees(first, "owner-t")).toEqual([]);
    },
  },
  {
    name: "#1689 thread locator: a row of another owner in the same thread locates nothing for this owner — the last row of each owner asks about the thread",
    run: async (instances: Instances): Promise<void> => {
      const { clock, first, second } = instances;
      await endedTree(first, "of-a", { owner: "owner-a", thread: "shared" });
      await endedTree(first, "of-b", { owner: "owner-b", thread: "shared" });
      await leasesSwept(instances);
      const { holdsData, asked } = asking(() => true);

      expect(await collect(second, clock.now(), 10, holdsData)).toEqual([]);

      expect(asked.map((tree) => tree.threadId)).toEqual(["shared", "shared"]);
    },
  },
];
