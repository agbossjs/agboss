import { handedOverOf } from "../../app/handed-over.js";
import { isPause } from "../../app/lease-stopped.js";
import { isStop } from "../../app/interrupt-requests.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import { lazyLoad } from "../../infrastructure/clock.js";
import { isGraphInterrupt } from "../../langchain-adapter/graph.js";
import { executionScopeOf } from "./carried-scope.js";
import { takeSpend } from "./carried-spend.js";
import type { ChildParent } from "./child-failure.js";
import type { ChildIdentityRecord } from "./child-records.js";
import { canHoldEntries } from "./compensation/held-entries.js";
import { undrained } from "./drained.js";
import { givenUpEnd, wasGivenUp } from "./given-up.js";
import { failureBeforePauseIn } from "./run-failure.js";

/**
 * A child execution met by its tree's pause (#1341c): it did not end. Nothing of it is undone,
 * claimed, recorded or announced — a failure claimed in the tree's store is repeated by every later
 * pass (#596), so a pause claimed there would end the tree as cancelled at `app.unpause`. The pause
 * rises as it is, the tree parks, and the unpaused parent's step goes on with the child from the
 * child's own checkpoint.
 */

/**
 * What a child that threw `thrown` met. A pause that refused its next step while its launch (a failed
 * sibling, a decided quorum), a cancel or a stop had aborted it already is that abort: it ends the
 * child, whose entries are undone as for any abort.
 */
export function childEndCauseOf(thrown: unknown, signal: AbortSignal): unknown {
  const error = undrained(thrown);
  const isOutranked = signal.aborted && !isPause(signal.reason) && isPause(error);
  if (!isOutranked) return error;
  return signal.reason instanceof ExecutionCancelledError
    ? signal.reason
    : new ExecutionCancelledError({ message: "the child execution was cancelled by its launch" });
}

/** The pause the child stopped for: it refused the child's next step, or (`Immediate`) aborted the run. */
function pauseOf(error: unknown, signal: AbortSignal): Error | undefined {
  if (isGraphInterrupt(error) || handedOverOf(error, signal) !== undefined) return undefined;
  // the pause the run was refused by comes before the one it was aborted by
  const candidates: readonly unknown[] = signal.aborted ? [error, signal.reason] : [error];
  // Stryker disable next-line MethodExpression: equivalent: errorChainOf ignores non-Error values, so isPause always returns false for them
  return candidates.filter((met) => met instanceof Error).find(isPause);
}

/**
 * A step of the child had failed before the pause aborted its run (#1700): the unpaused tree never
 * runs it again. The failure is marked as an undo under way (#340 PR 4), which the next pass finishes
 * and raises to the parent's step.
 */
async function writeUnwindingMark(
  parent: ChildParent,
  identity: ChildIdentityRecord,
  error: unknown,
): Promise<void> {
  const trees = parent.deps.compensation?.trees;
  if (trees === undefined) return;
  const { childUnwindingKeyOf, markUnwinding, unwindingMarkOf } = await lazyLoad(
    import("./compensation/unwinding-marks.js"),
  );
  const { tenantId } = parent.frame.execution.tenant;
  const tree = { tenantId, rootExecutionId: identity.rootExecutionId };
  const key = childUnwindingKeyOf(identity.executionId);
  await markUnwinding({ trees, tree, key }, unwindingMarkOf(error));
}

async function markFailedBefore(parent: ChildParent, identity: ChildIdentityRecord): Promise<void> {
  const failure = failureBeforePauseIn(parent.undo.run, true);
  if (failure === undefined) return;
  await writeUnwindingMark(parent, identity, failure);
}

/** Throws the pause a child stopped for (`error`: `childEndCauseOf`); returns when it ended for anything else. */
export async function assertNotParked(
  parent: ChildParent,
  identity: ChildIdentityRecord,
  error: unknown,
  signal: AbortSignal,
): Promise<void> {
  const pause = pauseOf(error, signal);
  if (pause === undefined) return;
  await markFailedBefore(parent, identity);
  // the spend an interrupted step's error carries (the pause itself too, #899) is in no state: in the ledger first
  const spent = takeSpend(error, executionScopeOf(identity.executionId));
  if (pause !== error || spent.length > 0) await parent.undo.budgets?.record(spent);
  throw pause;
}

const isPausedOrStopped = (error: unknown, signal: AbortSignal): boolean => {
  const reason: unknown = signal.aborted ? signal.reason : undefined;
  return isPause(error) || isPause(reason) || isStop(error) || isStop(reason);
};

const shouldMarkGivenUp = (parent: ChildParent, thrown: unknown, signal: AbortSignal): boolean => {
  if (isGraphInterrupt(thrown) || parent.frame.execution.lease?.signal?.aborted === true)
    return false;
  const met = childEndCauseOf(thrown, signal);
  if (handedOverOf(met, signal) !== undefined || isPausedOrStopped(met, signal)) return false;
  return wasGivenUp(met, signal) && canHoldEntries(parent.undo.child.deps);
};

/**
 * Returns the `onStreamError` callback that marks `@agboss/unwinding:<childExecutionId>` before
 * `PassWait.settle()` waits on a given-up child's abort-ignoring steps (#1850, #1852).
 */
export const givenUpStreamErrorOf =
  (parent: ChildParent, identity: ChildIdentityRecord, signal: AbortSignal) =>
  async (thrown: unknown): Promise<void> => {
    if (!shouldMarkGivenUp(parent, thrown, signal)) return;
    await writeUnwindingMark(parent, identity, givenUpEnd(identity.executionId));
  };
