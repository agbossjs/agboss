/**
 * The ready SQLite implementations of the infrastructure contracts (#265), each enabled only by
 * listing it in `@Application({ providers })`, and the queue of children on any instance
 * (#333 PR 2), and the audit log (#501). `node:sqlite` is loaded only when a connection opens.
 */
export {
  ExecutionAuditEventKind,
  ExecutionAuditLogRepository,
  IdempotencyRunEventOutcome,
  HandOverReason,
  HandOverSite,
  LeaseTakeoverReason,
  type ExecutionAuditEventBase,
  type ExecutionAuditEventRecord,
  type IdempotencyRunRecord,
  OutboundCallEventOutcome,
  type OutboundCallEventRecord,
  type OutboundCallClosedLease,
  type AuditEventStep,
  type LeaseTakeoverRecord,
  type StepHandedOverRecord,
  type EndedTree,
} from "../infrastructure/execution-audit-log.repository.js";
export {
  routeSignatureOf,
  type ExecutionHistorySearch,
} from "../infrastructure/execution-history-search.js";
// the status history of a thread (#1341d): `app.getStatusHistory`
export {
  StatusTrigger,
  ThreadStatus,
  type NewStatusTransition,
  type StatusContext,
  type ThreadStatusTransition,
} from "../turns/index.js";
// erasure by key (#1471): what a lease store keeps of a request, and what a store executes
export {
  ErasureKind,
  ErasureStatus,
  isActorKeyBound,
  isActorPauseSource,
  isAnonymisable,
  type ActorAnonymisation,
  type ActorKeyBound,
  type ActorOpen,
  type ActorOpenPause,
  type ActorPauseSource,
  type ActorRewriteRecord,
  type AnonymisableStore,
  type ErasableStore,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
  type ErasureReach,
  type ErasureScope,
  type ErasureSelector,
  type ErasureTarget,
  type ReachedRun,
  type ScopedTree,
  type ScopedTreePage,
  type ScrubbableStore,
  type StorageScrub,
  type StoreErasure,
  type TreeKeys,
} from "../infrastructure/execution-erasure.js";
export { ActorKeyring, type ActorKeyRoots } from "../infrastructure/actor-keys.js";
// whether a store still holds an ended tree's data: what the GC of fence rows asks (#1689)
export type { HoldsDataOfEach, ProbedTree } from "../infrastructure/tree-data-probe.js";
export type { TreeDataProbe } from "../infrastructure/tree-data-probe.js";
export { TreeGone, type ClaimedExecution } from "../infrastructure/tree-gone.js";
export type { IsSweepOver } from "../infrastructure/expiry.js";
// the framework's hold on a tree (#1458)
export {
  heldCursorOf,
  heldCursorParsed,
  HoldReason,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
} from "../infrastructure/execution-hold.js";
export type { HoldShift } from "../infrastructure/pause-hold-shift.js";
// an operator's pending directive on a tree (#1529)
export type {
  PendingSteer,
  SteerClaim,
  SteerRecorded,
  SteerRecording,
  SteerTransition,
} from "../infrastructure/execution-steer.js";
export type {
  CancelRequestArgs,
  CancelRequestOptions,
  PauseMarks,
  PauseRequest,
  StopMark,
  TreeMarks,
} from "../infrastructure/execution-lease.repository.js";
export type { ExecutionRecordStatusQuery } from "../infrastructure/execution-record.repository.js";
export {
  ChildExecutionQueueRepository,
  type ChildExecutionEnd,
  type ChildExecutionQueueCounts,
  type ChildExecutionQueueWatch,
  type QueuedChildExecution,
} from "../infrastructure/child-execution-queue.repository.js";
export type { ChildClaimEligibility, ChildClaimEntry } from "../infrastructure/child-claim.js";
export { SqliteCostLedgerRepository } from "../infrastructure/sqlite/sqlite-cost-ledger.repository.js";
export type { LedgerKey } from "../finops/ledger-mark.js";
// the store helpers of the ledger (#817, #869) are in `@agboss/core/stores` (#890)
export { SqliteExecutionLeaseRepository } from "../infrastructure/sqlite/sqlite-execution-lease.repository.js";
export { SqliteExecutionRecordRepository } from "../infrastructure/sqlite/sqlite-execution-record.repository.js";
export { SqliteExecutionAuditLogRepository } from "../infrastructure/sqlite/sqlite-execution-lease.repository.js";
export { SqliteExecutionHistoryRepository } from "../infrastructure/sqlite/sqlite-execution-history.repository.js";
export { SqliteExecutionTreeRepository } from "../infrastructure/sqlite/sqlite-execution-tree.repository.js";
export { SqlitePausedExecutionRepository } from "../infrastructure/sqlite/sqlite-paused-execution.repository.js";
export { SqliteRateLimitRepository } from "../infrastructure/sqlite/sqlite-rate-limit.repository.js";
export { SqliteFencedEffectRepository } from "../infrastructure/sqlite/sqlite-fenced-effect.repository.js";
export { SqliteOutboundCallRepository } from "../infrastructure/sqlite/sqlite-outbound-call.repository.js";
export { SqliteChildExecutionQueueRepository } from "../infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
// what a store class declares (#526, #825): its backend and how it checks the lease
export type { StoreDescriptor } from "../infrastructure/execution-lease.repository.js";
// what a store class declares about personal data (#1470): the data map of its rows
export { DataKey, DataKind, ErasureAction, NO_DATA } from "../infrastructure/data-map.js";
export type { DataMap, DataMapCollection } from "../infrastructure/data-map.js";
// the idempotent effect (#500, #1317): the service an app injects, the store's contract, its outcome
// and the in-memory store (the key and its helpers are in `@agboss/core/stores`)
export { Idempotency } from "../app/idempotency.js";
export type { IdempotencyKeyChoice, IdempotencyRunOptions } from "../app/idempotency-types.js";
export {
  FencedEffectRepository,
  IdempotencyRunStatus,
  type FencedEffectOrigin,
  type IdempotencyRunOutcome,
  type FencedEffectWork,
  type JsonPrimitive,
  type JsonValue,
} from "../infrastructure/fenced-effect.repository.js";
export { InMemoryFencedEffectRepository } from "../infrastructure/in-memory-fenced-effect.repository.js";
// every type an infrastructure contract's members name (#511 AC4, tests/public-api/contract-types):
// a store outside the core implements the contract with these, never derives them from the class
export type {
  ExpectedThread,
  NewSummary,
  NewTurn,
  PinnedRun,
  Summary,
  Turn,
  TurnOutcome,
  TurnStatus,
  TurnStep,
} from "../turns/index.js";
export * from "./build-store-types.js";
export {
  CostCategory,
  CostSource,
  type CostLine,
  type CostReport,
  type TokenUsage,
} from "../finops/usage.js";
// a usage record's one ledger state (#817) and what a ledger saves
export {
  LedgerState,
  ledgerMarkOf,
  type LedgerMark,
  type RecordedElsewhereLedgerMark,
  type WrittenLedgerMark,
} from "../finops/ledger-mark.js";
export type { LedgerEntry } from "../infrastructure/cost-ledger.repository.js";
// the sum a ledger adds to its counters (#521): stores outside the core use the core's own
export { totalCost } from "../finops/usage.js";
export type { CompensationEntry } from "../flow/compensation.js";
export type { ScopeRecords } from "../flow/runtime/records.js";
export type { WaitingPause } from "../pause/types.js";
export type { Compacted } from "../run/compaction.js";
export type { ExecutionData } from "../run/types.js";
export type { Brand } from "../types/brand.js";
// calls that leave the system (#505): the store's contract, its in-memory default, the service,
// its verdicts and outcome, its settings
// (the rows only its store reads — claim, state, lease, … — are in `@agboss/core/stores`, #890; an
// intent and its step are what a record an application reads is made of)
export {
  OutboundCallRepository,
  OutboundCallStatus,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallPage,
  type OutboundCallRecord,
  type OutboundCallStep,
} from "../infrastructure/outbound-call.repository.js";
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
// #859, #1316: the files a step keeps and reads (infrastructure, listed in `@Application({ providers })`)
export {
  FileRepository,
  type FileKey,
  type FileMetadata,
  type FileOwner,
  type FileOrphanSweep,
  type FileOwnerCompletion,
  type FileSweep,
  type NewFile,
} from "../infrastructure/file.repository.js";
export { StreamRetention, type RetentionOptions } from "../application/retention.js";
export type { ExecutionStreamRetention } from "../application/retention-stream.js";

// budgets limit dollars and tokens (#1318)
export { BudgetUnit, type DeclaredLimits } from "../budgets/budget.js";
export type { BudgetLimit, BudgetUsage } from "../infrastructure/cost-ledger.repository.js";
