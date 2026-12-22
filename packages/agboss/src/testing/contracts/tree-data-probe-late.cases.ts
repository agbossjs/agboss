import { expect } from "vitest";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { anyHoldsDataOf } from "../../infrastructure/tree-data-probe.js";
import { days } from "../../units/index.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { collect } from "./execution-lease-fence-gc.cases.js";
import { TENANT, emptyTree, probedOf } from "./tree-data-probe-world.js";

/**
 * A late write racing the GC of a tree's fence row (#1689 re-review): the tree is marked as being collected before the stores
 * are asked whether they hold its data, and a payload write of a marked tree is refused — so nothing lands between the
 * stores' "holds nothing" and the removal, where an erasure by its owner could no longer find it. When the stores do hold
 * its data, the mark is lifted and the tree's writes are taken again.
 */

/** One case of the contract. */
export interface LateWriteCase {
  readonly name: string;
  run(): Promise<void>;
}

const tree = (rootExecutionId: string) => ({ tenantId: TENANT, rootExecutionId });

/** The case's ended tree of no data, its lease row swept: a candidate of the GC of fence rows. */
async function candidate(world: Parameters<Parameters<typeof inWorld>[1]>[0], root: string) {
  await emptyTree(world.world.stores.leases, root, `thread-of-${root}`);
  await world.clock.advance(days(1));
  await world.world.stores.leases.deleteEndedTreeMetadataBefore(world.clock.now(), 100, () =>
    Promise.resolve(true),
  );
}

export const lateWriteCases = (target: ErasureContractTarget): readonly LateWriteCase[] => [
  {
    name: "#1689 race: a payload write of the tree while the stores are asked is refused — no data lands unseen behind their answer, and the row goes",
    run: () =>
      inWorld(target, async (world) => {
        const { stores } = world.world;
        const trees = stores.executionTrees;
        if (trees === undefined) return;
        await candidate(world, "late-target");
        const probed = probedOf(stores);
        let refused: unknown;

        const gone = await collect(stores.leases, world.clock.now(), 10, async (asked) => {
          refused = await trees
            .saveIfAbsentInTree(tree("late-target"), "late-key", "late-value")
            .then(
              () => undefined,
              (error: unknown) => error,
            );
          return anyHoldsDataOf(probed, asked);
        });

        expect(refused).toBeInstanceOf(ExecutionError.Erased);
        expect(gone.map(({ rootExecutionId }) => rootExecutionId)).toEqual(["late-target"]);
        expect(await trees.findByIdInTree(tree("late-target"), "late-key")).toBeUndefined();
      }),
  },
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
];
