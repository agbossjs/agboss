import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { days, minutes } from "../../units/index.js";
import { TEST_START } from "../clock.js";
import type { ErasureCase } from "./erasure-cases.js";
import { endedRootCase, isQueuedIn, leasesRemoved, rootOf } from "./erasure-collected-root.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { erased, type Case } from "./erasure-world.js";
import { LEASE } from "./execution-lease-fence-gc.cases.js";
import { OWNER, TENANT, emptyTree } from "./tree-data-probe-world.js";

export type QueueStores = ErasureStores & { readonly rootQueue: RootExecutionQueueRepository };

/** How many leases a save meets while the sweep removes them. */
const RACES = 24;

const ENDS = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
] as const;

const PERSONAL = "input-of-a-person";

/** A root whose payload names a person, under a business key that runs out within the hour. */
export const personal = (id: string): QueuedRootExecution => ({
  ...rootOf(id),
  payload: JSON.stringify({ input: { text: PERSONAL } }),
  idempotencyKeyDigest: "key-of-a-person",
  fingerprint: "print",
  idempotencyExpiresAt: new Date(Date.parse(TEST_START) + minutes(30)),
});

/** How many of the backend's rows hold `text`. */
export const rowsWith = async ({ world }: Case, text: string): Promise<number> =>
  (await world.rawRows()).filter((row) =>
    Object.values(row.cells).some((cell) => cell.includes(text)),
  ).length;

/** The root claimed, queued, taken under a lease that is given back, and its row ended as `status`. */
export async function ran(
  { leases, rootQueue }: QueueStores,
  id: string,
  status: ExecutionRecordStatus,
  root = rootOf(id),
): Promise<void> {
  const tree = { tenantId: TENANT, rootExecutionId: id };
  const locators = { ownerId: OWNER, threadId: `${id}-thread` };
  await leases.claimExecutionId({ ...tree, ...locators, executionId: id });
  await rootQueue.enqueue(root);
  await rootQueue.claimNextQueued();
  const lease = await leases.acquire(TENANT, id, LEASE);
  if (lease === undefined) throw new Error(`${id} must be free`);
  await leases.release(lease);
  expect(await rootQueue.completeByTenantIdAndExecutionId(TENANT, id, status)).toBe(true);
}

const sweptCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root whose ended row was swept while its lease row is still there is answered `ended` and leaves no row, however it ended",
    async ({ clock }, stores) => {
      const { leases, rootQueue } = stores;
      for (const status of ENDS) await ran(stores, status, status);
      await clock.advance(days(1));
      expect(await rootQueue.deleteExpiredBefore(clock.now())).toBe(ENDS.length);

      for (const id of ENDS) {
        expect(await rootQueue.enqueue(rootOf(id))).toEqual({ kind: "ended" });
        expect(await isQueuedIn(rootQueue, id)).toBe(false);
      }
      // the leases were there, and what the row's sweep noted does not keep them
      const gone = await leases.deleteEndedTreeMetadataBefore(clock.now(), 10, () =>
        Promise.resolve(true),
      );
      expect(gone.map(({ rootExecutionId }) => rootExecutionId).sort()).toEqual([...ENDS].sort());
    },
  );

const pausedCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "the row of a paused root is not swept before its lease was removed, but loses its payload and its key: saved again it is replayed, never `ended`; afterwards it goes and a save is answered `ended`",
    async (world, stores) => {
      const { rootQueue } = stores;
      await ran(stores, "paused", ExecutionRecordStatus.Paused, personal("paused"));
      expect(await rowsWith(world, PERSONAL)).toBe(1);
      await world.clock.advance(days(1));

      expect(await rootQueue.deleteExpiredBefore(world.clock.now())).toBe(0);
      expect(await rowsWith(world, PERSONAL), "the rows that still hold the input").toBe(0);
      const replayed = await rootQueue.enqueue(rootOf("paused"));
      expect(replayed).toMatchObject({
        kind: "replayed",
        row: { executionId: "paused", status: ExecutionRecordStatus.Paused, payload: null },
      });
      // its business key is free: another root takes it
      expect(await rootQueue.enqueue(personal("next"))).toMatchObject({ kind: "enqueued" });

      await leasesRemoved(world);
      expect(await rootQueue.deleteExpiredBefore(world.clock.now())).toBe(1);
      expect(await rootQueue.enqueue(rootOf("paused"))).toEqual({ kind: "ended" });
    },
  );

const erasedRestingCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "the row of a paused root that outlived its retention is erased with its owner's data",
    async (world, stores) => {
      const { rootQueue } = stores;
      await ran(stores, "resting", ExecutionRecordStatus.Paused, personal("resting"));
      await world.clock.advance(days(1));
      await rootQueue.deleteExpiredBefore(world.clock.now());
      expect(await isQueuedIn(rootQueue, "resting")).toBe(true);

      await erased(world, { tenantId: TENANT, ownerId: OWNER });

      expect(await isQueuedIn(rootQueue, "resting")).toBe(false);
    },
  );

const racedLeaseCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    `a root saved while the sweep removes its lease, over ${String(RACES)} trees: queued and still free to be leased, or \`ended\` with no row`,
    async ({ clock }, { leases, rootQueue }) => {
      const ids = Array.from({ length: RACES }, (_, at) => `leased-${String(at)}`);
      for (const id of ids) await emptyTree(leases, id, `${id}-thread`);
      await clock.advance(days(400));
      const saves = new Map<string, Promise<string>>();
      const save = (id: string) =>
        saves.set(
          id,
          rootQueue.enqueue(rootOf(id)).then(({ kind }) => kind),
        );

      await leases.deleteEndedTreeMetadataBefore(
        clock.now(),
        RACES,
        async ({ rootExecutionId: id }) => {
          // answered from what was read: the save lands behind the look and before the removal
          const isQueued = await isQueuedIn(rootQueue, id);
          if (ids.indexOf(id) % 2 === 0) save(id);
          return !isQueued;
        },
      );
      // the others come once the lease is gone
      for (const id of ids) if (!saves.has(id)) save(id);

      expect(saves.size).toBe(RACES);
      for (const [id, saved] of saves) {
        const kind = await saved;
        const isFree = (await leases.acquire(TENANT, id, LEASE)) !== undefined;
        const isQueued = await isQueuedIn(rootQueue, id);
        expect({ kind, isQueued, isFree }).toEqual(
          kind === "enqueued"
            ? { kind, isQueued: true, isFree: true }
            : { kind: "ended", isQueued: false, isFree: false },
        );
      }
    },
  );

/**
 * What the two sweeps leave of a root for a save that comes late (#1689): the one of the ended rows says on the id that the root
 * is over, in the transaction that removes the row, and the one of the leases never removes one that a queued root still needs.
 */
export const erasureSweptRootCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  sweptCase(target),
  pausedCase(target),
  erasedRestingCase(target),
  racedLeaseCase(target),
];
