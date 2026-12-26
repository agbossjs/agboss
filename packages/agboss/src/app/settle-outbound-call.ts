import { errorRecordOf } from "../core/error-record.js";
import type { ActorKeyring } from "../infrastructure/actor-keys.js";
import { auditActorOf } from "../infrastructure/actor-keys.js";
import type { Clock } from "../infrastructure/clock.js";
import type { CostLedgerRepository } from "../infrastructure/cost-ledger.repository.js";
import { bookSettledCallPrice as booked } from "./settle-price-booking.js";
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
 * asked. An operator whose word was kept and whose answer was lost says it again and gets the call as kept, never "somebody
 * was first". What an operator gives is masked by the calling workflow's PII policies before it is kept.
 */

/** What a settlement reads and writes. */
export interface SettleSurface {
  readonly outboundCalls: OutboundCallRepository;
  readonly auditLog: Pick<ExecutionAuditLogRepository, "save">;
  /** Optional cost ledger: books a call's declared price once when settled as executed (#1843). */
  readonly costLedger?: Pick<CostLedgerRepository, "saveAll"> | undefined;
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

/** The tenant's call. */
async function callOf(
  surface: SettleSurface,
  { tenantId, id }: Settling,
): Promise<OutboundCallRecord> {
  const found = await surface.outboundCalls.findByTenantIdAndIdempotencyKey(tenantId, id);
  if (found === undefined) throw notFoundError(id);
  return found;
}

/** Only a call that is pending, its attempt past its `timeout`, may be settled. */
function assertPending(surface: SettleSurface, found: OutboundCallRecord): void {
  if (found.status !== OutboundCallStatus.Pending)
    throw notPendingError({ ...factsOf(found), status: found.status });
  const startedAt = Date.parse(found.attemptStartedAt ?? found.recordedAt);
  if (startedAt + (found.timeout ?? 0) > surface.clock.now().getTime())
    throw inFlightError(factsOf(found));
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
  occurredAt: string,
): Promise<void> {
  const named = auditActorOf(surface.keyring, tenantId, actor);
  try {
    await surface.auditLog.save({
      kind: ExecutionAuditEventKind.OutboundCallSettled,
      occurredAt,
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

/** What an operator says, as the call keeps it. */
type SettledActor = NonNullable<OutboundCallSettlement["actor"]>;
interface Word {
  readonly settlement: OutboundCallSettlement & { readonly actor: SettledActor };
  readonly ending: OutboundCallEnding;
}

/** Whether the call was settled by this very operator, with this outcome and reason: as they are kept, after masking. */
function isTheirs(settlement: OutboundCallSettlement, word: Word): boolean {
  const { outcome, actor, reason } = word.settlement;
  const isSameActor = settlement.actor?.id === actor.id && settlement.actor.orgId === actor.orgId;
  return isSameActor && settlement.outcome === outcome && settlement.reason === reason;
}

/** Whether the call still ends as the word said: a late answer of the other system may have taken its place since. */
const isAsSaid = ({ status, result }: OutboundCallRecord, { ending }: Word): boolean =>
  status === ending.status && Reflect.get(ending, "result") === result;

/** Keeps the word while the call is as it was read; `false`: somebody was first, or it was kept without an answer. */
async function kept(
  surface: SettleSurface,
  { tenantId }: Settling,
  call: OutboundCallRecord,
  { settlement, ending }: Word,
): Promise<boolean> {
  const { status, attempt, attemptOwner, idempotencyKey, ttl } = call;
  const endedAt = Date.parse(settlement.settledAt);
  return surface.outboundCalls.settle({
    tenantId,
    idempotencyKey,
    expected: { status, attempt, attemptOwner },
    ending,
    settlement,
    expiresAt: typeof ttl === "number" ? new Date(endedAt + ttl) : null,
  });
}

/**
 * What became of a word that was not kept now: it was before, its answer lost on the way (a commit nobody heard of, a cut
 * connection), so the call as it is kept; else somebody was first, or another answer took its place since.
 */
async function saidAgain(
  surface: SettleSurface,
  asked: Settling,
  word: Word,
): Promise<OutboundCallRecord> {
  const now = await callOf(surface, asked);
  if (now.settlement !== undefined && isTheirs(now.settlement, word)) {
    // its audit row and price booking may be lost with the answer: written again idempotently
    await booked(surface, now, now.settlement.outcome, now.settlement.settledAt);
    await audited(surface, now, asked, now.settlement.settledAt);
    if (isAsSaid(now, word)) return shownCallOf(now);
  }
  assertPending(surface, now);
  // a new attempt
  throw inFlightError(factsOf(now));
}

/** Settles one pending call of a tenant; the call as it is kept from then on. */
export async function settleOutboundCallIn(
  surface: SettleSurface,
  request: SettleOutboundCallRequest & { readonly tenantId?: string },
): Promise<OutboundCallRecord> {
  const asked = checkedSettleRequest(request);
  const call = await callOf(surface, asked);
  if (call.settlement === undefined) assertPending(surface, call);
  const mask = surface.maskOf(call.workflow);
  const { id, orgId } = asked.actor;
  const settlement: Word["settlement"] = {
    outcome: asked.outcome,
    settledAt: surface.clock.now().toISOString(),
    actor: orgId === undefined ? { id } : { id, orgId },
    reason: await maskedReason(asked.reason, mask),
  };
  const word = { settlement, ending: await endingOf(call, asked, mask) };
  if (call.settlement === undefined && (await kept(surface, asked, call, word))) {
    await booked(surface, call, settlement.outcome, settlement.settledAt);
    await audited(surface, call, asked, settlement.settledAt);
    return shownCallOf({ ...call, ...word.ending, endedAt: settlement.settledAt, settlement });
  }
  return saidAgain(surface, asked, word);
}
