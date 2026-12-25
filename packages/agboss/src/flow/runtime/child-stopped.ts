import { ExecutionStoppedError, isPause } from "../../app/lease-stopped.js";
import { handedOverOf, handedOverReason } from "../../app/handed-over.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import { ExecutionCancelledError } from "../../core/errors.js";
import type { Clock } from "../../infrastructure/clock.js";
import { seconds, type Milliseconds } from "../../units/index.js";
import type { ChildParent } from "./child-failure.js";
import { isRecordedAs } from "./child-exit.js";
import type { ChildIdentityRecord } from "./child-records.js";
import { isGivenUp } from "./given-up.js";
import type { ChildTree } from "./remote/child-tree.js";

/** The waits between two reads of the tree's marks while the store does not answer. */
const FIRST_WAIT: Milliseconds = seconds(1);
const LONGEST_WAIT: Milliseconds = seconds(30);

/** The refusal the tree's marks hold; read until the store answers, or `signal` aborts (`undefined` then). */
async function markedEndOf(
  tree: ChildTree,
  child: { readonly tenantId: string; readonly rootExecutionId: string },
  { clock, signal }: { readonly clock: Clock; readonly signal: AbortSignal },
): Promise<ExecutionCancelledError | undefined> {
  let wait = FIRST_WAIT;
  while (!signal.aborted) {
    const refusal = await tree.refusalOf(child);
    if (refusal?.isUnread !== true) return refusal?.error;
    await clock.sleep(wait, signal);
    wait = Math.min(wait * 2, LONGEST_WAIT) as Milliseconds;
  }
  return undefined;
}

/**
 * What ends the reading: the run's own signal. A child given up by its launch (#1850) has that one aborted before anything is
 * read, while its tree may be stopped all the same: there it is the loss of the lease the parent undoes it under.
 */
function readingSignalOf(parent: ChildParent, signal: AbortSignal): AbortSignal {
  if (!isGivenUp(signal)) return signal;
  return parent.frame.execution.lease?.signal ?? new AbortController().signal;
}

/** An undo of the child that failed is told whatever the tree ends with. */
const isUndoFailed = (error: unknown): boolean =>
  error instanceof ExecutionError.CompensationFailed ||
  isRecordedAs(error, ExecutionError.CompensationFailed.code);

/**
 * What a child that threw `error` ends with, asked before anything of it is undone (#1861). `app.stop` undoes nothing, and its
 * mark is durable before a holder hears of it: a child that failed in a stopped tree is stopped. A cancel that came after the
 * stop outranks it, and is undone. While the store does not answer nothing is known, so nothing is undone: it is asked again.
 */
export async function stoppedEndOf(
  parent: ChildParent,
  identity: ChildIdentityRecord,
  error: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  const remote = parent.deps.remoteChildren;
  if (remote?.tree === undefined || isUndoFailed(error)) return error;
  if (handedOverOf(error, signal) !== undefined) return error;
  const { tenantId } = parent.frame.execution.tenant;
  const child = { tenantId, rootExecutionId: identity.rootExecutionId };
  const reading = readingSignalOf(parent, signal);
  const marked = await markedEndOf(remote.tree, child, { clock: remote.clock, signal: reading });
  // the lease was lost before the store answered: the next holder asks, nothing is undone here
  const handedOver = handedOverReason(reading);
  if (handedOver !== undefined) throw handedOver;
  return endUnder(marked ?? abortOf(signal), error);
}

/** The stop or the cancel the run was aborted by, when it was one of them. */
const abortOf = (signal: AbortSignal): unknown => (signal.aborted ? signal.reason : undefined);

function endUnder(asked: unknown, error: unknown): unknown {
  // a pause ends nothing: the child failed before it
  if (!(asked instanceof ExecutionCancelledError) || isPause(asked)) return error;
  const isStopped = asked instanceof ExecutionStoppedError;
  // a cancel changes only an end that was a stop: every other one is undone as it is
  return isStopped || error instanceof ExecutionStoppedError ? asked : error;
}
