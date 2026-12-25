import { releasedWith } from "./lease-guard.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import { continueUnpaused } from "./unpause-continue.js";
import { readingGraphOf } from "../run/run-budgets.js";
import { hasTreeCutShort } from "../flow/runtime/answered-interrupts.js";
import { StatusTrigger, ThreadStatus, type NewStatusTransition } from "../turns/index.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record.repository.js";
import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import { isAtBusinessPause } from "./answered-wake.js";
import { currentOutputOf } from "./current-output.js";
import { leftOutputOf } from "./left-tree.js";
import { rootRecordOf } from "./ended-tree.js";
import { rootTakeOf, type HeldExecutionLease } from "./execution-leases.js";
import { treeOf } from "./tree-ends.js";
import { restedPassOf } from "./tree-expiry.js";
import type { PlannedPass, TreeCall, TreeMoveParts, TreeState } from "./tree-move-types.js";
import type { RootAdmission } from "./root-admission.js";
import { heldOutputOf } from "./framework-hold.js";
import type { FrameworkHold } from "../infrastructure/execution-hold.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { ResumeReason } from "../core/observability.js";
import { inPassOf } from "../flow/runtime/outside-step.js";
import { executionEventAt } from "./run-events.js";
import type { TreeResume } from "../run/resume-map.js";

/**
 * The move of `app.unpause` (#1341c): the tree's lease first — a holder that is still parking (the
 * pause is `Pausing`) finishes its park and gives it up, so the mark is cleared only by the one who
 * holds the tree and a pass never parks over a lift — then, under it, what ends a tree at any take (a
 * cancel or stop request beats an unpause), then the lift. A tree parked at a step boundary
 * continues from its checkpoint (`ResumeReason.Unpaused`); one that rests at a business pause
 * (`dual_paused`) only has the operator's freeze lifted, and takes what waited for it — an answer a
 * channel decided, a deadline that passed — through the rest's own passes. The order is the safe
 * one: the record goes `running` first, the mark is cleared next; a crash between leaves a `running`
 * record with the mark still set, which recovery's take reads as frozen and parks again — never a
 * tree running with the freeze half lifted. A build that may not continue the tree is refused under the lease, before the lift, as a
 * recovery is (`ExecutionError.IncompatibleResume`), and one that continues it is written on it.
 */

/** Tells the observers of a lift with the operator's reason, under the tree's lease (#1894). */
export async function toldUnpaused(
  deps: TreeMoveParts["deps"],
  state: TreeState,
  unpauseReason: string | undefined,
): Promise<void> {
  const told = {
    ...executionEventAt(state, deps),
    reason: ResumeReason.Unpaused,
    decision: undefined,
    actor: undefined,
    ...(unpauseReason === undefined ? {} : { unpauseReason }),
  };
  await inPassOf(treeOf(state), () => deps.observer.onExecutionResume(told));
}

/** What the move needs of the mover that holds the tree (`tree-moves.ts`). */
export interface UnpauseHooks {
  /** Whether this instance may move the tree (#1665): one pinned elsewhere has its freeze lifted only. */
  readonly movesHere: () => Promise<boolean>;
  /** A cancel or stop request or an undo under way ends the tree at the take (the lease released). */
  readonly endedAtTake: (
    state: TreeState,
    lease: HeldExecutionLease,
  ) => Promise<ExecutionOutput | Error | undefined>;
  /** `onExecutionResume`, with the operator's reason when `reason` is `Unpaused`. */
  readonly announce: (
    reason: ResumeReason,
    resume: TreeResume | undefined,
    state: TreeState,
    unpauseReason?: string,
  ) => Promise<void>;
  /** The drain under the held lease: it releases the lease. */
  readonly drained: (
    state: TreeState,
    lease: HeldExecutionLease,
    first: PlannedPass,
  ) => Promise<ExecutionOutput>;
}

/** Who lifts the pause and why. */
export interface UnpauseCommand {
  readonly ownerId?: string | undefined;
  readonly reason?: string | undefined;
}

const ENDED: readonly string[] = [
  ExecutionRecordStatus.Answered,
  ExecutionRecordStatus.Failed,
  ExecutionRecordStatus.Guarded,
  ExecutionRecordStatus.Stopped,
  ExecutionRecordStatus.Cancelled,
];

/** The history row of the lift (#1341d): the thread is `Running` again, or `Paused` at its business pause. */
export const liftOf = (
  state: TreeState,
  toStatus: ThreadStatus,
  command: UnpauseCommand,
): NewStatusTransition => ({
  tenantId: state.tenantId,
  threadId: state.threadId,
  toStatus,
  trigger: StatusTrigger.Unpause,
  ...(command.ownerId === undefined ? {} : { actor: command.ownerId }),
  ...(command.reason === undefined ? {} : { reason: command.reason }),
});

/** The record of a tree that may still be unpaused; `ExecutionError.AlreadyTerminal` for one that ended. */
async function openRecordOf(
  deps: TreeMoveParts["deps"],
  state: TreeState,
): Promise<NonNullable<Awaited<ReturnType<typeof rootRecordOf>>>> {
  const record = await rootRecordOf(deps, state);
  if (record !== undefined && !ENDED.includes(record.status)) return record;
  throw new ExecutionError.AlreadyTerminal({
    message: `thread "${state.threadId}" has ended: it cannot be unpaused`,
  });
}

/** Lifts the freeze of `state`'s tree; its output (a continued pass's, or the rest it stays at). */
export async function unpausedMove(
  parts: TreeMoveParts,
  hooks: UnpauseHooks,
  state: TreeState,
  call: TreeCall,
  command: UnpauseCommand,
): Promise<ExecutionOutput> {
  const { deps, leases } = parts;
  const lease = await leases.hold(
    treeOf(state),
    call.signal,
    rootTakeOf(deps.pause, state, LeaseTakeoverReason.Resumed),
  );
  try {
    const ended = await hooks.endedAtTake(state, lease);
    if (ended instanceof Error) throw ended;
    if (ended !== undefined) return ended;
    const record = await openRecordOf(deps, state);
    // another unpause lifted it while this one waited for the lease; two slots (#1458): the operator's pause is
    // lifted, the framework's hold is not — the tree stays frozen
    const hold = await assertPausedFromOutside(leases, state);
    if (hold !== undefined) return await liftedUnderHold(parts, { state, command, lease, hold });
    // a build that may not continue the tree lifts nothing (#1614) when it would move the tree here (#1665)
    return await unpausedAfterHold(parts, hooks, { state, call, command, lease, record });
  } catch (error) {
    return releasedWith(lease, error);
  }
}

async function unpausedAfterHold(
  parts: TreeMoveParts,
  hooks: UnpauseHooks,
  at: {
    readonly state: TreeState;
    readonly call: TreeCall;
    readonly command: UnpauseCommand;
    readonly lease: HeldExecutionLease;
    readonly record: Awaited<ReturnType<typeof openRecordOf>>;
  },
): Promise<ExecutionOutput> {
  const { deps } = parts;
  const { state, call, command, lease, record } = at;
  const isHere = await hooks.movesHere();
  const admission = isHere ? parts.admissionOf?.({ ...record, ...state }) : undefined;
  await admission?.check();
  // from the tree's open pauses: a park after a resume leaves the earlier rest's paused run behind
  if ((await isAtBusinessPause(deps, state)) && !(await wasAtWork(deps, state)))
    return await liftedAtRest(parts, hooks, { state, call, command, lease, admission, isHere });
  await admission?.under(lease);
  return await continueUnpaused(parts, hooks, { state, call, command, lease, record, isHere });
}

/** A tree whose freeze is lifted and that an instance of its own goes on with. */
export async function leftUnpaused(
  parts: TreeMoveParts,
  state: TreeState,
  lease: HeldExecutionLease,
): Promise<ExecutionOutput> {
  await lease.release();
  return leftOutputOf(parts, state);
}

/**
 * Whether the pause met a tree at work beside an open question: one of its branches was cut short, which no answer continues. It is
 * parked, not at rest, however long the other branch waits.
 */
const wasAtWork = (deps: TreeMoveParts["deps"], state: TreeState): Promise<boolean> =>
  hasTreeCutShort(readingGraphOf(deps), state);

/** The tree still carries an operator's pause (`PauseError.NotPaused` when another unpause lifted it); the hold beside it, if any. */
async function assertPausedFromOutside(
  leases: Pick<TreeMoveParts["leases"], "pauseOf">,
  state: TreeState,
): Promise<FrameworkHold | undefined> {
  const marks = await leases.pauseOf(treeOf(state));
  if (marks.pause !== undefined) return marks.hold;
  throw new PauseError.NotPaused({
    message: `thread "${state.threadId}" is not paused from outside`,
  });
}

/**
 * The operator's pause lifted on a tree the framework holds too (#1458): only the pause slot is cleared, the lease
 * is released and the tree rests, its output saying it is held — a business rest with its pending pauses, a tree
 * parked at a step boundary from its checkpoint.
 */
async function liftedUnderHold(
  parts: TreeMoveParts,
  at: {
    readonly state: TreeState;
    readonly command: UnpauseCommand;
    readonly lease: HeldExecutionLease;
    readonly hold: Pick<FrameworkHold, "reason">;
  },
): Promise<ExecutionOutput> {
  const { state, command, lease, hold } = at;
  const { deps, leases, paused } = parts;
  await leases.unpause(treeOf(state), liftOf(state, ThreadStatus.Held, command));
  await lease.release();
  if (!(await isAtBusinessPause(deps, state))) return heldOutputOf(deps, state, hold);
  const output = await currentOutputOf(deps, paused, state);
  return output.status === ExecutionStatus.Paused
    ? { ...output, isHeld: true, holdReason: hold.reason }
    : output;
}

/**
 * A tree frozen while it rests at a business pause: the freeze is lifted, the rest keeps what it
 * waits for. An answer recorded and not taken, or a deadline that passed meanwhile, has its pass now
 * (the rest's own: `restedPassOf`); otherwise the tree stays paused and its output says so.
 */
async function liftedAtRest(
  parts: TreeMoveParts,
  hooks: UnpauseHooks,
  at: {
    readonly state: TreeState;
    readonly call: TreeCall;
    readonly command: UnpauseCommand;
    readonly lease: HeldExecutionLease;
    readonly admission: RootAdmission | undefined;
    readonly isHere: boolean;
  },
): Promise<ExecutionOutput> {
  const { state, call, command, lease, admission, isHere } = at;
  const { deps, leases, paused } = parts;
  await leases.unpause(treeOf(state), liftOf(state, ThreadStatus.Paused, command));
  if (!isHere) return leftUnpaused(parts, state, lease);
  const next = await restedPassOf(parts, state, call, { passed: new Set(), tried: new Set() });
  if (next === undefined) {
    await lease.release();
    return currentOutputOf(deps, paused, state);
  }
  await admission?.under(lease);
  await hooks.announce(next.reason, next.planned.resume, state);
  return hooks.drained(state, lease, next.planned);
}
