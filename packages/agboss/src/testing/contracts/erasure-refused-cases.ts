import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureKind, isErasable } from "../../infrastructure/execution-erasure.js";
import type { ErasureCase } from "./erasure-cases.js";
import {
  CanaryLedger,
  SUBJECTS,
  type ErasureContractTarget,
  type Subject,
} from "./erasure-data.js";
import { REFUSED_WRITERS, type RefusedWriter } from "./erasure-late-records.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, inWorld, where } from "./erasure-world.js";

/**
 * The writes an erased tree refuses by name (#1609): after the erasure each rejects with `ExecutionError.Erased` — no other
 * error — and leaves nothing; beside it, over many trees, each lands before the mark and is erased with the tree, or is
 * refused. The race is found by chance, not by a hold: a store of a networked database adds a test of its own with two
 * connections, one held between its check and its insert.
 */

/** The trees one writer races an erasure on: half of them with a fence row, half with none. */
const RACES = 24;

/** How many turns of the event loop the later of the two starts after the other, at most. */
const HEAD_STARTS = 3;

const refusedCase = (target: ErasureContractTarget, writer: RefusedWriter): ErasureCase => ({
  name: `${writer.name}, written by an instance frozen when its owner's erasure ran, is refused with ExecutionError.Erased and leaves nothing`,
  run: () =>
    inWorld(target, async (world) => {
      const { records } = world.world.stores;
      const [subject] = SUBJECTS;
      if (subject === undefined) throw new Error("the plan has no first tree");
      if (records === undefined) {
        // a set with no record store: no such write
        expect(records).toBeUndefined();
        return;
      }
      await plantAll(world.world.stores, world.ledger);
      await erased(world, { tenantId: subject.tenantId, ownerId: subject.ownerId });
      const late = { records, subject, ledger: new CanaryLedger("late~") };
      await writer.prepare?.(late);
      await expect(writer.run(late)).rejects.toBeInstanceOf(ExecutionError.Erased);
      expectNone(
        where(hitsOf(await world.world.rawRows(), late.ledger.all())),
        "written after the erasure",
      );
    }),
});

/** A tree of a tenant of its own, so its erasure is the tenant's. */
const racedSubject = (at: number): Subject => ({
  tenantId: `t-race-${String(at)}`,
  ownerId: "o-race",
  rootExecutionId: `root-race-${String(at)}`,
  threadId: `thread-race-${String(at)}`,
});

const turnOfTheLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const afterTurns = async (turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await turnOfTheLoop();
};

const raceCase = (target: ErasureContractTarget, writer: RefusedWriter): ErasureCase => ({
  name: `${writer.name}, written while its tree is marked and erased, over ${String(RACES)} trees with and without a fence row: erased with it or refused, never left`,
  run: () =>
    inWorld(target, async (world) => {
      const { records, leases } = world.world.stores;
      if (records === undefined || !isErasable(records)) {
        expect(records).toBeUndefined();
        return;
      }
      const ledger = new CanaryLedger("race~");
      const raced = async (at: number): Promise<unknown> => {
        const subject = racedSubject(at);
        const { tenantId, rootExecutionId, ownerId, threadId } = subject;
        const tree = { tenantId, rootExecutionId, ownerId, threadId };
        if (at % 2 === 0) await leases.claimExecutionId({ ...tree, executionId: rootExecutionId });
        const late = { records, subject, ledger };
        await writer.prepare?.(late);
        // the write starts from some turns before the erasure to some after it
        const lead = (at % (2 * HEAD_STARTS + 1)) - HEAD_STARTS;
        const [written, wiped] = await Promise.allSettled([
          afterTurns(Math.max(0, lead)).then(() => writer.run(late)),
          afterTurns(Math.max(0, -lead)).then(async () => {
            await leases.markErased(tree);
            await records.eraseData({
              scope: { kind: ErasureKind.Tenant, tenantId },
              keys: () => Promise.resolve({ roots: [rootExecutionId], threads: [threadId] }),
            });
          }),
        ]);
        if (wiped.status === "rejected") throw wiped.reason;
        return written.status === "rejected" ? written.reason : undefined;
      };
      const refusals = await Promise.all(Array.from({ length: RACES }, (_, at) => raced(at)));
      for (const refusal of refusals)
        if (refusal !== undefined) expect(refusal).toBeInstanceOf(ExecutionError.Erased);
      expectNone(
        where(hitsOf(await world.world.rawRows(), ledger.all())),
        "written beside the erasure and left",
      );
    }),
});

/** The cases of the writes an erased tree refuses, for `target`. */
export const erasureRefusedCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...REFUSED_WRITERS.map((writer) => refusedCase(target, writer)),
  ...REFUSED_WRITERS.map((writer) => raceCase(target, writer)),
];
