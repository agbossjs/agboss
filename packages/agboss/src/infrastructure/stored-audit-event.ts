import { z } from "zod";
import {
  ExecutionAuditEventKind,
  IdempotencyRunEventOutcome,
  HandOverReason,
  ToolAnswerWithheldReason,
  HandOverSite,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  unrecognisedAuditEventOf,
  type ExecutionAuditEventRecord,
} from "./execution-audit-log.repository.js";
import { OutboundCallStatus } from "./outbound-call.repository.js";
import { parseTraceparent } from "../tracing/w3c-trace-context.js";

const text = z.string();
const count = z.number();

const rowBase = { occurredAt: text, tenantId: text, rootExecutionId: text, executionId: text };
const eventBase = {
  ...rowBase,
  scopeKey: text,
  token: count,
  holderInstanceId: text,
};
// #1611: the hex `traceparent` only; a value that is none is read as absent, never a refusal of the row
const traceparent = z
  .unknown()
  .optional()
  .transform((value) => parseTraceparent(value)?.traceparent);
const auditStep = z.object({
  nodeId: text,
  visitNumber: count,
  idempotencyKey: text,
  isForUndo: z.literal(true).optional(),
});
const origin = z.object({
  executionId: text,
  nodeId: text,
  visitNumber: count,
  itemIndex: count.optional(),
});

/** A row of a kind this version writes. */
const KnownAuditEvent = z.discriminatedUnion("kind", [
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.Takeover),
    reason: z.enum(LeaseTakeoverReason),
    previousHolderInstanceId: text.optional(),
    previousToken: count.optional(),
    checkpointId: text.optional(),
    traceparent: traceparent,
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.HandedOver),
    reason: z.enum(HandOverReason),
    site: z.enum(HandOverSite),
    step: auditStep,
    observedToken: count.optional(),
    traceparent: traceparent,
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.IdempotencyRun),
    name: text,
    outcome: z.enum(IdempotencyRunEventOutcome),
    step: auditStep,
    writtenToken: count.optional(),
    replayedFrom: origin.optional(),
    observedToken: count.optional(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.OutboundCall),
    name: text,
    target: text,
    operation: text,
    status: z.enum(OutboundCallStatus),
    attempt: count,
    outcome: z.enum(OutboundCallEventOutcome),
    step: auditStep,
    replayedFrom: origin.optional(),
    supersededBy: count.optional(),
    closedLease: z
      .object({ rootExecutionId: text, leaseExecutionId: text, token: count })
      .optional(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.OutboundCallSettled),
    name: text,
    target: text,
    operation: text,
    idempotencyKey: text,
    attempt: count,
    settledAs: z.enum(["executed", "not-executed"]),
    actor: z.object({ id: text, orgId: text.optional() }).optional(),
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.ToolAnswerWithheld),
    tool: text,
    callHash: text,
    reason: z.enum(ToolAnswerWithheldReason),
    step: auditStep,
  }),
  z.object({
    ...eventBase,
    kind: z.literal(ExecutionAuditEventKind.OutboundCallLeft),
    name: text,
    target: text,
    operation: text,
    idempotencyKey: text,
    attempt: count,
    step: z.object({ nodeId: text, visitNumber: count }),
  }),
  z.object({
    ...rowBase,
    kind: z.literal(ExecutionAuditEventKind.Forked),
    forkExecutionId: text,
    mode: z.enum(["live", "dry-run"]),
    forkedFromStep: z.object({ nodeId: text, visitNumber: count }),
    actor: z.object({ id: text, orgId: text.optional() }).optional(),
  }),
  z.object({
    ...rowBase,
    kind: z.literal(ExecutionAuditEventKind.Unrecognised),
    recordedKind: text,
  }),
]);

/** What a row of any kind has at least. */
const AnyAuditEvent = z.looseObject({ ...rowBase, kind: text });

/** A row of the audit log (#501): who took a lease over, what was handed over, the effects, the forks. */
export const StoredAuditEvent: z.ZodType<ExecutionAuditEventRecord> = AnyAuditEvent.transform(
  (row) => unrecognisedAuditEventOf(row) ?? KnownAuditEvent.parse(row),
);

/** One audit-log row as a store kept it (parsed JSON), read as the history reads it (#1611: its `traceparent` is the hex or none). */
export const auditEventRecordOfJson = (value: unknown): ExecutionAuditEventRecord =>
  StoredAuditEvent.parse(value);
