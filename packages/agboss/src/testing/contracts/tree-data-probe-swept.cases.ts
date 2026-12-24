import { expect } from "vitest";
import { eraseDataIn } from "../../app/erase-data.js";
import { days } from "../../units/index.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import { OWNER, TENANT, emptyTree, probedOf, type ProbeCase } from "./tree-data-probe-world.js";
import { anyHoldsDataOf } from "../../infrastructure/tree-data-probe.js";

/**
 * What the retention leaves of a thread with an owner (#1689): its id stays that owner's for good. A record store that keeps a
 * tombstone for it finds it by its own keys in an erasure, so it is no data of the tree — else every owned thread there ever
 * was would keep one fence row.
 */

const WORKFLOW = "desk-workflow";
const THREAD = "swept-thread";

/** An owned thread the retention swept keeps no fence row, and an erasure by owner finds what is left of it without one. */
export const sweptThreadCase = (target: ErasureContractTarget): ProbeCase => ({
  name: "#1689: a swept thread of an owner holds no data: the last fence row of it is collected, and eraseData by owner still finds what is left of it",
  run: () =>
    inWorld(target, async (world) => {
      const { clock } = world;
      const { leases, records } = world.world.stores;
      if (records === undefined) return;
      const tree = { tenantId: TENANT, rootExecutionId: "swept", executionIds: ["swept"] };
      const holds = () =>
        anyHoldsDataOf(probedOf({ leases, records }), { ...tree, threadId: THREAD });
      const thread = { workflow: WORKFLOW, tenantId: TENANT, ownerId: OWNER, threadId: THREAD };
      await emptyTree(leases, "swept", THREAD);
      await records.createThread(thread);
      expect(await holds()).toBe(true);
      await clock.advance(days(2));

      await records.deleteIdleThreads(new Map([[WORKFLOW, clock.now()]]), () =>
        Promise.resolve(true),
      );

      expect(await holds()).toBe(false);
      await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () => Promise.resolve(true));
      const gone = await collect(leases, clock.now(), 10, (asked) =>
        anyHoldsDataOf(probedOf(world.world.stores), asked),
      );
      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(
        leases.keepsFenceRows === undefined ? ["swept"] : [],
      );
      await eraseDataIn(world.surface(), { tenantId: TENANT, ownerId: OWNER });
      expect(await records.threadOwner(WORKFLOW, TENANT, THREAD)).toBeUndefined();
      // a thread that is there again holds again
      await records.createThread({ ...thread, ownerId: "another-owner" });
      expect(await holds()).toBe(true);
    }),
});
