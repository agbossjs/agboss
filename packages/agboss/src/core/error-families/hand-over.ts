import type { ErrorRecord } from "../error-record.js";
import { ApplicationStoppingError, ExecutionCancelledError } from "../errors.js";
import { ExecutionError, ExecutionErrorKind } from "./run-errors.js";

/**
 * The kinds of `ExecutionError` that are a hand-over, not a failure (#265, #471): an external system fenced one
 * of its writes (a lost lease and a stopping application are the standalone `ExecutionLeaseLostError` and
 * `ApplicationStoppingError`, found by their codes). Another instance continues the tree: such an error reaches neither `.onError` nor the
 * record — so a user's `.onError(ExecutionError, …)` never catches it and a stale worker cannot hold on
 * to a lease it lost.
 */
export const HAND_OVER_KINDS: ReadonlySet<ExecutionErrorKind> = new Set([
  ExecutionErrorKind.Fenced,
]);

/** The codes of those kinds: what a record's class line names. */
const HAND_OVER_CODES: ReadonlySet<string> = new Set([
  ExecutionError.Fenced.code,
  // the standalone classes the runtime throws: a lost lease (also one lost before the run started: a record
  // keeps its class line, whose code is `execution.lease-lost`) and a stop
  "execution.lease-lost",
  ApplicationStoppingError.code,
]);

/** Whether `error` is an `ExecutionError` of a hand-over kind. */
export const isHandOverError = (error: unknown): error is ExecutionError =>
  error instanceof ExecutionError && HAND_OVER_KINDS.has(error.kind);

/** Whether a record's class line holds a hand-over code: no `.onError` takes it. */
export const isHandOverRecord = (record: ErrorRecord): boolean =>
  record.lineage.some((code) => HAND_OVER_CODES.has(code));

/** The codes whose record no `.onError` takes besides a hand-over: a cancel (or a fenced write after it) and an erased tree's refused write (#1413, #1336). */
const NO_HANDLER_CODES: ReadonlySet<string> = new Set([
  ExecutionCancelledError.code,
  ExecutionError.CancelFenced.code,
  ExecutionError.Erased.code,
  // a step the runtime did not run (#1458): `HeldStepError.code`, whose subclasses extend it
  "execution.hold",
  // a sealed value no key opens (#1401, #1763): `CheckpointUnsealError.code`, a hold too
  "checkpoint.unseal-failed",
]);

/** Whether a record is of a cancel, an erasure or a hold: no `.onError` takes it. */
export const isNoHandlerRecord = (record: ErrorRecord): boolean =>
  record.lineage.some((code) => NO_HANDLER_CODES.has(code));
