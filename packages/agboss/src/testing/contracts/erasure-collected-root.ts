import { expect } from "vitest";
import { ExecutionRecordStatus } from "../../infrastructure/execution-record-status.js";
import type {
  QueuedRootExecution,
  RootExecutionQueueRepository,
} from "../../infrastructure/root-execution-queue.repository.js";
import { TreeGone } from "../../infrastructure/tree-gone.js";
import { days } from "../../units/index.js";
import type { ErasureCase } from "./erasure-cases.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { inWorld, type Case } from "./erasure-world.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import { queuedRoot } from "./queued-root.js";
import { OWNER, TENANT, emptyTree } from "./tree-data-probe-world.js";

/** How many trees the save is raced on. */
const RACES = 24;

/** How many sweeps may take them: one may leave a tree whose row a save has locked (`SKIP LOCKED`) to the next. */
const SWEEPS = 10;

export const rootOf = (id: string): QueuedRootExecution =>
  queuedRoot(id, { tenantId: TENANT, ownerId: OWNER, threadId: `${id}-thread` });

export const isQueuedIn = async (
  queue: RootExecutionQueueRepository,
  id: string,
): Promise<boolean> => (await queue.findByTenantIdAndExecutionId(TENANT, id)) !== undefined;

/** The leases of the ended trees removed, as the sweep leaves them past the horizon. */
export async function leasesRemoved({ clock, world }: Case, isEnded = true): Promise<void> {
  await clock.advance(days(400));
  await world.stores.leases.deleteEndedTreeMetadataBefore(clock.now(), 100, () =>
    Promise.resolve(isEnded),
  );
}

/** A case of a set that has a root queue and whose ended trees are collected; any other set has no such save. */
export const endedRootCase = (
  target: ErasureContractTarget,
  name: string,
  run: (
    world: Case,
    stores: ErasureStores & { readonly rootQueue: RootExecutionQueueRepository },
  ) => Promise<void>,
): ErasureCase => ({
  name: `#1689 ${name}`,
  run: () =>
    inWorld(target, async (world) => {
      const { rootQueue, ...stores } = world.world.stores;
      const isAsked = rootQueue !== undefined && stores.leases.keepsFenceRows === undefined;
      if (isAsked) await run(world, { ...stores, rootQueue });
      else expect(rootQueue === undefined || stores.leases.keepsFenceRows !== undefined).toBe(true);
    }),
});

/** An ended tree whose root's row is still there: data of it, so it is asked about and never collected. */
async function treeWithRow(
  { leases, rootQueue }: ErasureStores & { readonly rootQueue: RootExecutionQueueRepository },
  id: string,
): Promise<void> {
  await emptyTree(leases, id, `${id}-thread`);
  // its row ended and is still there: one that waits or runs keeps its lease, and its tree is no candidate
  await rootQueue.enqueue(rootOf(id));
  await rootQueue.claimNextQueued();
  const { Answered } = ExecutionRecordStatus;
  expect(await rootQueue.completeByTenantIdAndExecutionId(TENANT, id, Answered)).toBe(true);
}

const collectedCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root saved under the id of a collected tree, or of one being collected, is answered `ended` and leaves no row; one whose row is still there is replayed",
    async (world, stores) => {
      const { leases, rootQueue } = stores;
      await emptyTree(leases, "over", "over-thread");
      await treeWithRow(stores, "kept");
      await leasesRemoved(world);

      // asked while both are marked: the stores have not answered yet whether they hold anything of them
      const during: Record<string, string> = {};
      const gone = await collect(leases, world.clock.now(), 10, async ({ rootExecutionId }) => {
        during[rootExecutionId] = (await rootQueue.enqueue(rootOf(rootExecutionId))).kind;
        return rootExecutionId === "kept";
      });

      expect(during).toEqual({ over: "ended", kept: "replayed" });
      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["over"]);
      expect(await rootQueue.enqueue(rootOf("over"))).toEqual({ kind: "ended" });
      expect(await isQueuedIn(rootQueue, "over")).toBe(false);
      // the refused save left no fence row behind either
      expect(await leases.treeGoneOf({ tenantId: TENANT, executionId: "over" })).toBe(
        TreeGone.Collected,
      );
    },
  );

const leaselessCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root saved under the id of an ended tree whose lease was removed, and that is not collected, is answered `ended` and leaves no row",
    async (world, { leases, rootQueue }) => {
      await emptyTree(leases, "over", "over-thread");
      await leasesRemoved(world);

      expect(await rootQueue.enqueue(rootOf("over"))).toEqual({ kind: "ended" });

      expect(await isQueuedIn(rootQueue, "over")).toBe(false);
      expect(await leases.treeGoneOf({ tenantId: TENANT, executionId: "over" })).toBeUndefined();
    },
  );

const erasedCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    "a root saved under the id of an ended tree that was erased is answered `erased`, not `ended`",
    async (world, { leases, rootQueue }) => {
      await emptyTree(leases, "over", "over-thread");
      await leasesRemoved(world);
      const tree = { tenantId: TENANT, rootExecutionId: "over" };
      await leases.markErased({ ...tree, ownerId: OWNER, threadId: "over-thread" });

      expect(await rootQueue.enqueue(rootOf("over"))).toEqual({ kind: "erased" });
      expect(await isQueuedIn(rootQueue, "over")).toBe(false);
    },
  );

const racedCase = (target: ErasureContractTarget): ErasureCase =>
  endedRootCase(
    target,
    `a root saved while its tree is collected, over ${String(RACES)} trees: always \`ended\`, no row, and its tree collected, by a later sweep if not by the first; one whose row is there never is`,
    async (world, stores) => {
      const { leases, rootQueue } = stores;
      const ids = Array.from({ length: RACES }, (_, at) => `raced-${String(at)}`);
      for (const id of ids) await emptyTree(leases, id, `${id}-thread`);
      await treeWithRow(stores, "kept");
      await leasesRemoved(world);
      const saves = new Map<string, Promise<string>>();
      const save = (id: string) => {
        if (id !== "kept" && !saves.has(id))
          saves.set(
            id,
            rootQueue.enqueue(rootOf(id)).then(({ kind }) => kind),
          );
      };

      // a third starts beside the marks; the others beside the questions, not awaited there: they land behind the answer
      for (const id of ids.filter((_, at) => at % 3 === 0)) save(id);
      const gone = new Set<string>();
      for (let sweep = 0; sweep < SWEEPS && gone.size < RACES; sweep += 1) {
        const trees = await collect(leases, world.clock.now(), RACES + 1, async (tree) => {
          const held = await isQueuedIn(rootQueue, tree.rootExecutionId);
          save(tree.rootExecutionId);
          return held;
        });
        for (const { rootExecutionId } of trees) gone.add(rootExecutionId);
        // nothing holds a row from here on: what this sweep left is the next one's
        await Promise.all(saves.values());
      }

      expect([...gone].sort()).toEqual([...ids].sort());
      expect(new Set(await Promise.all(saves.values()))).toEqual(new Set(["ended"]));
      expect(saves.size).toBe(RACES);
      expect(await isQueuedIn(rootQueue, "kept")).toBe(true);
      expect(await leases.treeGoneOf({ tenantId: TENANT, executionId: "kept" })).toBeUndefined();
      for (const id of ids) {
        expect(await isQueuedIn(rootQueue, id)).toBe(false);
        expect(await leases.treeGoneOf({ tenantId: TENANT, executionId: id })).toBe(
          TreeGone.Collected,
        );
      }
    },
  );

/**
 * A root saved under the id of an execution that is over (#1689): the save of a call that stood still for the whole horizon, or
 * whose answer was lost, comes after its root ran. No worker could run the row, so the queue answers `ended` and writes nothing.
 */
export const erasureEndedRootCases = (target: ErasureContractTarget): readonly ErasureCase[] => [
  collectedCase(target),
  leaselessCase(target),
  erasedCase(target),
  racedCase(target),
];
