import { expect } from "vitest";
import {
  ExecutionLeaseRepository,
  type ExecutionLease,
} from "../../infrastructure/execution-lease.repository.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { days, seconds } from "../../units/index.js";
import type { CapabilityCheck, ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { StoreCapability } from "./store-capability.js";

/**
 * The sweep of ended trees' lease rows (#1661): a lease released before the cutoff, of a tree the caller calls ended, goes —
 * the tree is then taken at token 1 again; a live lease, a tree not ended and an erased one stay. The fence row and the
 * execution ids stay always: after the sweep an erasure by owner, thread or tenant still finds the tree, whatever
 * other store holds its data. Run for a store that declares `StoreCapability.EndedTreeMetadataGc`.
 */
const SWEEPS: CapabilityCheck<ExecutionLeaseRepository> = {
  capability: StoreCapability.EndedTreeMetadataGc,
  isPresent: (store) =>
    store.deleteEndedTreeMetadataBefore !==
    ExecutionLeaseRepository.prototype.deleteEndedTreeMetadataBefore,
  without: "a store keeps every lease row of every tree that ended (#1661)",
};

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
    name: "a lease released before the cutoff goes: the tree is taken again at token 1; its fence and ids stay, so an erasure still finds it",
    capability: SWEEPS,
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
      expect((await second.acquire("default", "root-1", LEASE))?.token).toBe(1);
    },
  },
  {
    name: "a live lease, a lease released after the cutoff and a tree the caller does not call ended keep their rows",
    capability: SWEEPS,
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
    capability: SWEEPS,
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
