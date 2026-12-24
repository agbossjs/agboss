import type { ErasureCase } from "./erasure-cases.js";
import { CanaryLedger, SUBJECTS, type ErasureContractTarget } from "./erasure-data.js";
import { LATE_WRITERS, type LateWriter } from "./erasure-late.js";
import { LEASE_LATE_WRITERS } from "./erasure-late-leases.js";
import { STREAM_LATE_WRITERS } from "./erasure-late-stream.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, inWorld, where } from "./erasure-world.js";

/** An instance frozen inside a write when its tree's owner is erased: when it thaws, the write leaves nothing in the rows. */
const lateCase = (target: ErasureContractTarget, writer: LateWriter): ErasureCase => ({
  name: `${writer.name}, written by an instance frozen when its owner's erasure ran, leaves nothing in the rows when it thaws`,
  run: () =>
    inWorld(target, async (world) => {
      const leases = await plantAll(world.world.stores, world.ledger);
      const subject = SUBJECTS[0];
      const lease = subject === undefined ? undefined : leases.get(subject.rootExecutionId);
      if (subject === undefined || lease === undefined)
        throw new Error("the plan has no first tree");
      await erased(world, { tenantId: subject.tenantId, ownerId: subject.ownerId });
      const late = new CanaryLedger("late~");
      // a refusal is the right answer; what it must not do is leave the value behind
      await writer
        .run({ stores: world.world.stores, subject, lease, ledger: late })
        .catch(() => undefined);
      expectNone(
        where(hitsOf(await world.world.rawRows(), late.all())),
        "written after the erasure",
      );
    }),
});

/** One case for each write that may still be under way when an erasure runs. */
export const erasureLateCases = (target: ErasureContractTarget): readonly ErasureCase[] =>
  [...LATE_WRITERS, ...LEASE_LATE_WRITERS, ...STREAM_LATE_WRITERS].map((writer) =>
    lateCase(target, writer),
  );
