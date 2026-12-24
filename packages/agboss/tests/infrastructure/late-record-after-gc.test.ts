/**
 * #1614 x #1689: the late thread, record and build stamp of a queued root, written after every sweep. An erased tree keeps its
 * fence row for good, and its `erased_at` refuses them; a tree that ended and was collected has no fence row left, and the mark on
 * its id row refuses them: nothing lands behind the stores' answers to the GC.
 */
import { describe, expect, it } from "vitest";
import { eraseDataIn } from "../../src/app/erase-data.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { CanaryLedger, type Subject } from "../../src/testing/contracts/erasure-data.js";
import { REFUSED_WRITERS } from "../../src/testing/contracts/erasure-late-records.js";
import { hitsOf } from "../../src/testing/contracts/erasure-sweep.js";
import { inWorld } from "../../src/testing/contracts/erasure-world.js";
import {
  collect,
  nothingHeld,
} from "../../src/testing/contracts/execution-lease-fence-gc.cases.js";
import { OWNER, TENANT, emptyTree } from "../../src/testing/contracts/tree-data-probe-world.js";
import { days } from "../../src/units/index.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { inMemoryProbeTarget } from "./contracts/in-memory-probe-world.js";

const subjectOf = (name: string): Subject => ({
  tenantId: TENANT,
  ownerId: OWNER,
  rootExecutionId: name,
  threadId: `${name}-thread`,
});

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1614 x #1689: late writes of a queued root behind the GC ($name)",
  (target) => {
    describe.each(["erased", "collected"])("of the %s tree", (tree) => {
      it.each(REFUSED_WRITERS)("$name", (writer) =>
        inWorld(target, async (world) => {
          const { leases, records } = world.world.stores;
          if (records === undefined) throw new Error("the set has a record store");
          const ledger = new CanaryLedger("late~");
          const late = { records, subject: subjectOf(tree), ledger };
          await emptyTree(leases, "erased", "erased-thread");
          await emptyTree(leases, "collected", "collected-thread");
          await eraseDataIn(world.surface(), { tenantId: TENANT, threadId: "erased-thread" });

          await world.clock.advance(days(400));
          await leases.deleteEndedTreeMetadataBefore(world.clock.now(), 10, () =>
            Promise.resolve(true),
          );
          const gone = await collect(leases, world.clock.now(), 10, nothingHeld);

          // the sweep ran: it took the tree that only ended, and kept the erased one's row
          expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["collected"]);
          await writer.prepare?.(late);
          await expect(writer.run(late)).rejects.toBeInstanceOf(ExecutionError.Erased);
          expect(hitsOf(await world.world.rawRows(), ledger.all())).toEqual([]);
        }),
      );
    });
  },
);
