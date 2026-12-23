import { expect } from "vitest";
import type { ErasureCase } from "./erasure-cases.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { erased, inWorld } from "./erasure-world.js";

/**
 * The virtual time a fair claim charged a tenant (#1616, `tenant_queue_state`): the plan claimed once for each tenant, so each has
 * one. A tenant's erasure leaves none of the erased tenant's and all of the other's; an owner's leaves both (the row is keyed by
 * the tenant alone).
 */
export const tenantStateCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "a tenant's erasure deletes the virtual time its claims left in the queue's state, and no other tenant's; an owner's erasure leaves it",
  run: () =>
    inWorld(target, async (world) => {
      if (world.world.stores.rootQueue === undefined) return;
      await plantAll(world.world.stores, world.ledger);
      const tenantsOf = async (): Promise<(string | undefined)[]> =>
        (await world.world.rawRows())
          .filter((row) => row.collection === "tenant_queue_state")
          .map((row) => row.cells.tenant_id)
          .sort();

      expect(await tenantsOf(), "the plan left a virtual time for each tenant").toStrictEqual([
        "t-a",
        "t-b",
      ]);
      await erased(world, { tenantId: "t-a", ownerId: "o-1" });
      expect(await tenantsOf()).toStrictEqual(["t-a", "t-b"]);
      await erased(world, { tenantId: "t-a" });
      expect(await tenantsOf()).toStrictEqual(["t-b"]);
    }),
});
