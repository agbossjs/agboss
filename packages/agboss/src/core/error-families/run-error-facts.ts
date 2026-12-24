import type { ErrorVariant } from "./family.js";
import type { ExecutionRole } from "../../app/execution-role.js";
import type { KeyTextRule } from "../key-text-rule.js";
import type { ResumeVersions } from "../../run/resume-guard.js";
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

/** An external system refused a write of this execution: `ExecutionError.Fenced`. */
export type FencedVariant = ErrorVariant<
  ExecutionErrorKind.Fenced,
  "execution.lease-lost.fenced"
> & {
  readonly scopeKey: string;
  readonly token: number;
  readonly observedToken?: number | undefined;
  readonly tenantId: string;
  readonly leaseExecutionId: string;
};

/** The execution cannot be resumed by this version: `ExecutionError.IncompatibleResume`. */
export type IncompatibleResumeVariant = ErrorVariant<
  ExecutionErrorKind.IncompatibleResume,
  "execution.incompatible-resume"
> & {
  readonly threadId: string;
  readonly executionId: string;
  /** What the paused run was made under. */
  readonly paused: ResumeVersions;
  /** What this application runs. */
  readonly current: ResumeVersions;
  /** Why the relation between the two builds' snapshots refuses it (#1465): `[resume.…]` lines by node and field, never a value. */
  readonly problems?: readonly string[];
  /**
   * The answer of this `app.resume` is recorded, and a build that may continue the execution goes on with it (#1925): do not send
   * it again. Absent: nothing was recorded, and the pause waits on.
   */
  readonly isAnswerRecorded?: true;
};

/** An id the IdGenerator minted is not a key: `ExecutionError.InvalidMintedId`. */
export type InvalidMintedIdVariant = ErrorVariant<
  ExecutionErrorKind.InvalidMintedId,
  "execution.invalid-minted-id"
> & {
  readonly generator: string;
  readonly method: "newThreadId" | "newExecutionId";
  readonly rule: KeyTextRule;
};

/** The instance's role (#1614) does not run this call: an ingress front runs no execution in its process (`ExecutionError.RoleForbidden`). */
export type RoleForbiddenVariant = ErrorVariant<
  ExecutionErrorKind.RoleForbidden,
  "execution.role-forbidden"
> & {
  readonly role: ExecutionRole;
  readonly operation: "execute" | "simulate" | "resume" | "unpause";
};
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
