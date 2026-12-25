import { isExecutionCancelled } from "../core/execution-cancelled.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { Turn, TurnOutcome } from "../turns/index.js";
import { cancelledRecordOutcome } from "./cancelled-run.js";
import {
  InterruptKind,
  interruptErrorOf,
  isStop,
  STOPPED_STOP_REASON,
} from "./interrupt-requests.js";
import { endOfRecord } from "./tree-end-pauses.js";

/** What a tree's end says in its record, and what a record that is over says of the end, split from `ended-tree.ts`. */

/** The record's outcome for the tree's final error: a cancel, or what ended it. */
export function endedOutcomeOf(record: Pick<Turn, "route" | "costUsd">, error: Error): TurnOutcome {
  const outcome = cancelledRecordOutcome(record.route, record.costUsd);
  if (isStop(error)) return { ...outcome, status: "stopped", stopReason: STOPPED_STOP_REASON };
  return isExecutionCancelled(error)
    ? outcome
    : { ...outcome, status: "failed", stopReason: error.message };
}

/** The statuses of a root that is not over (a record's status is text). */
const ALIVE: ReadonlySet<string> = new Set([
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
]);

/**
 * The end of a tree whose record is over already, `undefined` for one that is not: another instance ended it while this
 * call waited for the lease. `cause` itself when it is the same kind of end (it has the operator's reason), else what the record says.
 */
export function endOfOver(record: Turn | undefined, cause: Error): Error | undefined {
  if (record === undefined || ALIVE.has(record.status)) return undefined;
  const status: string = record.status;
  if (status === (ExecutionRecordStatus.Stopped as string))
    return isStop(cause) ? cause : interruptErrorOf({ kind: InterruptKind.Stop }, record.threadId);
  const isSame =
    status === (ExecutionRecordStatus.Cancelled as string) &&
    isExecutionCancelled(cause) &&
    !isStop(cause);
  return isSame ? cause : endOfRecord(record);
}
