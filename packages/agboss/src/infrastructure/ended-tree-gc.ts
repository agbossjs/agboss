import type { Milliseconds } from "../units/index.js";
import type { BuildStore } from "../turns/index.js";
import { EXECUTION_LEASE } from "../app/lease-fence.js";
import type { EndedTree } from "./execution-audit-log.repository.js";
import type { ExecutionLeaseRepository } from "./execution-lease-contract.js";
import type { Expiry } from "./expiry.js";
import type { FrameworkLog } from "./logger.js";
import type { HoldsDataOfEach, ProbedTree } from "./tree-data-probe.js";
import { lazyLoad } from "./clock.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { forgottenCollected, notOursOf, ownHeld } from "./ended-tree-own.js";

/**
 * The metadata of trees that ended (#1661): what stays of a run once its record is gone — the lease row (released) and the build
 * identity. Removed once the tree is past the longest of the retentions that may still read it, never while it is held or live.
 * The execution ids are never removed (an id is never handed out again). The fence row goes in a pass of its own (#1689,
 * `fenceRowsExpiry`): once no store an erasure reaches holds data it locates — never an erased or held one (P9).
 */

/** How many trees one ask removes: the adaptive sweep asks again while it gets this many. */
export const ENDED_TREES_PER_ASK = 250;

/** What the sweep needs to remove the metadata of ended trees. */
export interface EndedTreeSources {
  readonly leases: Pick<ExecutionLeaseRepository, "deleteEndedTreeMetadataBefore"> &
    Partial<Pick<ExecutionLeaseRepository, "deleteCollectableFencesBefore" | "treeGoneOf">>;
  /** Where the build identity of each tree is kept (the Turn store's), removed with the tree's last row on the lease store. */
  readonly builds?:
    | (Pick<BuildStore, "forgetExecutionBuilds"> & Partial<Pick<BuildStore, "unrecordedBuilds">>)
    | undefined;
  /** The application's name, as its build identities have it. */
  readonly application?: string | undefined;
  /**
   * Whether the tree's root record ended — or is gone, and the tree was ours (`isOwn`): with no record and no such proof the tree
   * may live in another application on the same lease store, so it has not ended, and `notOurs` is told. Never a live, paused or
   * held one.
   */
  readonly isEnded: (tree: ExecutionTree, notOurs?: () => void) => Promise<boolean>;
  /** Whether this application itself took the tree once (its build identity is in its records). */
  readonly isOwn: EndedTree;
  /** How long a tree's metadata stays after its lease was released (the longest retention that may read it). */
  readonly horizon: Milliseconds;
  /**
   * Every store an erasure reaches, by the application's name for it (#1689): each is asked whether it still holds data of a
   * tree before the tree's fence row goes. One without `holdsDataOf` stops the GC of every fence row (reported once,
   * `retention.fence-gc-blocked-by-store`). None given: no fence row is collected.
   */
  readonly stores?: Readonly<Record<string, object>> | undefined;
}

/**
 * How far an instance's clock may run from the store's (#1689): a holder that believes its lease live this much after the store
 * closed it must still find a row that refuses it — so no row of a tree goes before its lease ended longer ago than the lease
 * plus this margin.
 */
export const TREE_CLOCK_SKEW_MARGIN = EXECUTION_LEASE;

/** The shortest horizon: the lease plus the clock-skew margin (twice the lease), so no holder or takeover can still be reading what is removed. */
export const MIN_TREE_METADATA_HORIZON = (EXECUTION_LEASE + TREE_CLOCK_SKEW_MARGIN) as Milliseconds;

/** The horizon of the application: the longest of the run's TTLs and the retentions of what reads a tree's rows. */
export const treeMetadataHorizonOf = (retentions: readonly (number | undefined)[]): Milliseconds =>
  Math.max(
    MIN_TREE_METADATA_HORIZON,
    ...retentions.filter((value) => value !== undefined),
  ) as Milliseconds;

/** How many trees are asked about before the event loop is yielded to: a store that answers at once never would. */
const ASKED_PER_TURN = 50;

/** `isEnded` that yields to the event loop every so many trees: a look may walk many it keeps, whose store answers at once. */
const yieldingBetween = (isEnded: EndedTree): EndedTree => {
  let asked = 0;
  return async (tree) => {
    // Stryker disable next-line AssignmentOperator: equivalent — every multiple of 50 satisfies asked % 50 === 0 counting up or down
    asked += 1;
    if (asked % ASKED_PER_TURN === 0) await new Promise((resolve) => setImmediate(resolve));
    return isEnded(tree);
  };
};

export const endedTreesExpiry = ({
  endedTrees,
}: {
  readonly endedTrees?: EndedTreeSources | undefined;
}): Expiry => ({
  what: "the metadata of ended trees",
  batch: ENDED_TREES_PER_ASK,
  notOurs: endedTrees && notOursOf(endedTrees, "leases").taken,
  remove:
    endedTrees &&
    (async (cutoff, isOver) => {
      const trees = await endedTrees.leases.deleteEndedTreeMetadataBefore(
        cutoff,
        ENDED_TREES_PER_ASK,
        yieldingBetween((tree) => endedTrees.isEnded(tree, notOursOf(endedTrees, "leases").add)),
        isOver,
      );
      // the build identity proves the tree is ours: it goes after the fence row, or here where no fence row is ever collected
      if (trees.length > 0 && endedTrees.leases.deleteCollectableFencesBefore === undefined)
        await endedTrees.builds?.forgetExecutionBuilds(trees);
      return trees.length;
    }),
  retention: endedTrees?.horizon,
});

/** The most fence rows one ask removes, page after page of `FENCE_ROWS_PER_PAGE`. */
export const FENCE_ROWS_PER_ASK = 1000;
const FENCE_ROWS_PER_PAGE = 100;

/** An ask that got so many had no room for another full page: the sweep asks again (a page the stores hold whole ends it below that). */
const FENCE_ROWS_BATCH = FENCE_ROWS_PER_ASK - FENCE_ROWS_PER_PAGE + 1;

/**
 * The stores' "holds" verdicts of each sources (#1689 review), by tree and thread asked, with the cutoff they were given
 * at: a tree a store holds is asked again only once a horizon later, so a look never lists a bucket per execution of every
 * candidate at every tick. At most a page of verdicts is kept, the oldest dropped first; a dropped verdict is only
 * asked again. A "holds" kept only keeps a row longer; a "holds nothing" is never kept.
 */
const heldVerdicts = new WeakMap<EndedTreeSources, Map<string, number>>();

/** The verdicts of `sources` at `cutoff`: the ones older than a horizon dropped. */
function verdictsOf(
  sources: EndedTreeSources,
  cutoff: Date,
): { heldOf(trees: readonly ProbedTree[], ask: HoldsDataOfEach): Promise<readonly boolean[]> } {
  const now = cutoff.getTime();
  const horizon = Math.max(sources.horizon, MIN_TREE_METADATA_HORIZON);
  const kept = heldVerdicts.get(sources) ?? new Map<string, number>();
  heldVerdicts.set(sources, kept);
  for (const [key, at] of kept) if (at <= now - horizon) kept.delete(key);
  const keyOf = (tree: ProbedTree): string =>
    JSON.stringify([tree.tenantId, tree.rootExecutionId, tree.threadId ?? null]);
  const noted = (tree: ProbedTree): void => {
    kept.set(keyOf(tree), now);
    // never more than a page of candidates: the oldest verdict goes first (it is asked about again, no more)
    for (const oldest of kept.keys()) {
      if (kept.size <= FENCE_ROWS_PER_PAGE) break;
      kept.delete(oldest);
    }
  };
  return {
    heldOf: async (trees, ask) => {
      const known = trees.map((tree) => kept.has(keyOf(tree)));
      const open = trees.filter((_, at) => known[at] === false);
      const found = open.length === 0 ? [] : [...(await ask(open))];
      const answers: boolean[] = [];
      for (const [at, tree] of trees.entries()) {
        const isHeld = known[at] === true ? true : found.shift();
        // the stores stopped here: the trees behind were not asked about
        if (isHeld === undefined) break;
        if (isHeld && known[at] === false) noted(tree);
        answers.push(isHeld);
      }
      return answers;
    },
  };
}

/** The sources that already said their GC of fence rows is stopped by a store: said once per sources. */
const reportedBlocked = new WeakSet<EndedTreeSources>();

/**
 * The fence rows of ended trees (#1689, decision C): past the same horizon as the trees' other metadata — counted from when
 * the lease ended (strictly before the cutoff), never under the lease plus `TREE_CLOCK_SKEW_MARGIN` — each removed once no
 * store holds data of its tree, nor of its thread while it is the thread's last locator for its owner. A store that cannot
 * answer stops the whole GC: reported once as `retention.fence-gc-blocked-by-store`, naming it, and nothing is removed.
 */
export const fenceRowsExpiry = ({
  endedTrees,
  log,
}: {
  readonly endedTrees?: EndedTreeSources | undefined;
  readonly log?: FrameworkLog | undefined;
}): Expiry => {
  const stores = endedTrees?.stores;
  const collect = endedTrees?.leases.deleteCollectableFencesBefore?.bind(endedTrees.leases);
  return {
    what: "the fence rows of ended trees",
    batch: FENCE_ROWS_BATCH,
    notOurs: endedTrees && notOursOf(endedTrees, "fences").taken,
    remove:
      endedTrees &&
      stores &&
      collect &&
      (async (cutoff, isOver) => {
        const { fenceGcBlockersOf, heldTreesOf } = await lazyLoad(import("./tree-data-probe.js"));
        const blockers = fenceGcBlockersOf(stores);
        if (blockers.length > 0) {
          if (!reportedBlocked.has(endedTrees)) {
            reportedBlocked.add(endedTrees);
            log?.warn(
              "retention.fence-gc-blocked-by-store",
              `the fence rows of ended trees are never collected: ${blockers.join(", ")} cannot say whether it still holds a tree's data (no holdsDataOf)`,
              {},
            );
          }
          return 0;
        }
        const verdicts = verdictsOf(endedTrees, cutoff);
        const gone = await collect(
          cutoff,
          FENCE_ROWS_PER_ASK,
          ownHeld(endedTrees, (trees) =>
            verdicts.heldOf(trees, (open) => heldTreesOf(stores, open, isOver)),
          ),
          isOver,
        );
        // the fence rows first, the proof last: a sweep that dies in between leaves a build identity the next looks find
        if (gone.length > 0) await endedTrees.builds?.forgetExecutionBuilds(gone);
        // a look past its budget leaves them to the next one
        if (isOver?.() !== true) await forgottenCollected(endedTrees);
        return gone.length;
      }),
    retention: endedTrees && Math.max(endedTrees.horizon, MIN_TREE_METADATA_HORIZON),
  };
};

/** The ended trees' expiries, in order (#1661, #1689): their lease rows and build identities, then their fence rows. */
export const endedTreeExpiries = (
  sources: Parameters<typeof fenceRowsExpiry>[0],
): readonly Expiry[] => [endedTreesExpiry(sources), fenceRowsExpiry(sources)];
