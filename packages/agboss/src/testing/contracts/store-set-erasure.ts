import { expect, it } from "vitest";
import type { ErasureContractTarget } from "./erasure-data.js";
import { erasedTreesFinishedContract } from "./erased-trees-finished.contract.js";
import { erasureContract } from "./erasure.contract.js";
import { treeDataProbeContract } from "./tree-data-probe.contract.js";
import { inWorld } from "./erasure-world.js";
import { snapshotSweepContract } from "./snapshot-sweep.contract.js";

/** The erasure part of `storeConformance` (#1472): every contract the set's erasure target proves. */

/** A set with an experiment store proves the erasure of its pins (#1665): its erasure target has to bring that store. */
function registerPinErasure(target: ErasureContractTarget): void {
  it("the erasure target brings the experiment store the set claims", () =>
    inWorld(target, ({ world }) => {
      expect(world.stores.experiments, "erasure.world().stores.experiments").toBeDefined();
      return Promise.resolve();
    }));
}

/** The erasure proof (#1472) when the set gives a target, else its gap as one skipped case (#799). */
export function registerErasure(
  target: ErasureContractTarget | undefined,
  hasExperiments: boolean,
): void {
  if (target !== undefined) {
    erasureContract(target);
    if (hasExperiments) registerPinErasure(target);
    // the target's stores are the set's on one backing store: what a sweep of the records reads of the queues is proven on them
    snapshotSweepContract(target);
    // the target gives the fence rows and the queue and stream rows of one backing store
    erasedTreesFinishedContract(target);
    // #1689: the same world proves every store's tree-data probe and the GC of fence rows built on it
    treeDataProbeContract(target);
    return;
  }
  it("erasure is not proven: no erasure target given", (context) => {
    context.skip("no erasure target: no raw-row proof that an erasure leaves nothing of a subject");
  });
}
