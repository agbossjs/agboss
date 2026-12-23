import { describe, expect, it } from "vitest";
import { QueueBalancingStrategy } from "../../models/policies/rate-limit-policy.js";
import { SUBJECTS, type ErasureContractTarget } from "./erasure-data.js";
import { undeclaredIn } from "./erasure-sweep.js";
import { erased, expectNone, inWorld } from "./erasure-world.js";
import { queuedRoot } from "./queued-root.js";

/**
 * `tenantQueueStateErasureContract` (#1616): what a fair claim keeps of a tenant — its virtual time, keyed by the tenant alone —
 * under an erasure. One root of each tenant is claimed under a fair strategy, so each has a row; an owner's erasure leaves both, a
 * tenant's leaves none of its own and the other's where it was. Standalone, beside `erasureContract`: only a store set whose
 * root queue claims fairly runs it. `collection` is the backend's own name of the rows, as `rawRows` gives it.
 */
export function tenantQueueStateErasureContract(
  target: ErasureContractTarget,
  collection = "tenant_queue_state",
): void {
  describe(`tenant queue state erasure (${target.name})`, () => {
    it("a tenant's erasure deletes the virtual time its claims left, and no other tenant's; an owner's erasure leaves it", () =>
      inWorld(target, async (world) => {
        const { stores } = world.world;
        const queue = stores.rootQueue;
        if (queue === undefined)
          throw new Error("the target has no rootQueue: no fair claim leaves a virtual time");
        const tenants = [...new Set(SUBJECTS.map((subject) => subject.tenantId))];
        for (const tenantId of tenants)
          await queue.enqueue(queuedRoot(`${tenantId}-r`, { tenantId }));
        const fairness = { strategy: QueueBalancingStrategy.TenantRoundRobin };
        const claimed = [
          await queue.claimNextQueued(undefined, undefined, fairness),
          await queue.claimNextQueued(undefined, undefined, fairness),
        ];
        expect(claimed.map((root) => root?.tenantId).sort()).toStrictEqual(tenants);
        const tenantsLeft = async (): Promise<string[]> => {
          const rows = (await world.world.rawRows()).filter((row) => row.collection === collection);
          expectNone(undeclaredIn(stores, rows), "in the raw rows and in no data map");
          return rows
            .map(
              ({ cells }) =>
                tenants.find((tenantId) => Object.values(cells).includes(tenantId)) ?? "unknown",
            )
            .sort();
        };

        expect(await tenantsLeft(), "a claim left each tenant's virtual time").toStrictEqual([
          "t-a",
          "t-b",
        ]);
        await erased(world, { tenantId: "t-a", ownerId: "o-1" });
        expect(await tenantsLeft()).toStrictEqual(["t-a", "t-b"]);
        await erased(world, { tenantId: "t-a" });
        expect(await tenantsLeft()).toStrictEqual(["t-b"]);
      }));
  });
}
