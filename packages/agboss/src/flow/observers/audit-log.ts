import type { FencedEffectOrigin } from "../../infrastructure/fenced-effect.repository.js";
import type { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";
import type {
  IdempotencyRunEventOutcome,
  OutboundCallEventOutcome,
  OutboundCallClosedLease,
  HandOverReason,
  ToolAnswerWithheldReason,
  HandOverSite,
  LeaseTakeoverReason,
} from "../../infrastructure/execution-audit-log.repository.js";
import type { ExecutionObserver } from "../../core/observer-hooks.js";
import type { NodeEvent } from "./execution-event.js";

/**
 * An instance took a tree's lease over (#501, `onExecutionLeaseTakeover`): who took it at which
 * token, from whom when the lease store names the holder whose lease expired, and why. Like
 * `ExecutionRejectedEvent` it names no workflow or thread — a lease belongs to a tree, not to one
 * execution's step. Identities and tokens only; the same facts are a `Takeover` row of the lease
 * log (`app.auditLogOf`), written before the observers hear of it.
 */
export interface ExecutionLeaseTakeoverEvent {
  readonly tenantId: string;
  /** The tree's root. */
  readonly rootExecutionId: string;
  /** The execution whose lease it is: the root, or a `ChildPlacement.AnyWorker` child. */
  readonly leaseExecutionId: string;
  /** `executionContext.fence.scopeKey` of the lease. */
  readonly scopeKey: string;
  /** The new holder's token (`executionContext.fence.token` from now on). */
  readonly token: number;
  /** The instance that took the lease. */
  readonly holderInstanceId: string;
  /** The holder whose lease had expired; none after a release, or when the store does not say. */
  readonly previousHolderInstanceId?: string;
  readonly previousToken?: number;
  /** The tree's head checkpoint when the lease was taken, where the take reads it. */
  readonly checkpointId?: string;
  /** The W3C `traceparent` of the last span the lost pass got to (#1611), from the checkpoint; the hex only. */
  readonly traceparent?: string;
  readonly reason: LeaseTakeoverReason;
}

/**
 * A step was handed over (#501, `onStepHandedOver`): it stopped without failing because its lease
 * was lost or fenced, or the instance stopped — no `.onError`, no undo, its record stays `running`,
 * another instance goes on. A node event: `step` is the step that stopped (its `nodeId`,
 * `visitNumber`, `idempotencyKey`); once per error, at the innermost part of the step that found it
 * (`site`). Identities and tokens only; the same facts are a `HandedOver` row of the audit log,
 * written first.
 */
export interface StepHandedOverEvent extends NodeEvent {
  readonly reason: HandOverReason;
  readonly site: HandOverSite;
  /** The lease scope the step ran under — a fenced write's own scope when it was refused. */
  readonly scopeKey: string;
  /** The instance whose step stopped. */
  readonly holderInstanceId: string;
  /** The token the step held — a refused write's own token. */
  readonly token: number;
  /** The newer token the external system saw, when it said (`ExecutionError.Fenced.observedToken`). */
  readonly observedToken?: number;
  /** The W3C `traceparent` of the step that stopped (#1611): the hex only. */
  readonly traceparent?: string;
}

/**
 * One call of a step's fenced effect (#500, #501 `onIdempotencyRun`): it ran, its stored result was
 * replayed, it joined a call in flight, or the lease refused it — the step's `step`, the effect's
 * `name`, the lease scope and the call's `token`, never the result. Its `FencedEffect` row of the
 * audit log is written first.
 */
export interface IdempotencyRunEvent extends NodeEvent {
  readonly name: string;
  readonly scopeKey: string;
  /** The token the call ran under (`effectKeyOf(…).token`). */
  readonly token: number;
  readonly outcome: IdempotencyRunEventOutcome;
  /** The token the stored result was first written under, when there is a result. */
  readonly writtenToken?: number;
  /** A business key's replay of what another step or execution wrote (#508): that step. */
  readonly replayedFrom?: FencedEffectOrigin;
  /** The newer token the store saw, when it refused the call. */
  readonly observedToken?: number;
  /** The instance that made the call. */
  readonly holderInstanceId: string;
}

/**
 * A step's call that leaves the system moved (#505, `onOutboundCall`): its intent recorded, the
 * call sent and answered, replayed, reconciled — completed, not sent or unknown — or failed. A node
 * event: the step's `step`, the call's `name`, `target`, `operation`, the intent's `status` and
 * `attempt`, the lease scope and token, never the request or the result. Its `OutboundCall` row of
 * the audit log is written first.
 */
export interface OutboundCallEvent extends NodeEvent {
  readonly name: string;
  readonly target: string;
  readonly operation: string;
  readonly status: OutboundCallStatus;
  readonly attempt: number;
  readonly outcome: OutboundCallEventOutcome;
  readonly scopeKey: string;
  /** The token the call ran under (`effectKeyOf(…).token`). */
  readonly token: number;
  /** The instance that made the call. */
  readonly holderInstanceId: string;
  /** A business key's replay of a call another step or execution made (#508): that step. */
  readonly replayedFrom?: FencedEffectOrigin;
  /**
   * The newer attempt that took the intent over while this one was in flight (#508, `AttemptSuperseded`):
   * both reached the other system.
   */
  readonly supersededBy?: number;
  /**
   * The lease of another execution this call closed (#508, `LeaseClosed`): it had expired with
   * this intent's attempt pending under it — the token it was held at, never one nobody held.
   */
  readonly closedLease?: OutboundCallClosedLease;
}

/**
 * A tool ran and its answer was withheld (#1763, `onToolAnswerWithheld`): something failed on it after the tool, and a step that failed
 * for it would run the tool again. The step's `step`, the `tool`, the call's id and the `reason`, never the answer. Its row of the audit log is
 * written first.
 */
export interface ToolAnswerWithheldEvent extends NodeEvent {
  readonly tool: string;
  readonly callId: string;
  /** What failed on the answer. */
  readonly reason: ToolAnswerWithheldReason;
  readonly scopeKey: string;
  readonly token: number;
  /** The instance that made the call. */
  readonly holderInstanceId: string;
}

/** The hooks of the audit log (#501, #505): what happened to a tree's leases and its steps' calls. */
export type AuditLogHooks = Pick<
  ExecutionObserver,
  | "onExecutionLeaseTakeover"
  | "onStepHandedOver"
  | "onIdempotencyRun"
  | "onOutboundCall"
  | "onToolAnswerWithheld"
>;
