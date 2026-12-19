import type { NodeEvent } from "../flow/observers/execution-event.js";
import type {
  ExecutionLeaseTakeoverEvent,
  IdempotencyRunEvent,
  StepHandedOverEvent,
} from "../flow/observers/audit-log.js";
import {
  ExecutionAuditEventKind,
  HandOverReason,
  type IdempotencyRunEventOutcome,
  type IdempotencyRunRecord,
  type ExecutionAuditEventRecord,
  type HandOverSite,
  type LeaseTakeoverRecord,
  type StepHandedOverRecord,
} from "../infrastructure/execution-audit-log.repository.js";
import type { FencedEffectOrigin } from "../infrastructure/fenced-effect.repository.js";
import { ApplicationStoppingError } from "../core/errors.js";
import type { HandedOver } from "./handed-over.js";
import {} from "./lease-lost.js";
import { ExecutionError } from "../core/error-families/run-errors.js";
import type { AuditLogWriter } from "./execution-leases.js";

/**
 * The audit log of an application instance (#501): each takeover and hand-over is masked like an
 * observer event, written as a row of the `ExecutionAuditLogRepository` and then told to the
 * observers. Neither a store that fails (a warning, `audit-log.failed`) nor an observer that throws
 * (`observer.failed`) ever reaches the takeover or the hand-over it records. Loaded on the first
 * takeover or hand-over (`execution-leases.ts`).
 */

/** The event with only the fields it has: an absent optional one is left out, never `undefined`. */
function definedOf<T extends object>(event: T): T {
  return Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) as T;
}

export { recordOutboundCall, type OutboundCallReport } from "./outbound-call-events.js";

/** Writes `row`; a store that fails is a warning, never the caller's failure. */
export async function saved(events: AuditLogWriter, row: ExecutionAuditEventRecord): Promise<void> {
  try {
    await events.repository.save(row);
  } catch (error) {
    const text = `the audit log could not keep a ${row.kind} of execution ${row.executionId}: ${String(error)}`;
    events.log.warn("audit-log.failed", text, {
      executionId: row.executionId,
      tenantId: row.tenantId,
    });
  }
}

/** The row of a takeover. */
const takeoverRowOf = (event: ExecutionLeaseTakeoverEvent, at: Date): LeaseTakeoverRecord =>
  definedOf({
    kind: ExecutionAuditEventKind.Takeover,
    occurredAt: at.toISOString(),
    tenantId: event.tenantId,
    rootExecutionId: event.rootExecutionId,
    executionId: event.leaseExecutionId,
    scopeKey: event.scopeKey,
    token: event.token,
    holderInstanceId: event.holderInstanceId,
    reason: event.reason,
    previousHolderInstanceId: event.previousHolderInstanceId,
    previousToken: event.previousToken,
    checkpointId: event.checkpointId,
    traceparent: event.traceparent,
  });

/** A takeover: its row first, then `onExecutionLeaseTakeover`; never throws. */
export async function recordTakeover(
  events: AuditLogWriter,
  event: ExecutionLeaseTakeoverEvent,
): Promise<void> {
  try {
    // the mask keeps an event's shape: every string masked
    const shown = (await events.mask(definedOf(event))) as ExecutionLeaseTakeoverEvent;
    await saved(events, takeoverRowOf(shown, events.clock.now()));
    await events.observer.onExecutionLeaseTakeover(shown);
  } catch (error) {
    const text = `the takeover of execution ${event.leaseExecutionId} could not be recorded: ${String(error)}`;
    events.log.warn("audit-log.failed", text, {
      executionId: event.leaseExecutionId,
      tenantId: event.tenantId,
    });
  }
}

/** The lease a handed-over step held: what its row names when no fenced write says otherwise. */
export interface HandedOverLease {
  readonly scopeKey: string;
  readonly holderInstanceId: string;
  /** Its token when the step stopped (the last one held, when it was yielded). */
  readonly token: number;
}

/** What a site saw of a hand-over: the step's event, the error, where it was found. */
export interface HandOverReport {
  readonly event: NodeEvent;
  readonly error: HandedOver;
  readonly site: HandOverSite;
  /** The `traceparent` of the step that stopped (#1611). */
  readonly traceparent?: string | undefined;
}

/** Why the step was handed over, and the scope and tokens its event names. */
function causeOf(error: HandedOver, lease: HandedOverLease) {
  if (error instanceof ExecutionError.Fenced || error instanceof ExecutionError.Fenced) {
    const { scopeKey, token, observedToken } = error;
    const observed = observedToken === undefined ? {} : { observedToken };
    return { reason: HandOverReason.Fenced, scopeKey, token, ...observed };
  }
  const reason =
    error instanceof ApplicationStoppingError
      ? HandOverReason.ApplicationStopping
      : HandOverReason.LeaseLost;
  return { reason, scopeKey: lease.scopeKey, token: lease.token };
}

/** The event of a hand-over: the step's own event (as every node event), why, where, the lease. */
export const handOverEventOf = (
  report: HandOverReport,
  lease: HandedOverLease,
): StepHandedOverEvent => ({
  ...report.event,
  ...(report.traceparent === undefined ? {} : { traceparent: report.traceparent }),
  ...causeOf(report.error, lease),
  site: report.site,
  holderInstanceId: lease.holderInstanceId,
});

/** The row of a hand-over. */
const handOverRowOf = (event: StepHandedOverEvent, at: Date): StepHandedOverRecord =>
  definedOf({
    kind: ExecutionAuditEventKind.HandedOver,
    occurredAt: at.toISOString(),
    tenantId: event.tenantId,
    rootExecutionId: event.rootExecutionId,
    executionId: event.executionId,
    scopeKey: event.scopeKey,
    token: event.token,
    holderInstanceId: event.holderInstanceId,
    reason: event.reason,
    site: event.site,
    step: {
      nodeId: event.step.nodeId,
      visitNumber: event.step.visitNumber,
      idempotencyKey: event.step.idempotencyKey,
    },
    observedToken: event.observedToken,
    traceparent: event.traceparent,
  });

/** A hand-over: its row first, then `onStepHandedOver`; never throws. */
export async function recordHandOver(
  events: AuditLogWriter,
  report: HandOverReport,
  lease: HandedOverLease,
): Promise<void> {
  const event = handOverEventOf(report, lease);
  try {
    // the mask keeps an event's shape: every string masked
    const shown = (await events.mask(event)) as StepHandedOverEvent;
    await saved(events, handOverRowOf(shown, events.clock.now()));
    await events.observer.onStepHandedOver(shown);
  } catch (error) {
    const text = `the hand-over of execution ${event.executionId} could not be recorded: ${String(error)}`;
    events.log.warn("audit-log.failed", text, {
      executionId: event.executionId,
      tenantId: event.tenantId,
    });
  }
}

/** What a fenced effect's wrapper saw of one call: the step's event, the call, how it went. */
export interface IdempotencyRunReport {
  readonly event: NodeEvent;
  readonly name: string;
  readonly scopeKey: string;
  readonly token: number;
  readonly outcome: IdempotencyRunEventOutcome;
  readonly writtenToken?: number | undefined;
  readonly replayedFrom?: FencedEffectOrigin | undefined;
  readonly observedToken?: number | undefined;
}

/** The event of a fenced effect's call: the step's own event, the call, the instance. */
export const fencedEffectEventOf = (
  report: IdempotencyRunReport,
  holderInstanceId: string,
): IdempotencyRunEvent => {
  const { event, writtenToken, observedToken, ...call } = report;
  return {
    ...event,
    ...call,
    ...(writtenToken === undefined ? {} : { writtenToken }),
    ...(observedToken === undefined ? {} : { observedToken }),
    holderInstanceId,
  };
};

/** The row of a fenced effect's call: never its result. */
const fencedEffectRowOf = (event: IdempotencyRunEvent, at: Date): IdempotencyRunRecord =>
  definedOf({
    kind: ExecutionAuditEventKind.IdempotencyRun,
    occurredAt: at.toISOString(),
    tenantId: event.tenantId,
    rootExecutionId: event.rootExecutionId,
    executionId: event.executionId,
    scopeKey: event.scopeKey,
    token: event.token,
    holderInstanceId: event.holderInstanceId,
    name: event.name,
    outcome: event.outcome,
    step: {
      nodeId: event.step.nodeId,
      visitNumber: event.step.visitNumber,
      idempotencyKey: event.step.idempotencyKey,
    },
    writtenToken: event.writtenToken,
    replayedFrom: event.replayedFrom,
    observedToken: event.observedToken,
  });

/** A fenced effect's call: its row first, then `onIdempotencyRun`; never throws. */
export async function recordIdempotencyRun(
  events: AuditLogWriter,
  report: IdempotencyRunReport,
  holderInstanceId: string,
): Promise<void> {
  const event = fencedEffectEventOf(report, holderInstanceId);
  try {
    // the mask keeps an event's shape: every string masked
    const shown = (await events.mask(event)) as IdempotencyRunEvent;
    await saved(events, fencedEffectRowOf(shown, events.clock.now()));
    await events.observer.onIdempotencyRun(shown);
  } catch (error) {
    const text = `the fenced effect "${report.name}" of execution ${event.executionId} could not be recorded: ${String(error)}`;
    events.log.warn("audit-log.failed", text, {
      executionId: event.executionId,
      tenantId: event.tenantId,
    });
  }
}
