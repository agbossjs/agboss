import { expect } from "vitest";
import { usd } from "../../units/index.js";
import { newMessage, REPLY } from "./a2a-direct-message-data.js";
import { COMPLETED, newTask, saved } from "./a2a-task-data.js";
import { effectKeyForTesting } from "./effect-key.js";
import type { ErasureCase } from "./erasure-cases.js";
import {
  CanaryLedger,
  SUBJECTS,
  type ErasureContractTarget,
  type ErasureStores,
  type Subject,
} from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { hitsOf } from "./erasure-sweep.js";
import { erased, expectNone, expectSame, inWorld, where } from "./erasure-world.js";
import { recordOf } from "./execution-history-data.js";
import { streamDelta } from "./execution-stream-data.js";
import { keyOf, leaseOf } from "./fenced-effect-data.js";
import { intentOf } from "./outbound-call-data.js";
import { queuedRoot } from "./queued-root.js";

/**
 * An owner's erasure and the rows that only their thread ties to it, of a tree that is not the owner's: a row that names no owner
 * (none, or the empty text) in a thread the owner holds is the owner's and goes; one beside it that names another owner is that
 * owner's and stays, whichever thread it names. One case for each collection that has both an owner and a thread key, and one for
 * the execution history, whose records name a thread and no owner: there the tree says whose a record is, never the thread.
 */

/** A row to plant: in whose thread, naming which owner, its text. */
interface Planted {
  readonly stores: ErasureStores;
  readonly subject: Subject;
  readonly ownerId: string | undefined;
  /** A tree of its own, no owner's. */
  readonly root: string;
  readonly text: string;
}

/** The key of an effect or a call of the row's own tree. */
async function effectOf({ stores, subject, ownerId, root }: Planted) {
  const lease = await leaseOf({ leases: stores.leases }, root, undefined, subject.tenantId);
  const scoped = { ownerId, threadId: subject.threadId, rootExecutionId: root };
  return effectKeyForTesting(keyOf(lease), scoped);
}

const PLANTERS: readonly {
  readonly needs: keyof ErasureStores;
  readonly plant: (row: Planted) => Promise<unknown>;
}[] = [
  {
    needs: "a2aTasks",
    plant: async ({ stores: { a2aTasks }, subject, ownerId, root, text }) => {
      if (a2aTasks === undefined) return;
      const { tenantId, threadId: contextId } = subject;
      const status = { ...COMPLETED, output: { text } };
      await saved(
        a2aTasks,
        newTask(`task-${root}`, { tenantId, ownerId, contextId, messageId: root, status }),
      );
    },
  },
  {
    needs: "a2aDirectMessages",
    plant: async ({ stores: { a2aDirectMessages: direct }, subject, ownerId, root, text }) => {
      const { tenantId, threadId: contextId } = subject;
      const message = newMessage(root, { tenantId, ownerId, contextId });
      const reply = { ...REPLY, output: { text }, spentUsd: usd(0.01) };
      await direct?.saveIfAbsent(message);
      await direct?.completeIfInFlight(message, message.attemptId, reply, message.createdAt);
    },
  },
  {
    needs: "fencedEffects",
    plant: async (row) =>
      row.stores.fencedEffects?.runOnce(await effectOf(row), () => ({ receipt: row.text })),
  },
  {
    needs: "outboundCalls",
    plant: async (row) => {
      const key = await effectOf(row);
      const request = JSON.stringify({ card: row.text });
      await row.stores.outboundCalls?.saveIfAbsent(key, intentOf(key, { request }));
    },
  },
  {
    needs: "rootQueue",
    plant: ({ stores, subject: { tenantId, threadId }, ownerId, root, text }) =>
      Promise.resolve(
        stores.rootQueue?.enqueue(
          queuedRoot(root, { tenantId, threadId, ownerId, payload: JSON.stringify({ text }) }),
        ),
      ),
  },
  {
    needs: "executionStreams",
    plant: async ({ stores, subject, ownerId, root: rootExecutionId, text }) => {
      const { tenantId, threadId } = subject;
      await stores.executionStreams?.appendBatch(
        { tenantId, rootExecutionId, threadId, ownerId },
        [streamDelta({ tenantId, rootExecutionId }, text)],
        { maxEventsPerTree: 100 },
      );
    },
  },
];

/** The rows of the case: who each names, and whether the first owner's erasure takes it. */
const ROWS = [
  { who: "no owner", ownerId: undefined, goes: true },
  { who: "an empty owner", ownerId: "", goes: true },
  { who: "another owner", ownerId: "o-2", goes: false },
] as const;

/** Another owner's execution in a thread the first owner holds: its history stays, and goes with its own owner. */
const historyCase = (target: ErasureContractTarget): ErasureCase => ({
  name: "an owner's erasure keeps the history of another owner's execution in a thread it holds",
  run: () =>
    inWorld(target, async (world) => {
      const { leases, executionHistory } = world.world.stores;
      const [first] = SUBJECTS;
      if (first === undefined) throw new Error("the contract has no subject");
      const { tenantId, ownerId, threadId } = first;
      if (executionHistory === undefined) {
        expect(executionHistory).toBeUndefined();
        return;
      }
      const others = new CanaryLedger("thread~");
      const rows = [
        { executionId: "own-tree", ownerId, ledger: world.ledger },
        { executionId: "other-tree", ownerId: "o-2", ledger: others },
      ];
      for (const { executionId, ownerId: whose, ledger } of rows) {
        await leases.claimExecutionId({ executionId, tenantId, ownerId: whose, threadId });
        const subject = { tenantId, ownerId: whose, threadId, rootExecutionId: executionId };
        const input = { text: ledger.of(subject, "executionHistory.record") };
        await executionHistory.save(recordOf(executionId, { tenantId, threadId, input }));
      }
      const left = async (ledger: CanaryLedger): Promise<string[]> =>
        where(hitsOf(await world.world.rawRows(), ledger.all()));
      const before = await left(others);
      expect(before.length, "the other owner's was planted").toBeGreaterThan(0);

      await erased(world, { tenantId, ownerId });

      expectSame(before, await left(others), "another owner's history in the thread");
      expectNone(await left(world.ledger), "the owner's own history is left");

      await erased(world, { tenantId, ownerId: "o-2" });

      expectNone(await left(others), "the other owner's history is left after its own erasure");
    }),
});

/** The cases of `target`: one for each collection with both keys, and the history's; a world without the store proves nothing and says so. */
export const erasureOwnerlessCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  ...PLANTERS.map(({ needs, plant }) => ({
    name: `an owner's erasure takes the rows of ${needs} that name no owner in a thread it holds, and none that names another owner`,
    run: () =>
      inWorld(target, async (world) => {
        const { stores } = world.world;
        const [subject] = SUBJECTS;
        if (subject === undefined) throw new Error("the contract has no subject");
        if (stores[needs] === undefined) {
          expect(stores[needs]).toBeUndefined();
          return;
        }
        await plantAll(stores, world.ledger);
        const [gone, kept] = [new CanaryLedger("thread~"), new CanaryLedger("thread~")];
        for (const [index, { who, ownerId, goes }] of ROWS.entries()) {
          const text = (goes ? gone : kept).of(subject, `${needs} of ${who}`);
          await plant({ stores, subject, ownerId, root: `thread-row-${String(index)}`, text });
        }
        const before = await world.world.rawRows();
        expect(hitsOf(before, gone.all()), "both rows were planted").toHaveLength(2);
        expect(hitsOf(before, kept.all()), "the other owner's was planted").toHaveLength(1);

        await erased(world, { tenantId: subject.tenantId, ownerId: subject.ownerId });

        const after = await world.world.rawRows();
        expectSame(
          where(hitsOf(before, kept.all())),
          where(hitsOf(after, kept.all())),
          "another owner's row in the thread",
        );
        expectNone(
          where(hitsOf(after, gone.all())),
          "a row of no owner in the owner's thread is left",
        );
      }),
  })),
  historyCase(target),
];
