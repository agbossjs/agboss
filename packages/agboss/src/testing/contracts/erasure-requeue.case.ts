import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record.repository.js";
import type { ErasureCase } from "./erasure-cases.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { queuedChild } from "./queued-child.js";

/**
 * A claimed child of a tree that is marked and whose rows are still there (#1892): it is not put back in the queue, where it
 * would be claimed and refused round after round. No error: its worker has nothing left to do with it.
 */
export const requeueOfGoneCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a claimed child of a marked tree, its row not deleted yet, is not put back in the queue: false, no error, the row as it was",
  run: () =>
    inWorld(target, async ({ world }) => {
      const { childQueue, leases } = world.stores;
      if (childQueue === undefined) {
        // a set with no such store: no such write
        expect(childQueue).toBeUndefined();
        return;
      }
      const tree = { tenantId: "t-requeue", rootExecutionId: "root-requeue" };
      await childQueue.saveIfAbsent(queuedChild("child-requeue", tree));
      const claimed = await childQueue.claimFirstByStatusQueuedOrderByDepthDesc();
      const claimedAt = claimed?.claimedAt ?? new Date(0);
      await leases.markErased({ ...tree, ownerId: undefined, threadId: undefined });

      const isBack = await childQueue.requeueIfClaimed(
        tree.tenantId,
        "child-requeue",
        claimedAt,
        new Date("2026-01-05T09:00:07Z"),
      );

      expect(isBack).toBe(false);
      const row = await childQueue.findByTenantIdAndExecutionId(tree.tenantId, "child-requeue");
      expect(row).toMatchObject({ status: ExecutionRecordStatus.Running, claimedAt });
    }),
});
