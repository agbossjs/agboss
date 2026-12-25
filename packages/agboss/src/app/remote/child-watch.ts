import { ExecutionCancelledError } from "../../core/errors.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import {
  unwindingAbove,
  type UnwindingAbove,
} from "../../flow/runtime/compensation/unwinding-marks.js";
import { giveUp } from "../../flow/runtime/given-up.js";
import { waitOf, type Clock } from "../../infrastructure/clock.js";
import { isEndedStatus } from "../../infrastructure/ended-status.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
} from "../../infrastructure/execution-tree.repository.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import type { ExecutionLeases, HeldExecutionLease } from "../execution-leases.js";
import { InterruptKind, interruptStrictOf, type InterruptRequest } from "../interrupt-requests.js";
import { InterruptMode } from "../interrupt-types.js";
import { EXECUTION_LEASE, LEASE_SAFETY_MARGIN } from "../lease-fence.js";
import { ExecutionLeaseLostError } from "../lease-lost.js";
import { ExecutionPausedError, ExecutionStoppedError } from "../lease-stopped.js";

const WATCH_EVERY: Milliseconds = seconds(10);
/** The next look after one a store did not answer. */
const RETRY_EVERY: Milliseconds = seconds(5);

/** How long a child works on while its tree cannot be read (#1892): as long as a holder trusts a lease nobody confirms. */
const UNREAD_AT_MOST: Milliseconds = waitOf(EXECUTION_LEASE - LEASE_SAFETY_MARGIN);

/** What the watch of a running child reads. */
export interface ChildWatchParts {
  readonly clock: Clock;
  readonly queue: Pick<ChildExecutionQueueRepository, "findByTenantIdAndExecutionId">;
  readonly trees: ExecutionTreeRepository;
  /** The root's record: the one place that says its tree ended before anything of it is removed. */
  readonly records: Pick<ExecutionRecordRepository, "findByTenantIdAndRunId">;
  readonly leases?: Pick<ExecutionLeases, "pauseOf"> | undefined;
}

/** Why a child stops: its tree's stop (nothing undone), else its tree's cancel or end. */
const interruptedChildOf = (request: InterruptRequest | undefined): ExecutionCancelledError =>
  request?.kind === InterruptKind.Stop
    ? new ExecutionStoppedError({ message: "the child's tree was stopped" })
    : new ExecutionCancelledError({ message: "the child's tree was cancelled or ended" });

/** The child's root ended and its row is still there: whoever was to remove the tree's children died first (#1892). */
class EndedRootError extends ExecutionCancelledError {
  override name = "EndedRootError";
}

/**
 * Whether a child was stopped because its root ended with its row still there. Its row is left `Running` then, never completed:
 * the recovery sweep finds what is left of an ended tree by its open children.
 */
export const isLeftToSweep = ({ reason }: AbortSignal): boolean => reason instanceof EndedRootError;

const endedRootError = (): EndedRootError =>
  new EndedRootError({ message: "the child's root execution has ended" });

/** The child is handed over, not ended (#1892): its row stays `Running`, for a worker that can read its tree. */
function unreadTreeError(row: QueuedChildExecution): ExecutionLeaseLostError {
  const error = new ExecutionLeaseLostError({ rootExecutionId: row.executionId });
  error.message = `the tree of the child execution ${row.executionId} could not be read for as long as a lease lasts, so nothing says that it still wants the child: this instance stops, the next take of the child's lease continues it`;
  return error;
}

/** What one read answered; `undefined` when the store did not. */
type Answer<T> = { readonly value: T } | undefined;

/** Asks inside an async function: a store that throws at once (a busy SQLite file) did not answer either. */
const answerOf = async <T>(read: () => Promise<T>): Promise<Answer<T>> => {
  try {
    return { value: await read() };
  } catch {
    return undefined;
  }
};

/** One look at the child's tree. */
interface TreeLook {
  /** Its row is gone: its tree was cancelled or ended, and cleaned up. */
  readonly isGone: boolean;
  /** Its root's record ended. */
  readonly isRootEnded: boolean;
  readonly request: InterruptRequest | undefined;
  /** Whose undo is under way, if any (#1850): the tree's, which the root does, or the child's own, given up by its parent. */
  readonly unwinding: UnwindingAbove | undefined;
  readonly marks: Awaited<ReturnType<ExecutionLeases["pauseOf"]>> | undefined;
  /** Whether every store answered: nothing that could stop the child is unknown. */
  readonly isWhole: boolean;
}

/** Whether the root's record says that its tree is over: neither a record that was not read nor none does. */
const isEndedRoot = (root: Answer<{ readonly status: string } | undefined>): boolean =>
  root?.value !== undefined && isEndedStatus(root.value.status);

/**
 * Reads the child's row, its root's record, its tree's request, the undo under way above it and its tree's pause. The root's
 * record is terminal before anything of an ended tree is removed (`forgetTree`), so an instance that died in that clean-up leaves a `Running` row and
 * no request, and only the record says that the tree is over (#1892). A paused root is not over, nor is one with no record
 * here. What a store does not answer is unknown, never a reason to stop at this look.
 */
async function lookAt(parts: ChildWatchParts, row: QueuedChildExecution): Promise<TreeLook> {
  const { tenantId, executionId, rootExecutionId } = row;
  const tree: ExecutionTree = { tenantId, rootExecutionId };
  const [found, root, request, unwinding, marks] = await Promise.all([
    answerOf(() => parts.queue.findByTenantIdAndExecutionId(tenantId, executionId)),
    answerOf(() => parts.records.findByTenantIdAndRunId(tenantId, rootExecutionId)),
    answerOf(() => interruptStrictOf(parts.trees, tree)),
    answerOf(() => unwindingAbove(parts.trees, tree, executionId)),
    answerOf(async () => parts.leases?.pauseOf(tree)),
  ]);
  return {
    isGone: found !== undefined && found.value === undefined,
    isRootEnded: isEndedRoot(root),
    request: request?.value,
    unwinding: unwinding?.value,
    marks: marks?.value,
    isWhole: [found, root, request, unwinding, marks].every((answer) => answer !== undefined),
  };
}

/** `read` within `left`; `undefined` when a store holds it longer. */
async function within<T>(
  clock: Clock,
  read: Promise<T>,
  left: Milliseconds,
  stopped: AbortSignal,
): Promise<T | undefined> {
  const answered = new AbortController();
  const bound = AbortSignal.any([answered.signal, stopped]);
  try {
    return await Promise.race([read, clock.sleep(left, bound).then(() => undefined)]);
  } finally {
    answered.abort();
  }
}

/** What a child under watch is stopped with. */
interface ChildStop {
  readonly stop: AbortController;
  readonly lease: Pick<HeldExecutionLease, "stopAfterStep"> | undefined;
}

/**
 * The child's tree is paused from outside (#1341c), read from the root's lease row — the database is
 * the authority (D6): `Immediate` aborts the child at once (`true`: the watch is over), `AfterStep`
 * lets its step in flight finish and starts none. `false` when the tree is not paused or the store
 * did not answer (asked again at the next look: a read that fails never parks a child).
 */
function parkedByTree(marks: TreeLook["marks"], { stop, lease }: ChildStop): boolean {
  if (marks?.hold === undefined && marks?.pause === undefined) return false;
  const parked = new ExecutionPausedError({ message: "the child's tree was paused" });
  // the framework's hold (#1458, #1763) freezes the whole tree at once, also beside an operator's `AfterStep` pause
  const isAtOnce = marks.hold !== undefined || marks.pause?.mode === InterruptMode.Immediate;
  if (isAtOnce || lease === undefined) {
    stop.abort(parked);
    return true;
  }
  lease.stopAfterStep(parked);
  return false;
}

/** The child's tree wants no more of it: cancelled, told to stop, undone or gone; `true` when the watch is over. */
function interruptedBy({ isGone, request, unwinding }: TreeLook, child: ChildStop): boolean {
  const error = interruptedChildOf(request);
  // an `AfterStep` stop (#1341b): the step in flight finishes, none starts; an escalation or the tree's end aborts
  if (!isGone && request?.mode === InterruptMode.AfterStep && child.lease !== undefined) {
    child.lease.stopAfterStep(error);
    return false;
  }
  // given up, its tree goes on (#1850): a child of its own on another instance is undone here
  if (request === undefined && unwinding === "child") giveUp(child.stop, error);
  else child.stop.abort(error);
  return true;
}

/** Acts on what a look found; `true` when the child is stopped and the watch over. */
function stoppedBy(look: TreeLook, child: ChildStop): boolean {
  if (look.isRootEnded && !look.isGone) {
    child.stop.abort(endedRootError());
    return true;
  }
  const isWanted = !look.isGone && look.request === undefined && look.unwinding === undefined;
  return isWanted ? parkedByTree(look.marks, child) : interruptedBy(look, child);
}

/** A wake-up this much later than asked for: the process was frozen, the store was not. */
const FROZEN_BY: Milliseconds = seconds(1);

/** How long a child is trusted without a whole look, and when the next look is due. */
class LookTrust {
  #readAt: number;
  #next = WATCH_EVERY;

  constructor(private readonly clock: Clock) {
    this.#readAt = clock.monotonicNow();
  }

  #left(): number {
    return this.#readAt + UNREAD_AT_MOST - this.clock.monotonicNow();
  }

  /**
   * Waits for the next look; how long it may take. An instance that was frozen past the trust asked no store meanwhile, so it
   * gets one look before it gives the child up.
   */
  async nextLook(signal: AbortSignal): Promise<Milliseconds> {
    const wait = waitOf(Math.min(this.#next, this.#left()));
    const due = this.clock.monotonicNow() + wait;
    await this.clock.sleep(wait, signal);
    const wasFrozen = this.clock.monotonicNow() - due >= FROZEN_BY;
    return waitOf(wasFrozen ? Math.max(this.#left(), RETRY_EVERY) : this.#left());
  }

  /** What the look said: only a whole one, as of when it was sent, is trusted. */
  looked(isWhole: boolean, sentAt: number): void {
    this.#next = isWhole ? WATCH_EVERY : RETRY_EVERY;
    if (isWhole) this.#readAt = sentAt;
  }

  isOver(): boolean {
    return this.#left() <= 0;
  }
}

/** Read again after a wait: the child may have ended meanwhile. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

/**
 * Every 10 s while the child runs: its tree cancelled or ended, or its parent giving it up (#1850), stops it, its tree paused from
 * outside (#1341c) parks it — `Immediate` aborts its step at once, `AfterStep` lets the step in
 * flight finish and starts none. A parked child leaves its row `Running` and its lease released:
 * the parent, once unpaused, waits for it again and a live worker takes it from its last checkpoint.
 * A look a store does not answer changes nothing by itself; once no look was whole for as long as a
 * lease is trusted, the child is handed over (#1892): it never works on for a tree nobody can read.
 */
export async function watchRunningChild(
  parts: ChildWatchParts,
  row: QueuedChildExecution,
  stop: AbortController,
  lease?: Pick<HeldExecutionLease, "stopAfterStep">,
): Promise<void> {
  const { clock } = parts;
  const { signal } = stop;
  const trust = new LookTrust(clock);
  while (!signal.aborted) {
    const time = await trust.nextLook(signal);
    if (isAborted(signal)) return;
    const sentAt = clock.monotonicNow();
    const look = await within(clock, lookAt(parts, row), time, signal);
    if (isAborted(signal)) return;
    if (look !== undefined && stoppedBy(look, { stop, lease })) return;
    trust.looked(look?.isWhole === true, sentAt);
    if (trust.isOver()) stop.abort(unreadTreeError(row));
  }
}

/**
 * Whether the child's root ended (#1892): such a child is not put back in the queue. It would be claimed, stopped before its first
 * step and put back again at once, until the sweep removes it. A record that is not read says no: the claim asks again.
 */
export const isRootOver = async (
  { records }: Pick<ChildWatchParts, "records">,
  { tenantId, rootExecutionId }: QueuedChildExecution,
): Promise<boolean> =>
  isEndedRoot(await answerOf(() => records.findByTenantIdAndRunId(tenantId, rootExecutionId)));

/**
 * Stops a child just claimed whose root ended while it was queued (#1892), before its first step: the watch's first look comes
 * 10 s later, and a model call would be paid by then. A record that is not read in time stops nothing: the watch goes on from
 * the claim. `signal` ends the wait: the instance stops, or the lease is lost.
 */
export async function stopIfRootEnded(
  parts: Pick<ChildWatchParts, "clock" | "records">,
  { tenantId, rootExecutionId }: QueuedChildExecution,
  stop: AbortController,
  signal: AbortSignal = stop.signal,
): Promise<void> {
  const read = answerOf(() => parts.records.findByTenantIdAndRunId(tenantId, rootExecutionId));
  const root = await within(parts.clock, read, RETRY_EVERY, signal);
  if (isEndedRoot(root)) stop.abort(endedRootError());
}
