import { z } from "zod";
import { parseTraceparent } from "../tracing/w3c-trace-context.js";
import type { ChildExecutionRecord } from "../flow/runtime/child-records.js";
import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
  type ExecutionTreeSummary,
} from "./execution-history.repository.js";
import {
  ExecutionAuditEventKind,
  IdempotencyRunEventOutcome,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  type ExecutionAuditEventRecord,
} from "./execution-audit-log.repository.js";
import { OutboundCallStatus } from "./outbound-call.repository.js";
import type { OutboundCallRecord } from "./outbound-call-record.js";
import {
  StoredCompensation,
  StoredCostReport,
  StoredError,
  StoredExecutionStep,
  StoredOrigin,
  StoredOutdatedValue,
  StoredScopeValue,
  StoredRagCall,
  StoredToolCall,
  StoredWorkflow,
} from "./stored-record-parts.js";
import { storedCallsShape, storedEndedShape } from "./stored-ended.js";
import { PauseAnswerRecordSchema, readStored, StoredComponent } from "./stored-step.js";

/**
 * A kept `ExecutionHistoryRecord` as a store keeps it as JSON (#401, #934), read whole: every
 * field the type has is checked — a field 0.1.0 already kept is required, one added after is
 * optional (`auditLog`, `outboundCalls`, a cost report's `unknownCalls`) —, the pauses of the
 * record and of its children's, at any depth, are read in the 0.1.1 shape (no old name), and
 * a key the type does not know is dropped. What comes out is the type, asserted nowhere.
 */

const text = z.string();
const count = z.number();
/** What a record and a child share (`ExecutionRecord`, but its children and pauses). */
const executed = {
  path: z.array(text),
  scope: z.array(StoredScopeValue),
  outdatedValues: z.array(StoredOutdatedValue),
  lastError: StoredError.optional(),
  spend: StoredCostReport,
  pauses: z.array(PauseAnswerRecordSchema),
  compensations: z.array(StoredCompensation),
  toolCalls: z.array(StoredToolCall),
  retrievals: z.array(StoredRagCall).default([]),
  ...storedCallsShape,
  steps: z.array(StoredExecutionStep),
  origin: StoredOrigin.optional(),
};

const Child: z.ZodType<ChildExecutionRecord> = z.lazy(() =>
  z.object({ ...storedEndedShape, pauses: executed.pauses, children: z.array(Child) }),
);

const eventBase = {
  occurredAt: text,
  tenantId: text,
  rootExecutionId: text,
  executionId: text,
  scopeKey: text,
  token: count,
  holderInstanceId: text,
};
// #1611: the hex `traceparent` only; a value that is none is read as absent, never a refusal of the row
const traceparent = z
  .string()
  .optional()
  .transform((value) => parseTraceparent(value)?.traceparent)
  .pipe(z.string().optional());
const auditStep = z.object({ nodeId: text, visitNumber: count, idempotencyKey: text });
const origin = z.object({ executionId: text, nodeId: text, visitNumber: count });

/** A row of the audit log (#501): who took a lease over, what was handed over, the effects. */
const StoredAuditEvent: z.ZodType<ExecutionAuditEventRecord> = z.discriminatedUnion("kind", [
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
]);

/** A call that left the system (#505), as the history keeps it. */
const StoredOutboundCall: z.ZodType<OutboundCallRecord> = z.object({
  tenantId: text,
  name: text,
  rootExecutionId: text,
  executionId: text,
  workflow: text,
  target: text,
  operation: text,
  idempotencyKey: text,
  request: text,
  attempt: count,
  attemptOwner: text,
  step: z.object({ nodeId: text, visitNumber: count }),
  status: z.enum(OutboundCallStatus),
  result: text.optional(),
  failure: z.object({ name: text, code: text, message: text }).optional(),
  token: count,
  leaseExecutionId: text,
  businessKey: text.optional(),
  fingerprint: text.optional(),
  businessKeyHash: text.optional(),
  recordedAt: text,
  endedAt: text.optional(),
  attemptStartedAt: text.optional(),
  firstAttemptStartedAt: text.optional(),
  readAt: text.optional(),
});

/** One piece of feedback as the history keeps it (#1030). */
const StoredFeedback: z.ZodType<ExecutionFeedbackEntry> = z.object({
  recordedAt: text,
  score: count,
  kind: text,
  tags: z.array(text),
  comment: text.optional(),
  outcome: text.optional(),
});

/** One anomaly mark as the history keeps it (#1030). */
const StoredAnomaly: z.ZodType<ExecutionAnomalyMark> = z.object({ code: text, markedAt: text });

/** A tree's summary as the history keeps it (#1550): milliseconds and counts, no id. */
const StoredTreeSummary: z.ZodType<ExecutionTreeSummary> = z.object({
  totalUsd: count,
  outputTokens: count,
  totalTokens: count,
  activeDurationMs: count,
  wallDurationMs: count,
  pauseWaitMs: count,
  buildId: text.optional(),
  snapshotHash: text.optional(),
  profile: text.optional(),
});

/** One operator directive as the history keeps it (#1529). */
const StoredSteer: z.ZodType<ExecutionSteerEntry> = z.object({
  steerId: text,
  status: z.enum(ExecutionSteerStatus),
  actor: z.object({ id: text, orgId: text.optional() }).optional(),
  targetAgent: text.optional(),
  createdAt: text.optional(),
  settledAt: text.optional(),
  consumedBy: text.optional(),
  consumedByExecutionId: text.optional(),
});

const StoredHistoryRecord: z.ZodType<ExecutionHistoryRecord> = z.object({
  ...executed,
  executionId: text,
  rootExecutionId: text,
  parentExecutionId: text.optional(),
  threadId: text,
  tenantId: text,
  application: z.object({ name: text, version: text, instanceId: text }),
  workflow: StoredWorkflow,
  status: z.enum(ExecutionHistoryStatus),
  startedAt: text,
  endedAt: text.optional(),
  start: StoredComponent,
  /** A record 0.1.3 wrote with `input: undefined` has no key: `null`, as the writer now keeps it (#1666). */
  input: z.unknown().default(null),
  finish: StoredComponent.optional(),
  output: z.unknown().optional(),
  contexts: z.object({
    tenant: z.record(text, z.unknown()),
    execution: z.record(text, z.unknown()),
  }),
  error: StoredError.optional(),
  checkpointUnreadable: z.literal(true).optional(),
  auditLog: z.array(StoredAuditEvent).optional(),
  outboundCalls: z.array(StoredOutboundCall).optional(),
  feedback: z.array(StoredFeedback),
  anomalies: z.array(StoredAnomaly),
  steers: z.array(StoredSteer).optional(),
  payloadCompacted: z.literal(true).optional(),
  treeSummary: StoredTreeSummary.optional(),
  children: z.array(Child),
});

/** A kept record from the parsed JSON a store holds: read whole, or unreadable (ids, field). */
export const executionHistoryRecordOfJson = (value: unknown): ExecutionHistoryRecord =>
  readStored(StoredHistoryRecord, value, "execution history record", ["executionId", "threadId"]);

/** One audit-log row as a store kept it (parsed JSON), read as the history reads it (#1611: its `traceparent` is the hex or none). */
export const auditEventRecordOfJson = (value: unknown): ExecutionAuditEventRecord =>
  StoredAuditEvent.parse(value);
