import { timeoutOn, timeoutError, systemClock, type Clock } from "../../infrastructure/clock.js";
import type { ExecutionTree } from "../../infrastructure/execution-tree.repository.js";
import type { Milliseconds } from "../../units/index.js";
import type { StepEntries, StepEntry } from "./step-entries.js";

/** Shared timer start for `onInterrupted` cleanups across `PassWait` and `cleanupsRan` (#1341b, #1852). */
export interface SharedCleanupBound {
  startedAt?: number | undefined;
}

/** The `onInterrupted` cleanups one wait is for, and how long it lasts. */
export interface CleanupWait {
  readonly tree: ExecutionTree;
  readonly stepEntries?: StepEntries | undefined;
  /** `executionLimits.shutdownTimeout`; absent outside an application: nothing is waited for. */
  readonly timeout?: Milliseconds | undefined;
  readonly clock?: Clock | undefined;
  /** Shared start timestamp so `PassWait` and `cleanupsRan` never wait sequentially. */
  readonly bound?: SharedCleanupBound | undefined;
  /** Aborted once waiting must end at once: the lease is lost, the instance's stop gave up. */
  readonly lost?: AbortSignal | undefined;
  /** Which of the tree's frames; all of them when absent. */
  readonly matches?: (entry: StepEntry) => boolean;
}

function remainingWaitOf(
  clock: Clock,
  timeout: Milliseconds,
  shared?: SharedCleanupBound,
): Milliseconds | undefined {
  const now = clock.monotonicNow();
  const elapsed = shared?.startedAt === undefined ? 0 : Math.max(0, now - shared.startedAt);
  const remaining = Math.max(0, timeout - elapsed);
  if (remaining <= 0) return undefined;
  if (shared !== undefined) shared.startedAt ??= now;
  return remaining as Milliseconds;
}

const canWait = (
  wait: CleanupWait,
): wait is CleanupWait & { readonly stepEntries: StepEntries; readonly timeout: Milliseconds } =>
  wait.stepEntries !== undefined && wait.timeout !== undefined && wait.lost?.aborted !== true;

/**
 * Resolves once the tree's interrupted frames with an `onInterrupted` cleanup closed (#1341b) — their
 * cleanups ended —, when `timeout` passed (counting from `bound.startedAt` if shared) or when `lost`
 * aborts. A step that is not interrupted is never waited for. What a cleanup that did not end is
 * reported by is its frame.
 */
export async function cleanupsRan(wait: CleanupWait): Promise<void> {
  if (!canWait(wait)) return;
  const { tree, stepEntries, timeout, lost, matches } = wait;
  const held = stepEntries.cleanups;
  const isWaitedFor = (entry: StepEntry): boolean =>
    entry.signal?.aborted === true && (matches?.(entry) ?? true);
  if (!held.openOf(tree).some(isWaitedFor)) return;
  const clock = wait.clock ?? systemClock;
  const remaining = remainingWaitOf(clock, timeout, wait.bound);
  if (remaining === undefined) return;
  const bound = timeoutOn(clock, remaining, timeoutError);
  const until = lost === undefined ? bound.signal : AbortSignal.any([bound.signal, lost]);
  try {
    await held.closedWhere(tree, isWaitedFor, until);
  } finally {
    bound.release();
  }
}
