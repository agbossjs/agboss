import { createHash } from "node:crypto";
import type { NodeEvent } from "../flow/observers/execution-event.js";
import type { ToolAnswerWithheldEvent } from "../flow/observers/audit-log.js";
import {
  ExecutionAuditEventKind,
  type ToolAnswerWithheldReason,
  type ToolAnswerWithheldRecord,
} from "../infrastructure/execution-audit-log.repository.js";
import type { AuditLogWriter } from "./execution-leases.js";
import type { HandedOverLease } from "./hand-over-event.js";
import { saved } from "./audit-log-save.js";

/** A tool's answer that was withheld (#1763): the step's event, the tool, the call and why. */
export interface ToolAnswerWithheldReport {
  readonly event: NodeEvent;
  readonly tool: string;
  readonly callId: string;
  readonly reason: ToolAnswerWithheldReason;
}

/** The call as the row names it: a hash, for its id is the model provider's text and nobody has masked it. */
const callHashOf = ({ step, callId }: ToolAnswerWithheldEvent): string =>
  createHash("sha256").update(`${step.idempotencyKey}\0${callId}`).digest("hex");

const withheldRowOf = (event: ToolAnswerWithheldEvent, at: Date): ToolAnswerWithheldRecord => ({
  kind: ExecutionAuditEventKind.ToolAnswerWithheld,
  occurredAt: at.toISOString(),
  tenantId: event.tenantId,
  rootExecutionId: event.rootExecutionId,
  executionId: event.executionId,
  scopeKey: event.scopeKey,
  token: event.token,
  holderInstanceId: event.holderInstanceId,
  tool: event.tool,
  callHash: callHashOf(event),
  reason: event.reason,
  step: {
    nodeId: event.step.nodeId,
    visitNumber: event.step.visitNumber,
    idempotencyKey: event.step.idempotencyKey,
  },
});

/**
 * Its row first, then `onToolAnswerWithheld`; never throws. The row is not masked, unlike the other kinds: a detector may have just
 * failed, and one that fails on every text would leave a row with no tree to find it by. It may
 * therefore hold only what no person can be read from: the tenant, the ids the framework makes (executions, instance, token, the
 * step's key), the names of the code (tool, node) the reason and a hash of the call's id — never a thread, an owner or a text.
 */
export async function recordToolAnswerWithheld(
  events: AuditLogWriter,
  report: ToolAnswerWithheldReport,
  lease: HandedOverLease,
): Promise<void> {
  const { event: step, tool, callId, reason } = report;
  const { scopeKey, token, holderInstanceId } = lease;
  const event = { ...step, tool, callId, reason, scopeKey, token, holderInstanceId };
  await saved(events, withheldRowOf(event, events.clock.now()));
  await events.observer.masked(events.mask).onToolAnswerWithheld(event);
}
