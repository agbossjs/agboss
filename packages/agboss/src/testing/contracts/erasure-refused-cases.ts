import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureKind, isErasable } from "../../infrastructure/execution-erasure.js";
import type { ErasureCase } from "./erasure-cases.js";
import {
  CanaryLedger,
  SUBJECTS,
  type ErasureContractTarget,
  type ErasureStores,
  type Subject,
} from "./erasure-data.js";
import { REFUSED_RECORD_WRITERS, type RefusedWriter } from "./erasure-late-records.js";
import { REFUSED_TREE_WRITERS } from "./erasure-late-marked.js";
import { REFUSED_RUN_WRITERS } from "./erasure-late-runs.js";
import { plantAll } from "./erasure-plant.js";
import { queuedRoot } from "./queued-root.js";
import { requeueOfGoneCase } from "./erasure-requeue.case.js";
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

const REFUSED_WRITERS: readonly RefusedWriter[] = [
  ...REFUSED_RECORD_WRITERS,
  ...REFUSED_RUN_WRITERS,
];

const refusedCase = (target: ErasureContractTarget, writer: RefusedWriter): ErasureCase => ({
  name: `${writer.name}, written by an instance frozen when its owner's erasure ran, is refused with ExecutionError.Erased and leaves nothing`,
  run: () =>
    inWorld(target, async (world) => {
      const { stores } = world.world;
      const [subject] = SUBJECTS;
      if (subject === undefined) throw new Error("the plan has no first tree");
      if (writer.storeOf(stores) === undefined) {
        // a set with no such store: no such write
        expect(writer.storeOf(stores)).toBeUndefined();
        return;
      }
      await plantAll(stores, world.ledger);
      await erased(world, { tenantId: subject.tenantId, ownerId: subject.ownerId });
      const ledger = new CanaryLedger("late~");
      const write = await writer.writeOf({ stores, subject, ledger });
      await expect(write()).rejects.toBeInstanceOf(ExecutionError.Erased);
      expectNone(
        where(hitsOf(await world.world.rawRows(), ledger.all())),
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

/** What a write is raced with: the subject of one race, and the canaries of all of them. */
interface Race {
  readonly subject: Subject;
  readonly ledger: CanaryLedger;
}

/** One write raced with the erasure of its tree. */
interface RacedWriter {
  readonly name: string;
  /** The write of one race in `stores`, prepared; what it answers `Erased` with is `undefined`, any other refusal an error. */
  readonly writeOf: (stores: ErasureStores, race: Race) => Promise<() => Promise<unknown>>;
  /** The store the erasure's second phase erases beside the write; `undefined` when the set has none. */
  readonly storeOf: (stores: ErasureStores) => object | undefined;
}

/** A write of `REFUSED_WRITERS`, raced: `ExecutionError.Erased` is its one refusal. */
const racedWriter = ({ name, storeOf, writeOf }: RefusedWriter): RacedWriter => ({
  name,
  storeOf,
  writeOf: async (stores, race) => {
    const write = await writeOf({ stores, ...race });
    return () =>
      write().catch((refusal: unknown) => {
        expect(refusal).toBeInstanceOf(ExecutionError.Erased);
      });
  },
});

/** The root queue's save, raced (#1609, review r3 S5): it answers `erased`, and never throws. */
const RACED_ENQUEUE: RacedWriter = {
  name: "a root queued (the root queue's enqueue)",
  storeOf: ({ rootQueue }) => rootQueue,
  writeOf: ({ rootQueue }, { subject, ledger }) => {
    if (rootQueue === undefined) throw new Error("the set has no root queue");
    const { tenantId, ownerId, threadId, rootExecutionId } = subject;
    const payload = JSON.stringify({ input: ledger.of(subject, "rootQueue.payload") });
    const root = queuedRoot(rootExecutionId, { tenantId, ownerId, threadId, payload });
    return Promise.resolve(async () => {
      expect(["enqueued", "erased"]).toContain((await rootQueue.enqueue(root)).kind);
    });
  },
};

const raceCase = (target: ErasureContractTarget, writer: RacedWriter): ErasureCase => ({
  name: `${writer.name}, written while its tree is marked and erased, over ${String(RACES)} trees with and without a fence row: erased with it or refused, never left`,
  run: () =>
    inWorld(target, async (world) => {
      const { stores } = world.world;
      const { leases } = stores;
      const store = writer.storeOf(stores);
      if (store === undefined || !isErasable(store)) {
        expect(store).toBeUndefined();
        return;
      }
      const ledger = new CanaryLedger("race~");
      const raced = async (at: number): Promise<void> => {
        const subject = racedSubject(at);
        const { tenantId, rootExecutionId, ownerId, threadId } = subject;
        const tree = { tenantId, rootExecutionId, ownerId, threadId };
        if (at % 2 === 0) await leases.claimExecutionId({ ...tree, executionId: rootExecutionId });
        const write = await writer.writeOf(stores, { subject, ledger });
        // the write starts from some turns before the erasure to some after it
        const lead = (at % (2 * HEAD_STARTS + 1)) - HEAD_STARTS;
        await Promise.all([
          afterTurns(Math.max(0, lead)).then(write),
          afterTurns(Math.max(0, -lead)).then(async () => {
            await leases.markErased(tree);
            await store.eraseData({
              scope: { kind: ErasureKind.Tenant, tenantId },
              keys: () => Promise.resolve({ roots: [rootExecutionId], threads: [threadId] }),
            });
          }),
        ]);
      };
      await Promise.all(Array.from({ length: RACES }, (_, at) => raced(at)));
      expectNone(
        where(hitsOf(await world.world.rawRows(), ledger.all())),
        "written beside the erasure and left",
      );
    }),
});

/** The cases of the writes an erased tree refuses, for `target`. */
export const erasureRefusedCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...[...REFUSED_WRITERS, ...REFUSED_TREE_WRITERS].map((writer) => refusedCase(target, writer)),
  ...[...REFUSED_WRITERS.map(racedWriter), RACED_ENQUEUE].map((writer) => raceCase(target, writer)),
  requeueOfGoneCase(target),
];
