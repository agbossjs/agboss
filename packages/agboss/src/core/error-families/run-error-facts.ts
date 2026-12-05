import type { ErrorVariant } from "./family.js";
import type { ExecutionErrorKind } from "./run-errors.js";
/** The facts of `ExecutionError.CancelFenced` and `ExecutionError.Erased`: the write its tree's cancel or erasure refused. */
export interface CancelFencedFacts {
  /** `executionContext.fence.scopeKey` of the refused write. */
  readonly scopeKey?: string | undefined;
  readonly tenantId?: string | undefined;
  /** The root of the tree whose cancel refused it. */
  readonly rootExecutionId?: string | undefined;
  /** The execution whose lease the write ran under (the root, or an `AnyWorker` child). */
  readonly leaseExecutionId?: string | undefined;
  readonly token?: number | undefined;
  /** The effect's or the call's name, never its business key. */
  readonly effect?: string | undefined;
}

/** The framework's hold of an execution refuses a resume (#1458): `ExecutionError.Held`. */
export type HeldVariant = ErrorVariant<ExecutionErrorKind.Held, "execution.held">;

/** A cancel of a held execution that could not undo it (#1458): `ExecutionError.HoldUndoBlocked`. */
export type HoldUndoBlockedVariant = ErrorVariant<
  ExecutionErrorKind.HoldUndoBlocked,
  "execution.hold-undo-blocked"
>;
