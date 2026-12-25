import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ErasureKind } from "../../infrastructure/execution-erasure.js";
import { anyHoldsDataOf } from "../../infrastructure/tree-data-probe.js";
import { days } from "../../units/index.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import { WRITES_UNDER_THE_MARK } from "./erasure-late-marked.js";
import type { PlantedRow, RowKeys } from "./tree-data-probe-writers.js";
import { OWNER, TENANT, emptyTree, probedOf, type ProbeCase } from "./tree-data-probe-world.js";

/**
 * A late write racing the GC of a tree's fence row (#1689 re-review): the tree is marked as being collected before the stores
 * are asked whether they hold its data, and a payload write of a marked tree is refused — so nothing lands between the
 * stores' "holds nothing" and the removal, where an erasure by its owner could no longer find it. When the stores do hold
 * its data, the mark is lifted and the tree's writes are taken again.
 */

const tree = (rootExecutionId: string) => ({ tenantId: TENANT, rootExecutionId });

export type World = Parameters<Parameters<typeof inWorld>[1]>[0];

/** The case's ended tree of no data, its lease row swept: a candidate of the GC of fence rows. */
export async function candidate(world: World, root: string): Promise<void> {
  await emptyTree(world.world.stores.leases, root, `thread-of-${root}`);
  await world.clock.advance(days(1));
  await world.world.stores.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 100, () =>
    Promise.resolve(true),
  );
}

const KEYS: RowKeys = {
  tenantId: TENANT,
  ownerId: OWNER,
  threadId: "thread-of-late-target",
  root: "late-target",
  child: "late-target/child",
};

/** A lease store that keeps every fence row marks no tree: nothing is collected, and the ended tree's writes are taken. */
async function keptWrite(world: World, row: PlantedRow): Promise<void> {
  const { stores } = world.world;
  expect(await collect(stores.leases, world.clock.now(), 10, () => Promise.resolve(false))).toEqual(
    [],
  );
  await row.plant(stores, KEYS);
  // a row no probe key finds is only seen to be taken
  if (row.foundBy.length === 0) return;
  const { tenantId, root, child, threadId } = KEYS;
  const asked = { tenantId, rootExecutionId: root, executionIds: [root, child], threadId };
  expect(await anyHoldsDataOf(probedOf(stores), asked)).toBe(true);
  const { items } = await stores.leases.treesOfScope(
    { kind: ErasureKind.Thread, tenantId, threadId },
    { limit: 10 },
  );
  expect(items.map(({ rootExecutionId }) => rootExecutionId)).toEqual([root]);
}

/** The writer of `row` thaws while the stores are asked: every payload writer of a tree refuses, each one on its own. */
const refusedCase = (target: ErasureContractTarget, row: PlantedRow): ProbeCase => ({
  name: `#1689 race: a payload write of the tree while the stores are asked is refused (${row.store}: ${row.collection}) — no data lands unseen behind their answer, and the row goes (a lease store that declares it keeps the rows: the write is taken, and the row stays)`,
  run: () =>
    inWorld(target, async (world) => {
      const { stores } = world.world;
      if (stores[row.store] === undefined) return;
      await candidate(world, KEYS.root);
      const probed = probedOf(stores);
      if (stores.leases.keepsFenceRows !== undefined) {
        await keptWrite(world, row);
        return;
      }
      let refused: unknown;

      const gone = await collect(stores.leases, world.clock.now(), 10, async (asked) => {
        const isHeld = await anyHoldsDataOf(probed, asked);
        refused = await row.plant(stores, KEYS).then(
          () => undefined,
          (error: unknown) => error,
        );
        return isHeld;
      });

      expect(refused, `${row.store} wrote ${row.collection} under the mark`).toBeInstanceOf(
        ExecutionError.Erased,
      );
      expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual([KEYS.root]);
      // and after the row went: the mark stays
      await expect(row.plant(stores, KEYS)).rejects.toBeInstanceOf(ExecutionError.Erased);
      const { tenantId, root, child } = KEYS;
      const tree = { tenantId, rootExecutionId: root, executionIds: [root, child] };
      expect(await anyHoldsDataOf(probed, tree)).toBe(false);
    }),
});

export const lateWriteCases = (target: ErasureContractTarget): readonly ProbeCase[] => [
  ...WRITES_UNDER_THE_MARK.map((row) => refusedCase(target, row)),
  {
    name: "#1689 race: when a store holds the tree's data the collection is called off — the row stays and the tree's writes are taken again",
    run: () =>
      inWorld(target, async (world) => {
        const { stores } = world.world;
        const trees = stores.executionTrees;
        if (trees === undefined) return;
        await candidate(world, "kept-target");
        await trees.saveIfAbsentInTree(tree("kept-target"), "early-key", "early-value");

        const gone = await collect(stores.leases, world.clock.now(), 10, (asked) =>
          anyHoldsDataOf(probedOf(stores), asked),
        );

        expect(gone).toEqual([]);
        expect(await trees.saveIfAbsentInTree(tree("kept-target"), "later-key", "later")).toBe(
          true,
        );
      }),
  },
  {
    name: "#1689 race: a store that fails while it is asked calls the collection off — the tree's writes are taken again",
    run: () =>
      inWorld(target, async (world) => {
        const { leases, executionTrees } = world.world.stores;
        await candidate(world, "failed-target");

        const ask = collect(leases, world.clock.now(), 10, () =>
          Promise.reject(new Error("store down")),
        );

        // a lease store that keeps the fence rows asks nobody
        if (leases.keepsFenceRows === undefined) await expect(ask).rejects.toThrow("store down");
        else expect(await ask).toEqual([]);
        await executionTrees?.saveIfAbsentInTree(tree("failed-target"), "later-key", "later");
      }),
  },
];
