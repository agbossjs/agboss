import { expect } from "vitest";
import type { ErasureCase } from "./erasure-cases.js";
import { ACTORS, type Canary, type ErasureContractTarget } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, expectSame, inWorld, treeCanaries, where } from "./erasure-world.js";

/** An actor's anonymisation, as the erasure contract proves it (#1472): moved out of `erasure-cases.ts` for the line limit. */

export const actorCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an actor's anonymisation leaves its id nowhere in the raw rows, every other actor's id and every other canary where they were",
  run: () =>
    inWorld(target, async (world) => {
      const { pausedExecutions, executionHistory } = world.world.stores;
      if (pausedExecutions === undefined && executionHistory === undefined) {
        // no pause and no history: nothing the plan can name an actor in, and the case proves nothing
        expect(pausedExecutions).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      const [subject] = ACTORS;
      if (subject === undefined) throw new Error("the contract has no actor");
      const actorCanaries = (own: boolean): Canary[] =>
        ACTORS.filter((one) => (one === subject) === own).map((one) => ({
          subject: "actor",
          field: `actor of ${one.tenantId}`,
          text: one.actorId,
        }));
      const before = await world.world.rawRows();
      await erased(world, { tenantId: subject.tenantId, actorId: subject.actorId });
      const after = await world.world.rawRows();
      expect(
        where(hitsOf(before, actorCanaries(true))),
        "the plan names this actor somewhere, or the case proves nothing",
      ).not.toStrictEqual([]);
      expectNone(where(hitsOf(after, actorCanaries(true))), "still in the rows");
      const kept = [...actorCanaries(false), ...treeCanaries(world.ledger, () => true)];
      expectSame(where(hitsOf(before, kept)), where(hitsOf(after, kept)), "another's rows touched");
    }),
});
