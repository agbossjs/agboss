import type { ErrorVariant } from "./family.js";
import type { KeyTextRule } from "../key-text-rule.js";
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

/** No such thread (`ExecutionError.UnknownThread`), and no such execution (#1613, `ExecutionError.UnknownExecution`). */
export type UnknownThreadVariant = ErrorVariant<
  ExecutionErrorKind.UnknownThread,
  "execution.unknown-thread"
>;
export type UnknownExecutionVariant = ErrorVariant<
  ExecutionErrorKind.UnknownExecution,
  "execution.unknown-execution"
>;

/** The execution is paused from outside, or already ended (`ExecutionError.ExternallyPaused`, `.AlreadyTerminal`). */
export type ExternallyPausedVariant = ErrorVariant<
  ExecutionErrorKind.ExternallyPaused,
  "execution.externally-paused"
>;
export type AlreadyTerminalVariant = ErrorVariant<
  ExecutionErrorKind.AlreadyTerminal,
  "execution.already-terminal"
>;

/** The thread id is not a key (`ExecutionError.InvalidThreadId`): the rule it breaks. */
export type InvalidThreadIdVariant = ErrorVariant<
  ExecutionErrorKind.InvalidThreadId,
  "execution.invalid-thread-id"
> & { readonly rule: KeyTextRule };

/** Another owner's thread, and no execution to read (`ExecutionError.ThreadOwnerMismatch`, `.ContextUnavailable`). */
export type ThreadOwnerMismatchVariant = ErrorVariant<
  ExecutionErrorKind.ThreadOwnerMismatch,
  "execution.thread-owner-mismatch"
>;
export type ContextUnavailableVariant = ErrorVariant<
  ExecutionErrorKind.ContextUnavailable,
  "execution.context-unavailable"
>;
