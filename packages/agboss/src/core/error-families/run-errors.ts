import { defineFamily, type ErrorVariant, type FamilyConstructor } from "./family.js";
import type { CancelFencedFacts, HeldVariant, HoldUndoBlockedVariant } from "./run-error-facts.js";
import type { KeyTextRule } from "../key-text-rule.js";
import {
  cancelFencedMessageOf,
  compensationFailedMessageOf,
  duplicateExecutionIdMessageOf,
  erasedMessageOf,
  incompatibleResumeMessageOf,
  invalidMintedIdMessageOf,
  invalidThreadIdMessageOf,
  roleForbiddenMessageOf,
  threadIdsExhaustedMessageOf,
} from "./run-error-messages.js";
import type { CompensationRecord } from "../../flow/compensation.js";
import type { ExecutionRole } from "../../app/execution-role.js";
import type { ResumeVersions } from "../../run/resume-guard.js";

/** The kinds of `ExecutionError`: `switch (error.kind)` is exhaustive. */
export enum ExecutionErrorKind {
  CancelFenced = "cancel-fenced",
  Erased = "erased",
  Fenced = "fenced",
  ExternallyPaused = "externally-paused",
  Held = "held",
  HoldUndoBlocked = "hold-undo-blocked",
  AlreadyTerminal = "already-terminal",
  IncompatibleResume = "incompatible-resume",
  UnknownThread = "unknown-thread",
  InvalidThreadId = "invalid-thread-id",
  InvalidMintedId = "invalid-minted-id",
  ThreadIdsExhausted = "thread-ids-exhausted",
  ThreadOwnerMismatch = "thread-owner-mismatch",
  DuplicateExecutionId = "duplicate-execution-id",
  ContextUnavailable = "context-unavailable",
  SpendOutsideStep = "spend-outside-step",
  CompensationFailed = "compensation-failed",
  OutputInvalid = "output-invalid",
  NothingToRecover = "nothing-to-recover",
  RemoteChildLost = "remote-child-lost",
  RoleForbidden = "role-forbidden",
}

/** An execution or a thread could not be started, continued or settled. `Fenced` is a hand-over (as are `ExecutionLeaseLostError` and `ApplicationStoppingError`, standalone classes); `CancelFenced` is a cancel: both reach no `.onError`. */
export type ExecutionError =
  | ExecutionError.CancelFenced
  | ExecutionError.Erased
  | ExecutionError.Fenced
  | ExecutionError.ExternallyPaused
  | ExecutionError.Held
  | ExecutionError.HoldUndoBlocked
  | ExecutionError.AlreadyTerminal
  | ExecutionError.IncompatibleResume
  | ExecutionError.UnknownThread
  | ExecutionError.InvalidThreadId
  | ExecutionError.InvalidMintedId
  | ExecutionError.ThreadIdsExhausted
  | ExecutionError.ThreadOwnerMismatch
  | ExecutionError.DuplicateExecutionId
  | ExecutionError.ContextUnavailable
  | ExecutionError.SpendOutsideStep
  | ExecutionError.CompensationFailed
  | ExecutionError.OutputInvalid
  | ExecutionError.NothingToRecover
  | ExecutionError.RemoteChildLost
  | ExecutionError.RoleForbidden;

/** The variants of `ExecutionError`, each with the facts it carries. */
export declare namespace ExecutionError {
  /** The execution was cancelled and its writes are fenced: a cancel, unwound under the lease the instance still holds — no hand-over. */
  export type CancelFenced = ErrorVariant<
    ExecutionErrorKind.CancelFenced,
    "execution.cancelled.fenced"
  > &
    CancelFencedFacts;
  /** The execution's tree was erased (#1336, ADR-0037) and every write of it is refused for good: no hand-over (another instance cannot continue it) and no cancel (no undo runs), and no `.onError` takes it. */
  export type Erased = ErrorVariant<ExecutionErrorKind.Erased, "execution.erased"> &
    CancelFencedFacts;
  /** An external system refused a write of this execution. */
  export type Fenced = ErrorVariant<ExecutionErrorKind.Fenced, "execution.lease-lost.fenced"> & {
    readonly scopeKey: string;
    readonly token: number;
    readonly observedToken?: number | undefined;
    readonly tenantId: string;
    readonly leaseExecutionId: string;
  };
  /** The execution is paused from outside. */
  export type ExternallyPaused = ErrorVariant<
    ExecutionErrorKind.ExternallyPaused,
    "execution.externally-paused"
  >;
  /** The framework holds the execution (#1458): `app.resume` of its pause is refused until an operator lifts the hold (`app.liftHold`). */
  export type Held = HeldVariant;
  /**
   * `app.cancel` of a held execution could not undo it (#1458): its checkpoint is unreadable (#1401, no key opens
   * it) or an undo step is incompatible with the running build — nothing was changed, the checkpoint and the hold
   * are as they were and `forgetTree` did not run. `app.stop` overrides the hold when the key is lost for good.
   */
  export type HoldUndoBlocked = HoldUndoBlockedVariant;
  /** The execution already ended. */
  export type AlreadyTerminal = ErrorVariant<
    ExecutionErrorKind.AlreadyTerminal,
    "execution.already-terminal"
  >;
  /** The execution cannot be resumed by this version. */
  export type IncompatibleResume = ErrorVariant<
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
  };
  /** No such thread. */
  export type UnknownThread = ErrorVariant<
    ExecutionErrorKind.UnknownThread,
    "execution.unknown-thread"
  >;
  /** The thread id is not a key. */
  export type InvalidThreadId = ErrorVariant<
    ExecutionErrorKind.InvalidThreadId,
    "execution.invalid-thread-id"
  > & { readonly rule: KeyTextRule };
  /** An id the IdGenerator minted is not a key. */
  export type InvalidMintedId = ErrorVariant<
    ExecutionErrorKind.InvalidMintedId,
    "execution.invalid-minted-id"
  > & {
    readonly generator: string;
    readonly method: "newThreadId" | "newExecutionId";
    readonly rule: KeyTextRule;
  };
  /** The IdGenerator minted only ids the tenant already has. */
  export type ThreadIdsExhausted = ErrorVariant<
    ExecutionErrorKind.ThreadIdsExhausted,
    "execution.thread-ids-exhausted"
  > & { readonly generator: string; readonly tries: number };
  /** The thread belongs to another owner. */
  export type ThreadOwnerMismatch = ErrorVariant<
    ExecutionErrorKind.ThreadOwnerMismatch,
    "execution.thread-owner-mismatch"
  >;
  /** The IdGenerator minted an execution id another execution already has. */
  export type DuplicateExecutionId = ErrorVariant<
    ExecutionErrorKind.DuplicateExecutionId,
    "execution.duplicate-execution-id"
  > & { readonly generator: string };
  /** There is no execution to read here. */
  export type ContextUnavailable = ErrorVariant<
    ExecutionErrorKind.ContextUnavailable,
    "execution.context-unavailable"
  >;
  /** Spend was recorded outside a step. */
  export type SpendOutsideStep = ErrorVariant<
    ExecutionErrorKind.SpendOutsideStep,
    "execution.spend-outside-step"
  >;
  /** An automatic undo failed. */
  export type CompensationFailed = ErrorVariant<
    ExecutionErrorKind.CompensationFailed,
    "execution.compensation-failed"
  > & {
    /** The undo actions that failed, newest first (each `CompensationStatus.Failed`). */
    readonly failures: readonly CompensationRecord[];
  };
  /** The execution's output is not what its finish declares. */
  export type OutputInvalid = ErrorVariant<
    ExecutionErrorKind.OutputInvalid,
    "execution.output-invalid"
  >;
  /** The run stored nothing to continue. */
  export type NothingToRecover = ErrorVariant<
    ExecutionErrorKind.NothingToRecover,
    "execution.nothing-to-recover"
  >;
  /** A remote child run was lost. */
  export type RemoteChildLost = ErrorVariant<
    ExecutionErrorKind.RemoteChildLost,
    "execution.remote-child-lost"
  >;
  /** The instance's role (#1614) does not run this call: an ingress front runs no execution in its process. */
  export type RoleForbidden = ErrorVariant<
    ExecutionErrorKind.RoleForbidden,
    "execution.role-forbidden"
  > & {
    readonly role: ExecutionRole;
    readonly operation: "execute" | "resume";
  };
}

/** `ExecutionError`: the family's constructor and its variants'. */
export const ExecutionError: FamilyConstructor<
  ExecutionError,
  {
    CancelFenced: ExecutionError.CancelFenced;
    Erased: ExecutionError.Erased;
    Fenced: ExecutionError.Fenced;
    ExternallyPaused: ExecutionError.ExternallyPaused;
    Held: ExecutionError.Held;
    HoldUndoBlocked: ExecutionError.HoldUndoBlocked;
    AlreadyTerminal: ExecutionError.AlreadyTerminal;
    IncompatibleResume: ExecutionError.IncompatibleResume;
    UnknownThread: ExecutionError.UnknownThread;
    InvalidThreadId: ExecutionError.InvalidThreadId;
    InvalidMintedId: ExecutionError.InvalidMintedId;
    ThreadIdsExhausted: ExecutionError.ThreadIdsExhausted;
    ThreadOwnerMismatch: ExecutionError.ThreadOwnerMismatch;
    DuplicateExecutionId: ExecutionError.DuplicateExecutionId;
    ContextUnavailable: ExecutionError.ContextUnavailable;
    SpendOutsideStep: ExecutionError.SpendOutsideStep;
    CompensationFailed: ExecutionError.CompensationFailed;
    OutputInvalid: ExecutionError.OutputInvalid;
    NothingToRecover: ExecutionError.NothingToRecover;
    RemoteChildLost: ExecutionError.RemoteChildLost;
    RoleForbidden: ExecutionError.RoleForbidden;
  }
> = defineFamily({
  name: "ExecutionError",
  code: "execution",
  kinds: ExecutionErrorKind,
  variants: {
    CancelFenced: [cancelFencedMessageOf, "execution.cancelled.fenced"],
    Erased: [erasedMessageOf, "execution.erased"],
    Fenced: ["an external system refused a write of this execution", "execution.lease-lost.fenced"],
    ExternallyPaused: ["the execution is paused from outside"],
    Held: ["the execution is held by the framework"],
    HoldUndoBlocked: ["the held execution cannot be undone: its checkpoint is unreadable"],
    AlreadyTerminal: ["the execution already ended"],
    IncompatibleResume: [incompatibleResumeMessageOf],
    UnknownThread: ["no such thread"],
    InvalidThreadId: [invalidThreadIdMessageOf],
    InvalidMintedId: [invalidMintedIdMessageOf],
    ThreadIdsExhausted: [threadIdsExhaustedMessageOf],
    ThreadOwnerMismatch: ["the thread belongs to another owner"],
    DuplicateExecutionId: [duplicateExecutionIdMessageOf],
    ContextUnavailable: ["there is no execution to read here"],
    SpendOutsideStep: ["spend was recorded outside a step"],
    CompensationFailed: [compensationFailedMessageOf],
    OutputInvalid: ["the execution's output is not what its finish declares"],
    NothingToRecover: ["the run stored nothing to continue"],
    RemoteChildLost: ["a remote child run was lost"],
    RoleForbidden: [roleForbiddenMessageOf],
  },
});
