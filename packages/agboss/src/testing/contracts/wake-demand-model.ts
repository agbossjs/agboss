import type { DemandQuery } from "../../infrastructure/wake-demand.js";
import type { PausePlan, TreePlan } from "./wake-demand-data.js";

/**
 * The model of the wake demand (#786): what a worker started now would move, said of a planted tree in the words of the
 * recovery sweep, the pause timers and the queues' claims — written from what those do, not from any store's query.
 */

/** What one tree adds to each source. */
export interface ModelDemand {
  readonly unleasedRunningRoots: number;
  readonly unfinishedMoves: number;
  readonly queuedRoots: number;
  readonly queuedChildren: number;
  readonly unleasedRunningChildren: number;
  readonly duePauseActions: number;
  readonly dueHoldActions: number;
}

const ENDED: readonly TreePlan["record"][] = ["answered", "failed"];
const isFrozen = (tree: TreePlan): boolean => tree.isHeld || tree.isPaused;
/** A cancel and a stop end a tree whatever freezes it. */
const isEnding = (tree: TreePlan): boolean => tree.isCancelRequested || tree.isStopRequested;
/** Whether a worker that holds the tree's lease moves it at all. */
const isMovable = (tree: TreePlan): boolean =>
  !tree.isErased && (!isFrozen(tree) || isEnding(tree));
/** Whether a worker gets the lease: a held one is its holder's, a retired one is nobody's again. */
const isLeaseFree = (tree: TreePlan): boolean => tree.lease !== "held" && tree.lease !== "retired";
const isOpen = (pause: PausePlan | undefined): pause is PausePlan =>
  pause?.status === "pending" || pause?.status === "resolved";

function hasUnfinishedMove(tree: TreePlan): boolean {
  // a live holder is finishing the move itself, or died holding it: counted either way, no sooner than its lease ends
  if (tree.record !== "paused" || tree.isErased || tree.lease === "retired") return false;
  // the looks find a resting tree whose cancel or stop died, at a pause or not, frozen or not
  if (isEnding(tree)) return true;
  // the parked look: only a tree the history says an operator parked, whose freeze is gone and that waits at no pause
  return !isOpen(tree.pause) && !isFrozen(tree) && tree.history !== "rest";
}

/** Whether a timer or a look of a live worker has something to do with the pending pause now. */
function isPendingDue(tree: TreePlan, pause: PausePlan): boolean {
  const isExpired = pause.expiry === "due";
  return (
    // a running tree's expiry is its holder's; a frozen one's waits for the lift
    (isExpired && tree.record === "paused" && !isFrozen(tree)) ||
    // a reminder moves nothing of the tree: only the framework's hold defers it
    (pause.reminder === "due" && !tree.isHeld) ||
    // a poll past the deadline is the expiry's
    (pause.poll === "due" && !isExpired && !isFrozen(tree) && !isEnding(tree)) ||
    pause.resend === "old"
  );
}

function isPauseDue(tree: TreePlan): boolean {
  const { pause } = tree;
  // the pauses of a root nobody recorded are another application's, or not begun: no look touches them
  if (!isOpen(pause) || tree.record === "none" || tree.isErased) return false;
  if (ENDED.includes(tree.record)) return true;
  if (pause.status === "resolved") return tree.record === "paused" && !isFrozen(tree);
  return isPendingDue(tree, pause);
}

const isOfBuild = (tree: TreePlan, { buildId }: DemandQuery): boolean =>
  buildId === undefined || tree.build === buildId;
const isOfPrimary = (tree: TreePlan, { buildId, primaryBuildId }: DemandQuery): boolean =>
  buildId !== undefined ||
  primaryBuildId === undefined ||
  tree.build === undefined ||
  tree.build === primaryBuildId;
const isOfWorkflows = (tree: TreePlan, { workflows }: DemandQuery): boolean =>
  workflows === undefined || workflows.includes(tree.workflow);

/** A notice outlives its root's record (the retention of an ended thread): with no record it is nobody else's. */
const isNoticeDue = (tree: TreePlan, query: DemandQuery): boolean =>
  tree.pause?.notice === "due" &&
  !tree.isErased &&
  isOfBuild(tree, query) &&
  (tree.record === "none" || isOfWorkflows(tree, query));

/** Whether a claimer takes the root's row, or takes it back from one that died before the root began. */
function isRootWaiting({ isErased, isShadow, rootRow, record }: TreePlan): boolean {
  if (isErased || isShadow) return false;
  return (
    rootRow === "queued" || (rootRow === "stuck" && (record === "none" || record === "queued"))
  );
}

/** A root an operator paused at work: whoever takes its lease writes that it rests; the framework's hold is its policy's. */
const isParking = (tree: TreePlan): boolean =>
  tree.record === "running" && !tree.isErased && !tree.isHeld;

/** Whether the look of the hold policy acts on the tree now: it knows a tree by its root's record. */
const isPolicyDue = (tree: TreePlan): boolean =>
  tree.isHeld && !tree.isErased && tree.record !== "none" && tree.holdAction === "due";

const oneIf = (is: boolean): number => (is ? 1 : 0);

/** What `tree` needs of a worker now, under `query`. */
export function modelOf(tree: TreePlan, query: DemandQuery = {}): ModelDemand {
  const isAsked = isOfBuild(tree, query) && isOfWorkflows(tree, query);
  const count = (is: boolean): number => oneIf(isAsked && is);
  // a claimer takes a row whatever workflow it names, and ends one it does not have: the queues are asked by build only
  const countRow = (is: boolean): number => oneIf(isOfBuild(tree, query) && is);
  const isRunning = tree.record === "running" && isMovable(tree);
  return {
    unleasedRunningRoots: count((isRunning || isParking(tree)) && isLeaseFree(tree)),
    unfinishedMoves: count(hasUnfinishedMove(tree)),
    // the primary pool takes what is pinned to no build or to its own, and everything else whole
    queuedRoots: countRow(isRootWaiting(tree) && isOfPrimary(tree, query)),
    queuedChildren: countRow(tree.childRow === "queued" && isMovable(tree)),
    // a child's holder died: taken back only by the wait of a parent that runs
    unleasedRunningChildren: count(tree.childRow === "lost" && isRunning),
    duePauseActions: count(isPauseDue(tree)) + oneIf(isNoticeDue(tree, query)),
    // what the hold policy's look has to do; a hold that waits for an operator says so
    dueHoldActions: count(isPolicyDue(tree)),
  };
}

/** The sum over `trees`. */
export function modelOfAll(trees: readonly TreePlan[], query: DemandQuery = {}): ModelDemand {
  const total = {
    unleasedRunningRoots: 0,
    unfinishedMoves: 0,
    queuedRoots: 0,
    queuedChildren: 0,
    unleasedRunningChildren: 0,
    duePauseActions: 0,
    dueHoldActions: 0,
  };
  for (const tree of trees) {
    const one = modelOf(tree, query);
    for (const key of Object.keys(total) as (keyof ModelDemand)[]) total[key] += one[key];
  }
  return total;
}
