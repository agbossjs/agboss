import type { Milliseconds } from "../units/index.js";
import type { BuildStore } from "../turns/index.js";
import { EXECUTION_LEASE } from "../app/lease-fence.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionLeaseRepository } from "./execution-lease-contract.js";
import type { Expiry } from "./expiry.js";

/**
 * The metadata of trees that ended (#1661): what stays of a run once its record is gone — the lease row (released) and the build
 * identity. Removed once the tree is past the longest of the retentions that may still read it, never while it is held or live.
 * The fence row and the execution ids are never removed here: erasure by owner, thread or tenant finds a tree by them.
 */

/** How many trees one ask removes: the adaptive sweep asks again while it gets this many. */
export const ENDED_TREES_PER_ASK = 250;

/** What the sweep needs to remove the metadata of ended trees. */
export interface EndedTreeSources {
  readonly leases: Pick<ExecutionLeaseRepository, "deleteEndedTreeMetadataBefore">;
  /** Where the build identity of each tree is kept (the Turn store's), removed with the tree. */
  readonly builds?: Pick<BuildStore, "forgetExecutionBuilds"> | undefined;
  /** Whether the tree's root record ended — or is gone; never a live, paused or held one. */
  readonly isEnded: EndedTree;
  /** How long a tree's metadata stays after its lease was released (the longest retention that may read it). */
  readonly horizon: Milliseconds;
}

/** The shortest horizon: twice the lease, so no holder or takeover can still be reading what is removed. */
export const MIN_TREE_METADATA_HORIZON = (EXECUTION_LEASE * 2) as Milliseconds;

/** The horizon of the application: the longest of the run's TTLs and the retentions of what reads a tree's rows. */
export const treeMetadataHorizonOf = (retentions: readonly (number | undefined)[]): Milliseconds =>
  Math.max(
    MIN_TREE_METADATA_HORIZON,
    ...retentions.filter((value) => value !== undefined),
  ) as Milliseconds;

export const endedTreesExpiry = ({
  endedTrees,
}: {
  readonly endedTrees?: EndedTreeSources | undefined;
}): Expiry => ({
  what: "the metadata of ended trees",
  batch: ENDED_TREES_PER_ASK,
  remove:
    endedTrees &&
    (async (cutoff) => {
      const trees = await endedTrees.leases.deleteEndedTreeMetadataBefore(
        cutoff,
        ENDED_TREES_PER_ASK,
        endedTrees.isEnded,
      );
      if (trees.length > 0) await endedTrees.builds?.forgetExecutionBuilds(trees);
      return trees.length;
    }),
  retention: endedTrees?.horizon,
});
