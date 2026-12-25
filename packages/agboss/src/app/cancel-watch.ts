import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../infrastructure/execution-tree.repository.js";
import type { PauseMarks, TreeMarks } from "../infrastructure/execution-lease-contract.js";
import { isCancelRequested } from "./cancel-requests.js";
import type { ExecutionLeases, HeldExecutionLease, RenewalCheck } from "./execution-leases.js";
import {
  InterruptKind,
  type InterruptRequest,
  interruptErrorOf,
  interruptOf,
  interruptOfMarks,
  isStop,
  stopModeOf,
} from "./interrupt-requests.js";
import { InterruptMode } from "./interrupt-types.js";
import { isPause } from "./lease-stopped.js";
import type { ThreadKey } from "./live-runs.js";
import { pausedErrorOf, pausedTreeOf } from "./paused-tree.js";
import { requestChecksOf } from "./request-checks.js";
import { treeOf } from "./tree-ends.js";
import type { TreeState } from "./tree-move-types.js";

/** The holder's watch over one tree's cancel or stop request (#360, #1341b). */
export interface CancelWatch {
  /** Aborted with the request's error once a check finds an `Immediate` request. */
  readonly signal: AbortSignal;
  /** Reads the request and acts on it; never throws (a lease's renewal check). */
  readonly check: RenewalCheck;
  /** Whether a request is there now. */
  readonly isRequested: () => Promise<boolean>;
  /**
   * Aborts `signal` now, as `check` does after finding the request (#909): a fenced write was
   * refused by the tree's cancel or `Immediate` stop (`cause`) — no need to wait for the next
   * renewal. A no-op once aborted.
   */
  readonly abortNow: (cause?: Error) => void;
  /** The lease whose next step an `AfterStep` stop or pause refuses (`watchedBy`). */
  readonly attach: (lease: WatchedLease) => void;
}

/** What the watch reads the marks of a tree's lease row with. */
type MarkReads = Pick<ExecutionLeases, "isCancelRequested" | "stopOf" | "markedOf">;

/** The lease a watch is attached to, as it reads it. */
type WatchedLease = Pick<HeldExecutionLease, "stopAfterStep" | "token" | "isYielded">;

/**
 * The request of the tree's key; with none, the marks of its lease row, in one read. A cancel or a stop whose caller died between its
 * mark and its key, or an erasure's, stops a running step at its next fenced write; a holder that only waits for remote children
 * writes nothing the mark could refuse, and they start nothing under it (#1882), so there the mark is the request.
 */
async function askedOf(
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  {
    leases,
    held,
  }: { readonly leases?: MarkReads | undefined; readonly held?: WatchedLease | undefined },
): Promise<{
  readonly request?: InterruptRequest | undefined;
  readonly marks?: TreeMarks | undefined;
}> {
  const request = await interruptOf(trees, tree, leases);
  if (request !== undefined) return { request };
  const marks = await leases?.markedOf(tree).catch(() => undefined);
  return marks !== undefined && held?.isYielded === true
    ? { request: interruptOfMarks(marks), marks }
    : { marks };
}

export function cancelWatchOf(
  trees: ExecutionTreeRepository,
  state: TreeState,
  leases?: MarkReads,
): CancelWatch {
  const controller = new AbortController();
  let held: WatchedLease | undefined;
  const isRequested = (): Promise<boolean> => isCancelRequested(trees, treeOf(state));
  // an operator's pause, from the lease row — the database is the authority (D6): `Immediate` aborts
  // the run, `AfterStep` lets the step in flight finish and starts none
  const pauseFound = async (marks: PauseMarks = {}): Promise<void> => {
    const marked = { pauseOf: () => Promise.resolve(marks) };
    const paused = await pausedTreeOf(marked, treeOf(state), state.threadId);
    if (paused === undefined) return;
    if (paused.mode === InterruptMode.Immediate) controller.abort(paused.error);
    else held?.stopAfterStep(paused.error);
  };
  return {
    signal: controller.signal,
    isRequested,
    attach: (lease) => {
      held = lease;
    },
    abortNow: (cause) => {
      // a write refused by the tree's `Immediate` pause raced the holder's own notice (#1341c): the
      // holder parks, as it does when told; `parkedAtRest` finds out whether the pause still stands
      if (isPause(cause)) {
        controller.abort(pausedErrorOf(state.threadId));
        return;
      }
      const kind = isStop(cause) ? InterruptKind.Stop : InterruptKind.Cancel;
      controller.abort(interruptErrorOf({ kind }, state.threadId));
    },
    check: async () => {
      if (controller.signal.aborted) return;
      const tree = treeOf(state);
      const { request, marks } = await askedOf(trees, tree, { leases, held });
      // `Cancel > Stop > Pause` (#1341c): the operator's pause is looked for only when no cancel or stop is
      if (request === undefined) return pauseFound(marks);
      const error = interruptErrorOf(request, state.threadId);
      // a stop's mode is the lease row's (it escalates there; the key keeps the first one)
      const mode = await stopModeOf(request, leases, treeOf(state));
      // `AfterStep`: the step in flight finishes, none starts after it; `Immediate` aborts the run
      if (mode === InterruptMode.AfterStep) held?.stopAfterStep(error);
      else controller.abort(error);
    },
  };
}

/**
 * Starts the holder's watch over its tree's cancel (#360, #909): the request is read after every
 * confirmed renewal, and a fenced write of a step refused by the tree's cancel aborts at once.
 */
export function watchedBy(
  lease: HeldExecutionLease,
  watch: CancelWatch,
  live?: object,
  thread?: ThreadKey,
): (() => void) | undefined {
  watch.attach(lease);
  lease.afterEachRenewal(watch.check);
  lease.whenCancelFound((cause) => {
    watch.abortNow(cause);
  });
  // a stop asked on this instance reaches the holder at once (#1341b)
  return live === undefined || thread === undefined
    ? undefined
    : requestChecksOf(live).watching(thread, watch.check);
}
