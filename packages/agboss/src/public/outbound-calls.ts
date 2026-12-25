// calls that leave the system (#505): the store's contract, its in-memory default, the service,
// its verdicts and outcome, its settings
// (the rows only its store reads — claim, state, lease, … — are in `@agboss/core/stores`, #890; an
// intent and its step are what a record an application reads is made of)
export {
  OutboundCallRepository,
  OutboundCallStatus,
  type OutboundCallFailure,
  type OutboundCallCost,
  type OutboundCallIntent,
  type OutboundCallPage,
  type OutboundCallRecord,
  type OutboundCallActor,
  type OutboundCallSettledAs,
  type OutboundCallSettlement,
  type OutboundCallStep,
} from "../infrastructure/outbound-call.repository.js";
export type {
  OutboundCallLeftRecord,
  OutboundCallReliance,
  OutboundCallSettledRecord,
} from "../infrastructure/outbound-call-record.js";
export { InMemoryOutboundCallRepository } from "../infrastructure/in-memory-outbound-call.repository.js";
export {
  OutboundCallSendStatus,
  type OutboundCall,
  type OutboundCallLookup,
  type IdempotencySendOptions,
  type OutboundCallOutcome,
} from "../app/idempotency.js";
export type { OutboundCallPart } from "../app/outbound-call-errors.js";
export {
  OutboundRecovery,
  Reconciliation,
  ReconciliationVerdict,
  type CompletedReconciliation,
  type LookupRecovery,
  type NotExecutedReconciliation,
  type ReplayRecovery,
  type UnknownReconciliation,
} from "../app/outbound-recovery.js";
export type { OnUnknownOutcome } from "../app/outbound-call-types.js";
