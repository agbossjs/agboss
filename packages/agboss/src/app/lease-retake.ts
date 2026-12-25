import { LeaseTakeoverReason } from "../infrastructure/execution-audit-log.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../infrastructure/execution-lease.repository.js";
import type { ExecutionTree } from "../infrastructure/execution-tree.repository.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import type { Abandonment } from "./lease-abandon.js";
import type { LeaseTake, LeaseTaking } from "./execution-leases.js";
import { reportTake } from "./take-report.js";
import { acquiredUnlessErased } from "./lease-erased.js";
import { EXECUTION_LEASE, sentAtOf, type SentAt } from "./lease-fence.js";
import { lossNoted } from "./loss-noted.js";
import { heldAtRelease, ExecutionLeaseLostError } from "./lease-lost.js";
import { leaseReleases } from "./lease-releases.js";
import type { LeaseAttempts, LeaseTurns } from "./lease-yields.js";
import type { WaitingMark } from "./waiting-mark.js";

/**
 * Releases `old` and immediately acquires a new lease token for `tree` (#1852, N1).
 * Returns `{ next, sentAt }` on success, or `undefined` if another instance took it (calling
 * `onLost`). Throws `ExecutionError.Erased` if the tree was erased.
 */
export async function swapLeaseAboveFence(
  repository: ExecutionLeaseRepository,
  taking: LeaseTaking,
  tree: ExecutionTree,
  clock: Clock,
  old: ExecutionLease,
  take: LeaseTake | undefined,
  onLost: (reason: unknown) => void,
): Promise<{ readonly next: ExecutionLease; readonly sentAt: SentAt } | undefined> {
  const sentAt = sentAtOf(clock);
  let next: ExecutionLease | undefined;
  // a release that fails leaves the token's fate unknown: the pass must not go on under it either
  try {
    await repository.release(old);
    leaseReleases.notify(treeKeyOf(tree.tenantId, tree.rootExecutionId));
    next = await acquiredUnlessErased(repository, tree, EXECUTION_LEASE);
  } catch (error) {
    onLost(error);
    throw error;
  }
  const notedTake: LeaseTake =
    take === undefined ? { reason: LeaseTakeoverReason.Reclaimed } : { ...take, isReading: false };
  if (next === undefined || (await lossNoted(taking, tree, next, notedTake)) === undefined) {
    onLost(new ExecutionLeaseLostError({ rootExecutionId: tree.rootExecutionId }));
    return undefined;
  }
  return { next, sentAt };
}

export interface RetakeTargets {
  readonly repository: ExecutionLeaseRepository;
  readonly taking: LeaseTaking;
  readonly tree: ExecutionTree;
  readonly clock: Clock;
  readonly take: LeaseTake | undefined;
  readonly old: ExecutionLease;
  readonly onLost: (reason: unknown) => void;
  readonly onApplied: (next: ExecutionLease, sentAt: SentAt) => void;
  readonly report: (next: ExecutionLease) => Promise<void>;
}

/** Coordinates the swap, in-place application, and audit report for `HeldLease.retakeAboveFence`. */
export async function retakeLeaseInPlace(targets: RetakeTargets): Promise<boolean> {
  const swapped = await swapLeaseAboveFence(
    targets.repository,
    targets.taking,
    targets.tree,
    targets.clock,
    targets.old,
    targets.take,
    targets.onLost,
  );
  if (swapped === undefined) return false;
  targets.onApplied(swapped.next, swapped.sentAt);
  await targets.report(swapped.next);
  return true;
}

/** Releases `old` (or retires it) and notifies waiters; used by `HeldLease.release`. */
export async function releaseLeaseInStore(
  repository: ExecutionLeaseRepository,
  tree: ExecutionTree,
  held: ExecutionLease | undefined,
  isOurs: boolean,
  isRetired: boolean,
  heldAt: (current: ExecutionLease | undefined) => ExecutionLease,
): Promise<void> {
  if (isOurs) {
    const target = heldAt(held);
    await (isRetired ? repository.retire(target) : repository.release(target));
  }
  leaseReleases.notify(treeKeyOf(tree.tenantId, tree.rootExecutionId));
}

export interface HeldRetakeState {
  readonly repository: ExecutionLeaseRepository;
  readonly taking: LeaseTaking;
  readonly tree: ExecutionTree;
  readonly clock: Clock;
  readonly take: LeaseTake | undefined;
  readonly turns: LeaseTurns;
  readonly lost: AbortController;
  readonly stopped: AbortController;
  readonly forgetHolder: () => void;
  readonly current: () => ExecutionLease | undefined;
  readonly clearCurrent: () => void;
  readonly onApplied: (next: ExecutionLease, sentAt: SentAt, notify?: boolean) => void;
}

/** Runs `HeldLease.retakeAboveFence` under the lease's turn lock and applies the new token. */
export async function retakeHeldLease(state: HeldRetakeState): Promise<boolean> {
  state.lost.signal.throwIfAborted();
  if (state.stopped.signal.aborted)
    throw new ExecutionLeaseLostError({ rootExecutionId: state.tree.rootExecutionId });
  return state.turns.run(async () => {
    const old = state.current();
    if (old === undefined)
      throw new ExecutionLeaseLostError({ rootExecutionId: state.tree.rootExecutionId });
    state.forgetHolder();
    state.clearCurrent();
    return retakeLeaseInPlace({
      repository: state.repository,
      taking: state.taking,
      tree: state.tree,
      clock: state.clock,
      take: state.take,
      old,
      onLost: (reason) => {
        state.lost.abort(reason);
      },
      onApplied: (next, sentAt) => {
        state.onApplied(next, sentAt, true);
      },
      report: (next) => reportTake(state.taking.events, next, state.take),
    });
  });
}

export interface HeldReleaseState {
  readonly taking: LeaseTaking;
  readonly tree: ExecutionTree;
  readonly attempts: LeaseAttempts;
  readonly abandonment: Abandonment;
  readonly waiting: WaitingMark;
  readonly lost: AbortController;
  readonly stopped: AbortController;
  readonly reportsSettled: () => Promise<void>;
  readonly leaving: Promise<void> | undefined;
  readonly forgetHolder: () => void;
  readonly clearYielded: () => void;
  readonly current: () => ExecutionLease | undefined;
  readonly clearCurrent: () => void;
}

/** Runs `HeldLease.release`: waits for attempts/reports, marks stopped, and releases in store. */
export async function releaseHeldLease(state: HeldReleaseState, isRetired: boolean): Promise<void> {
  const isSettled = await state.attempts.settled(state.lost.signal, state.taking.stopping);
  await Promise.all([state.reportsSettled(), state.leaving]);
  const told = {
    executionId: state.tree.rootExecutionId,
    tenantId: state.tree.tenantId,
    token: state.current()?.token,
  };
  if (state.abandonment.told(state.taking.events?.log, told) || state.stopped.signal.aborted)
    return;
  state.stopped.abort();
  state.forgetHolder();
  state.clearYielded();
  const isOurs = isSettled && !state.lost.signal.aborted;
  await state.waiting.close(isOurs);
  const prev = state.current();
  if (isOurs) state.clearCurrent();
  await releaseLeaseInStore(
    state.taking.repository,
    state.tree,
    prev,
    isOurs,
    isRetired,
    heldAtRelease,
  );
}
