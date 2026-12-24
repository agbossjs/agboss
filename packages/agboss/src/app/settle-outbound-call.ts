import { errorRecordOf } from "../core/error-record.js";
import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import { auditActorOf } from "../infrastructure/actor-keys.js";
import type { Clock } from "../infrastructure/clock.js";
import {
  ExecutionAuditEventKind,
  type ExecutionAuditLogRepository,
} from "../infrastructure/execution-audit-log.repository.js";
import { shownCallOf } from "../infrastructure/fenced-effect-key.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import {
  OutboundCallStatus,
  type OutboundCallEnding,
  type OutboundCallRecord,
  type OutboundCallRepository,
  type OutboundCallSettlement,
} from "../infrastructure/outbound-call.repository.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import {
  inFlightError,
  notExecutedError,
  notFoundError,
  notPendingError,
  payloadTooLargeError,
} from "./outbound-call-errors.js";
import { RESULT_NOT_STORED } from "./outbound-call-parts.js";
import { scopeKeyOf } from "./lease-lost.js";
import { checkedSettleRequest } from "./settle-request.js";
import type { SettleOutboundCallRequest } from "./settle-types.js";
import { kilobytes, type Bytes } from "../units/index.js";

/**
 * `app.settleOutboundCall` (#1843), loaded with its first call: an operator says what became of a call left
 * pending. One compare-and-set on the call as it was read, so that of a settlement, a reconciliation, a new
 * attempt and another settlement one wins; no lease is taken, no run is touched and the other system is never
 * asked. What an operator gives is masked by the calling workflow's PII policies before it is kept.
 */

/** What a settlement reads and writes. */
export interface SettleSurface {
  readonly outboundCalls: OutboundCallRepository;
  readonly auditLog: Pick<ExecutionAuditLogRepository, "save">;
  readonly clock: Pick<Clock, "now">;
  readonly log: FrameworkLog;
  readonly keyring: ActorKeyring | undefined;
  /** This instance, as the audit log names it. */
  readonly instanceId: string;
  /** The mask of a workflow, by its name; every workflow's together for one the application no longer lists. */
  readonly maskOf: (workflow: string) => ObservabilityMask | undefined;
}

/** The largest result an operator may give: the default of a call's own (`maxPayloadSize`). */
const LARGEST_RESULT: Bytes = kilobytes(64);

type Settling = ReturnType<typeof checkedSettleRequest>;

/** What the errors name of a call. */
const factsOf = (call: OutboundCallRecord) => ({
  call: call.name,
  target: call.target,
  operation: call.operation,
  idempotencyKey: call.idempotencyKey,
});

/** The tenant's call, still pending, its attempt past its `timeout`: the only one an operator may settle. */
async function pendingCallOf(
  surface: SettleSurface,
  { tenantId, id }: Settling,
): Promise<OutboundCallRecord> {
  const found = await surface.outboundCalls.findByTenantIdAndIdempotencyKey(tenantId, id);
  if (found === undefined) throw notFoundError(id);
  if (found.status !== OutboundCallStatus.Pending)
    throw notPendingError({ ...factsOf(found), status: found.status });
  const startedAt = Date.parse(found.attemptStartedAt ?? found.recordedAt);
  if (startedAt + (found.timeout ?? 0) > surface.clock.now().getTime())
    throw inFlightError(factsOf(found));
  return found;
}

/** The result an operator gave, as the store keeps it; a marker for "carried out, its result not given". */
async function settledResultOf(
  call: OutboundCallRecord,
  result: unknown,
  mask: ObservabilityMask | undefined,
): Promise<string> {
  if (result === undefined)
    return JSON.stringify({ [RESULT_NOT_STORED]: "outbound-call.settled-without-result" });
  const text = JSON.stringify(mask === undefined ? result : await mask.value(result));
  const size = Buffer.byteLength(text, "utf8") as Bytes;
  if (size > LARGEST_RESULT)
    throw payloadTooLargeError({
      call: call.name,
      part: "result",
      size,
      maxPayloadSize: LARGEST_RESULT,
    });
  return text;
}

/** How the call ends by an operator's word. */
async function endingOf(
  call: OutboundCallRecord,
  { outcome, result }: Settling,
  mask: ObservabilityMask | undefined,
): Promise<OutboundCallEnding> {
  if (outcome === "executed")
    return {
      status: OutboundCallStatus.Completed,
      result: await settledResultOf(call, result, mask),
    };
  const { name, code, message } = errorRecordOf(notExecutedError(factsOf(call)));
  return { status: OutboundCallStatus.Failed, failure: { name, code, message } };
}

/** The settlement's row: who, by a pseudonym, and what; neither the reason nor the result. Its loss is an error in the log. */
async function audited(
  surface: SettleSurface,
  call: OutboundCallRecord,
  { tenantId, outcome, actor }: Settling,
): Promise<void> {
  const named = auditActorOf(surface.keyring, tenantId, actor);
  try {
    await surface.auditLog.save({
      kind: ExecutionAuditEventKind.OutboundCallSettled,
      occurredAt: surface.clock.now().toISOString(),
      tenantId,
      rootExecutionId: call.rootExecutionId,
      executionId: call.executionId,
      scopeKey: scopeKeyOf(tenantId, call.leaseExecutionId),
      token: call.token,
      holderInstanceId: surface.instanceId,
      name: call.name,
      target: call.target,
      operation: call.operation,
      idempotencyKey: call.idempotencyKey,
      attempt: call.attempt,
      settledAs: outcome,
      ...(named === undefined ? {} : { actor: named }),
    });
  } catch (error) {
    const { code } = errorRecordOf(error);
    const text = `outbound call "${call.name}" (${call.operation} on ${call.target}, key ${call.idempotencyKey}) was settled as ${outcome}, but the audit log could not keep it (${code}): who settled it and why is kept with the call`;
    surface.log.error("audit-log.failed", text, { executionId: call.executionId, tenantId });
  }
}

/** The masked text of an operator's reason. */
const maskedReason = async (
  reason: string,
  mask: ObservabilityMask | undefined,
): Promise<string> => (mask === undefined ? reason : String(await mask.traceData(reason)));

/** Settles one pending call of a tenant; the call as it is kept from then on. */
export async function settleOutboundCallIn(
  surface: SettleSurface,
  request: SettleOutboundCallRequest & { readonly tenantId?: string },
): Promise<OutboundCallRecord> {
  const asked = checkedSettleRequest(request);
  const call = await pendingCallOf(surface, asked);
  const mask = surface.maskOf(call.workflow);
  const { id, orgId } = asked.actor;
  const now = surface.clock.now();
  const settlement: OutboundCallSettlement = {
    outcome: asked.outcome,
    settledAt: now.toISOString(),
    actor: orgId === undefined ? { id } : { id, orgId },
    reason: await maskedReason(asked.reason, mask),
  };
  const ending = await endingOf(call, asked, mask);
  const { status, attempt, attemptOwner, idempotencyKey } = call;
  const isSettled = await surface.outboundCalls.settle({
    tenantId: asked.tenantId,
    idempotencyKey,
    expected: { status, attempt, attemptOwner },
    ending,
    settlement,
    expiresAt: typeof call.ttl === "number" ? new Date(now.getTime() + call.ttl) : null,
  });
  // somebody was first: what they made of it, by a new read — or a new attempt, which is in flight
  if (!isSettled) {
    await pendingCallOf(surface, asked);
    throw inFlightError(factsOf(call));
  }
  await audited(surface, call, asked);
  return shownCallOf({ ...call, ...ending, endedAt: settlement.settledAt, settlement });
}
