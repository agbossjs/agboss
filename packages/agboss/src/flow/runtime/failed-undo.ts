import { ExecutionError } from "../../core/error-families/run-errors.js";
import { RecordedError } from "../../core/error-record.js";

/**
 * Whether `error` says that an automatic undo failed: as it was thrown, or rebuilt from its record (another instance ran
 * the child). No side path takes it (`errorHandlerOf`): the step it undoes may still hold its side effect.
 */
export const isFailedUndo = (error: unknown): boolean =>
  error instanceof ExecutionError.CompensationFailed ||
  (error instanceof RecordedError &&
    error.record.lineage.includes(ExecutionError.CompensationFailed.code));
