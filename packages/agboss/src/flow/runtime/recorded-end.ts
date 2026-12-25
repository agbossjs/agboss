import { ExecutionStoppedError } from "../../app/lease-stopped.js";
import { ExecutionError } from "../../core/error-families/run-errors.js";
import type { RecordedError } from "../../core/error-record.js";
import { ExecutionCancelledError } from "../../core/errors.js";

/**
 * An execution's end by a stop or a cancel, read back from a durable record (#1861): a remote child's queue row, a child's
 * claimed failure, the mark of an undo. A rebuilt error is an instance of no such class, and every place that decides what
 * is undone asks for the class: a stop taken for a failure is undone, though `app.stop` undoes nothing. So the end is told
 * by the codes of its record, and is a stop or a cancel again. Any other failure stays a `RecordedError`.
 */
export function recordedEndOf(recorded: RecordedError): Error {
  const { record } = recorded;
  const isOf = (code: string): boolean => record.lineage.includes(code);
  const end = { message: record.message, cause: recorded };
  if (isOf(ExecutionStoppedError.code)) return new ExecutionStoppedError(end);
  if (isOf(ExecutionCancelledError.code) || isOf(ExecutionError.CancelFenced.code))
    return new ExecutionCancelledError(end);
  return recorded;
}
