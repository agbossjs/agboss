import { ExecutionError } from "../core/error-families/run-errors.js";
import { ApplicationStoppingError } from "../core/errors.js";
import type { NodeEvent } from "../flow/observers/execution-event.js";
import type { StepHandedOverEvent } from "../flow/observers/audit-log.js";
import {
  HandOverReason,
  type HandOverSite,
} from "../infrastructure/execution-audit-log.repository.js";
import type { HandedOver } from "./handed-over.js";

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
