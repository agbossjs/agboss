/**
 * `@agboss/core/testing/contracts` (#481): the core's store contract suites, published — a store
 * that lives outside the core (PostgreSQL, Redis, …) runs them in its own vitest suite and proves
 * it behaves as the built-in in-memory and SQLite stores, which run the very same suites:
 *
 * `executionLeaseContract({ name: "PostgreSQL", instance: (context) => new PgLeases(pool, context.clock, context.application), reset: truncate })`
 *
 * `storeConformance({ name, stores: { executionLease, fencedEffect, … } })` (#526) runs every
 * contract a store set claims in one call and refuses a set that leaves a fencing contract out.
 *
 * `childQueueFairnessContract`, `rootQueueFairnessContract`, `tenantCapContract` (both queues of one backing store, with its leases
 * when it keeps them) and `tenantQueueStateErasureContract` (#1616) are the fair claim's: standalone, for a queue that takes `fairness` — no other contract, `storeConformance` included, runs them.
 *
 * `channelTransportContract({ name, replayWindow?, secretHeader?, harness })` (#1520, #1565) is a channel transport
 * package's: forged and replayed webhooks refused, an answer recorded once as the verified actor (by webhook and with no
 * inbound port), one refused for good acknowledged with a 2xx, one that could not be recorded a 5xx, an answer off the pause's card
 * refused, no start where nobody continues an answer, each lifecycle notice applied once per
 * delivery and on any pod by `event.externalRef`, a replacing send. `FakeTransportApp`, `TRANSPORT_PAUSE` and
 * `TRANSPORT_TENANT` are the contract's fixtures, for the package's own tests.
 *
 * `ragSourceContract({ name, source, documents })` is a knowledge base source's:
 * scope isolation, re-indexing that replaces, `topK`, the signal, the cost.
 *
 * One function per contract; each registers `describe("<contract> contract (<name>)")` with the
 * contract's rules as cases, every case on two instances over one backing store and the suite's
 * `VirtualClock`. Not re-exported by `@agboss/core/testing`: it imports vitest's `describe` / `it`.
 */
export type {
  ContractCaseBody,
  ContractInstances,
  ContractTarget,
  StoreInstanceContext,
} from "./instance-context.js";
export {
  dataMapContract,
  type DataMapCollectionsTarget,
  type DataMapSchemaTarget,
  type DataMapTarget,
} from "./data-map.contract.js";
export { erasureContract } from "./erasure.contract.js";
export {
  tenantQueueStateErasureContract,
  type TenantQueueStateNames,
} from "./tenant-queue-state-erasure.contract.js";
export { tenantCapContract, type TenantCapStores } from "./tenant-cap.contract.js";
export { treeDataProbeContract } from "./tree-data-probe.contract.js";
export type {
  ErasureStores,
  ErasureContractTarget,
  ErasureWorld,
  HeldSnapshotSweep,
  SnapshotSweepHold,
  RawRow,
} from "./erasure-data.js";
export { checkpointSaverContract } from "./checkpoint-saver.contract.js";
export { sealedCheckpointSaverContract } from "./sealed-checkpoint-saver.contract.js";
export { childExecutionQueueContract } from "./child-execution-queue.contract.js";
export {
  childWithdrawalContract,
  type ChildWithdrawalTarget,
} from "./child-withdrawal.contract.js";
export { reflectionRollupContract } from "./reflection-rollup.contract.js";
export type { ReflectionRollupTarget } from "./reflection-rollup-target.js";
export { rootExecutionQueueContract } from "./root-execution-queue.contract.js";
export { childQueueFairnessContract } from "./child-execution-queue-fairness.cases.js";
export { rootQueueFairnessContract } from "./root-execution-queue-fairness.cases.js";
export { costLedgerContract } from "./cost-ledger.contract.js";
export { executionHistoryContract } from "./execution-history.contract.js";
export { executionLeaseContract } from "./execution-lease.contract.js";
export { wakeDemandContract } from "./wake-demand.contract.js";
export {
  splitQueuesContract,
  type SplitQueuesContractTarget,
  type SplitQueueStores,
} from "./split-queues.contract.js";
export type { WakeDemandContractTarget, WakeDemandStores } from "./wake-demand-data.js";
export { threadPruningContract } from "./execution-record-pruning.cases.js";
export { endedTreeMetadataContract } from "./execution-lease-ended-trees.cases.js";
export {
  executionLeaseClusterContract,
  type ClusterLeaseSet,
} from "./execution-lease-cluster.contract.js";
export { executionAuditLogContract } from "./execution-audit-log.contract.js";
export { executionStreamContract } from "./execution-stream.contract.js";
export { experimentContract } from "./experiment.contract.js";
export { scheduleContract } from "./schedule.contract.js";
export { executionRecordContract } from "./execution-record.contract.js";
export {
  executionRecordLeaseContract,
  type ExecutionRecordLeaseTarget,
} from "./execution-record-lease.contract.js";
export {
  fencedEffectContract,
  type FencedEffectBusinessRows,
  type FencedEffectTarget,
} from "./fenced-effect.contract.js";
export { executionTreeContract } from "./execution-tree.contract.js";
export { meshRequestContract } from "./mesh-request.contract.js";
export { a2aTaskContract } from "./a2a-task.contract.js";
export { fileContract } from "./file.contract.js";
export {
  a2aDirectMessageContract,
  type A2ADirectMessageStores,
} from "./a2a-direct-message.contract.js";
export { outboundCallContract, type OutboundCallTarget } from "./outbound-call.contract.js";
export { effectKeyForTesting } from "./effect-key.js";
export { pausedExecutionContract } from "./paused-execution.contract.js";
export { rateLimitContract } from "./rate-limit.contract.js";
export {
  storeConformance,
  type StoreEntry,
  type StoreSet,
  type StoreConformanceOptions,
} from "./store-conformance.js";
export {
  StoreConformanceError,
  type LeftOutContract,
  type StoreConformanceCode,
  type StoreConformanceRule,
  type StoreConformanceErrorOptions,
} from "./store-conformance-check.js";
export type { FencingContractOptions } from "./fencing-gate.js";
export type { InterleavingOptions } from "./explorer/register.js";
export { ragSourceContract } from "./rag-source.contract.js";
export { channelTransportContract } from "./channel-transport.contract.js";
export { FakeTransportApp } from "./channel-transport-app.js";
export {
  TRANSPORT_CHANNEL,
  TRANSPORT_PAUSE,
  TRANSPORT_TENANT,
  TransportDelivery,
  TransportUser,
  type ChannelTransportApp,
  type ChannelTransportContext,
  type ChannelTransportHarness,
  type ChannelTransportTarget,
  type SeenLookup,
  type SeenResume,
  type TransportAnswer,
  type TransportChannel,
  type TransportNotice,
  type TransportPollOutcome,
  type TransportSendAsk,
  type TransportWebhookRequest,
} from "./channel-transport-data.js";
export { StoreCapability } from "./store-capability.js";
export {
  runConformanceSabotage,
  type ConformanceSabotageOptions,
  type SabotageCase,
  type SabotageRun,
} from "./sabotage-run.js";
export { VirtualClock, type VirtualClockOptions } from "../clock.js";
export type {
  ContractReranker,
  RagSourceContractTarget,
  RagContractDocument,
} from "./rag-source-data.js";
