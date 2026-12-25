import {
  ExecutionAuditEventKind,
  HandOverReason,
  HandOverSite,
  IdempotencyRunEventOutcome,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  ToolAnswerWithheldReason,
  type ExecutionAuditEventRecord,
  type ExecutionForkedRecord,
  type IdempotencyRunRecord,
  type LeaseAuditEventBase,
  type OutboundCallEventRecord,
  type ToolAnswerWithheldRecord,
} from "../../infrastructure/execution-audit-log.repository.js";
import type {
  OutboundCallLeftRecord,
  OutboundCallSettledRecord,
} from "../../infrastructure/outbound-call-record.js";
import { OutboundCallStatus } from "../../infrastructure/outbound-call.repository.js";

/** Shared row fixtures for `execution-audit-log-kinds.cases.ts`. */

export const NINE = "2026-01-05T09:00:00.000Z";
/** The hex `traceparent` a takeover or hand-over row may carry (#1611): never a `tracestate`. */
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

const base = (token: number): Omit<LeaseAuditEventBase, "kind"> => ({
  occurredAt: NINE,
  tenantId: "default",
  rootExecutionId: "root-1",
  executionId: "root-1",
  scopeKey: "default:root-1",
  token,
  holderInstanceId: "instance-2",
});

const STEP = { nodeId: "charge-action", visitNumber: 2, idempotencyKey: "root-1:charge-action:2" };
const OTHER_STEP = { executionId: "root-0", nodeId: "charge-action", visitNumber: 1 };

/** Every takeover reason; the first with each optional field, the others with none. */
export const TAKEOVERS: readonly ExecutionAuditEventRecord[] = Object.values(
  LeaseTakeoverReason,
).map((reason, index) => ({
  ...base(index + 2),
  kind: ExecutionAuditEventKind.Takeover,
  reason,
  ...(index === 0
    ? {
        previousHolderInstanceId: "instance-1",
        previousToken: 1,
        checkpointId: "checkpoint-7",
        traceparent: TRACEPARENT,
      }
    : {}),
}));

/** Every hand-over reason at every site, the odd ones with the token the system saw. */
export const HAND_OVERS: readonly ExecutionAuditEventRecord[] = Object.values(
  HandOverReason,
).flatMap((reason) =>
  Object.values(HandOverSite).map((site, index) => ({
    ...base(1),
    kind: ExecutionAuditEventKind.HandedOver,
    reason,
    site,
    step: STEP,
    ...(index % 2 === 1 ? { observedToken: 2, traceparent: TRACEPARENT } : {}),
  })),
);

/** A fenced-effect row of `outcome`, with the fields that outcome carries. */
export const effectRow = (outcome: IdempotencyRunEventOutcome): IdempotencyRunRecord => ({
  ...base(2),
  kind: ExecutionAuditEventKind.IdempotencyRun,
  name: "charge",
  outcome,
  step: STEP,
  ...(outcome === IdempotencyRunEventOutcome.Replayed
    ? { writtenToken: 1, replayedFrom: OTHER_STEP }
    : {}),
  ...(outcome === IdempotencyRunEventOutcome.Refused ? { observedToken: 3 } : {}),
});

const STATUS_OF: Readonly<Record<OutboundCallEventOutcome, OutboundCallStatus>> = {
  [OutboundCallEventOutcome.Recorded]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.Sent]: OutboundCallStatus.Completed,
  [OutboundCallEventOutcome.Replayed]: OutboundCallStatus.Completed,
  [OutboundCallEventOutcome.Reconciled]: OutboundCallStatus.Completed,
  [OutboundCallEventOutcome.NotSent]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.Unknown]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.Failed]: OutboundCallStatus.Failed,
  [OutboundCallEventOutcome.Ambiguous]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.AttemptSuperseded]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.Joined]: OutboundCallStatus.Completed,
  [OutboundCallEventOutcome.LeaseClosed]: OutboundCallStatus.Completed,
  [OutboundCallEventOutcome.Cancelled]: OutboundCallStatus.Pending,
  [OutboundCallEventOutcome.AnsweredAfterSettlement]: OutboundCallStatus.Completed,
};

/** An outbound-call row of `outcome`, with the fields that outcome carries (#508). */
export const callRow = (outcome: OutboundCallEventOutcome): OutboundCallEventRecord => ({
  ...base(2),
  kind: ExecutionAuditEventKind.OutboundCall,
  name: "charge",
  target: "payments",
  operation: "charge",
  status: STATUS_OF[outcome],
  attempt: 2,
  outcome,
  step: STEP,
  ...(outcome === OutboundCallEventOutcome.Replayed ? { replayedFrom: OTHER_STEP } : {}),
  ...(outcome === OutboundCallEventOutcome.AttemptSuperseded ? { supersededBy: 3 } : {}),
  ...(outcome === OutboundCallEventOutcome.LeaseClosed
    ? { closedLease: { rootExecutionId: "root-0", leaseExecutionId: "root-0", token: 4 } }
    : {}),
});

/** A withheld tool answer (#1763): the tool, the call and why. */
const withheldRow = (reason: ToolAnswerWithheldReason): ToolAnswerWithheldRecord => ({
  ...base(2),
  kind: ExecutionAuditEventKind.ToolAnswerWithheld,
  tool: "pay-tool",
  callHash: "5f".repeat(32),
  reason,
  step: STEP,
});

export const WITHHELD = Object.values(ToolAnswerWithheldReason).map(withheldRow);

/** The forks of a tree (#1621), live by an operator under a pseudonym and a dry run by nobody named: no lease on either. */
export const FORKS: readonly ExecutionForkedRecord[] = (["live", "dry-run"] as const).map(
  (mode) => ({
    kind: ExecutionAuditEventKind.Forked,
    occurredAt: NINE,
    tenantId: "default",
    rootExecutionId: "root-1",
    executionId: "root-1",
    forkExecutionId: `fork-${mode}`,
    mode,
    forkedFromStep: { nodeId: "charge-action", visitNumber: 2 },
    ...(mode === "live" ? { actor: { id: "anon:7f3a", orgId: "anon-org:91bc" } } : {}),
  }),
);

export const EFFECTS = Object.values(IdempotencyRunEventOutcome).map(effectRow);

/** An operator's word on a call (#1843), with who said so and without. */
const settledRow = (actor?: OutboundCallSettledRecord["actor"]): OutboundCallSettledRecord => ({
  ...base(2),
  kind: ExecutionAuditEventKind.OutboundCallSettled,
  name: "charge",
  target: "payments",
  operation: "charge",
  idempotencyKey: "wire-key-1",
  attempt: 1,
  settledAs: actor === undefined ? "executed" : "not-executed",
  ...(actor === undefined ? {} : { actor }),
});

/** A call a cancelled execution left of unknown outcome (#1843). */
const LEFT: OutboundCallLeftRecord = {
  ...base(2),
  kind: ExecutionAuditEventKind.OutboundCallLeft,
  name: "charge",
  target: "payments",
  operation: "charge",
  idempotencyKey: "wire-key-1",
  attempt: 2,
  step: { nodeId: "pay-action", visitNumber: 1 },
};

export const CALLS: readonly ExecutionAuditEventRecord[] = [
  ...Object.values(OutboundCallEventOutcome).map(callRow),
  settledRow(),
  settledRow({ id: "anon:1" }),
  settledRow({ id: "anon:1", orgId: "anon-org:2" }),
  LEFT,
];
