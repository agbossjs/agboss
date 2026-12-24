import { expect } from "vitest";
import type { ErasureCase } from "./erasure-cases.js";
import { SUBJECTS, type ErasureContractTarget } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { erased, inWorld } from "./erasure-world.js";
import { queuedRoot } from "./queued-root.js";

/**
 * A root is queued before its thread is there, so roots of two owners may wait on one thread id (#1609): the erasure of one owner
 * selects by the owner, never by the thread's id alone.
 */
export const sharedThreadCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an owner's erasure leaves another owner's queued roots on the same thread id as they were, with and without a business key (#1609)",
  run: () =>
    inWorld(target, async (world) => {
      const queue = world.world.stores.rootQueue;
      if (queue === undefined) {
        expect(queue).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const [subject] = SUBJECTS;
      if (subject === undefined) throw new Error("the plan has no first tree");
      const { tenantId, ownerId, threadId, rootExecutionId } = subject;
      const theirs = { tenantId, threadId, ownerId: "o-of-the-same-thread-id" };
      const keys = { idempotencyKeyDigest: "digest-theirs", fingerprint: "fingerprint-theirs" };
      await queue.enqueue(queuedRoot("theirs", theirs));
      await queue.enqueue(queuedRoot("theirs-keyed", { ...theirs, ...keys }));

      await erased(world, { tenantId, ownerId });

      const { payload } = queuedRoot("theirs");
      expect(await queue.findByTenantIdAndExecutionId(tenantId, rootExecutionId)).toBeUndefined();
      for (const id of ["theirs", "theirs-keyed"])
        expect(await queue.findByTenantIdAndExecutionId(tenantId, id)).toMatchObject({
          status: "queued",
          payload,
        });
    }),
});
