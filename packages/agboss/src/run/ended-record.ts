import { ExecutionLeaseLostError } from "../app/lease-lost.js";
import { reasonOfError } from "../app/interrupt-requests.js";
import { AGBossError } from "../core/errors.js";
import type { UsageRecord } from "../finops/usage.js";
import type { FrameLease } from "../flow/context/frame-lease.js";
import {
  RecordEnd,
  type FinishingLease,
  type StatusContext,
  type TurnOutcome,
  type TurnStore,
} from "../turns/index.js";
import { failedOutcome } from "./execute.js";

/**
 * The end of a run's record, written by the holder of its tree only (#1850). A holder that stalled past its lease must neither
 * end a tree that another instance moves nor replace the end that one wrote, whatever the end is: a finish, a failure, a cancel.
 */

/** A run whose record is to be ended. */
export interface EndingRun {
  readonly runId: string;
  readonly turnId: string;
}

/** The holder that ends a run without a finish. */
interface Ending {
  readonly turns: Pick<TurnStore, "completeUnderLease">;
  readonly lease?: FrameLease | undefined;
}

/** The errors of passes whose record had ended before they could end it. */
const overBefore = new WeakSet<Error>();

/** Whether `error` is of a pass whose record had ended already: its tree is over, and only what is left of it is to be removed. */
export const isRecordOver = (error: unknown): boolean =>
  error instanceof Error && overBefore.has(error);

const handOverOf = (runId: string, why: string): ExecutionLeaseLostError =>
  new ExecutionLeaseLostError({
    rootExecutionId: runId,
    cause: new AGBossError(`${why}: this instance does not record how execution ${runId} ended`),
  });

/** What a holder that lost the tree stops with: it hands over and removes nothing. */
export const treeLostError = (runId: string): ExecutionLeaseLostError =>
  handOverOf(runId, "another instance took the lease");

/**
 * `write` under the root's lease as this instance holds it now, which the store compares in the write itself. A yielded lease
 * is taken back first and kept for the write: a write that named no lease would be compared with none. None for a run under no
 * lease of its own.
 */
export async function underFinishingLease<T>(
  lease: FrameLease | undefined,
  runId: string,
  write: (lease: FinishingLease | undefined) => Promise<T>,
): Promise<T> {
  if (lease?.leaseExecutionId !== runId) return write(undefined);
  // not a step a stop refuses: this write is how the run ends
  const leave = await lease.enterStep({ isUndo: true });
  try {
    const { token, holderInstanceId } = lease;
    if (token === undefined) throw treeLostError(runId);
    return await write({ token, ...(holderInstanceId === undefined ? {} : { holderInstanceId }) });
  } finally {
    leave();
  }
}

/** Records how a run ended without a finish, and says what became of that. */
export const writtenEnd = (
  { turns, lease }: Ending,
  { runId, turnId }: EndingRun,
  outcome: TurnOutcome,
  context?: StatusContext,
): Promise<RecordEnd> =>
  underFinishingLease(lease, runId, (own) =>
    turns.completeUnderLease(turnId, outcome, context, own),
  );

/**
 * The same for a pass that ended with `error`: one that is refused hands over, its error is nobody's outcome. An end is written
 * once (#1850), so this write brings the operator's reason of a cancel or a stop to the thread's history (#1341d).
 */
export async function recordEnd(
  ending: Ending,
  run: EndingRun,
  { error, spent }: { readonly error: unknown; readonly spent: readonly UsageRecord[] },
): Promise<void> {
  const reason = reasonOfError(error);
  const context = reason === undefined ? undefined : { reason };
  const end = await writtenEnd(ending, run, failedOutcome(error, spent), context);
  if (end === RecordEnd.Written) return;
  if (end === RecordEnd.LeaseLost) throw treeLostError(run.runId);
  const over = handOverOf(run.runId, "its record had ended already");
  overBefore.add(over);
  throw over;
}
