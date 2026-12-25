import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import type { ChildExecutionQueueRepository } from "../../infrastructure/child-execution-queue.repository.js";
import type { RootExecutionQueueRepository } from "../../infrastructure/root-execution-queue.repository.js";
import type { CostLedgerRepository } from "../../infrastructure/cost-ledger.repository.js";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import type { ScheduleRepository } from "../../infrastructure/schedule.repository.js";
import type { ExecutionStreamRepository } from "../../infrastructure/execution-stream.repository.js";
import type { ExperimentRepository } from "../../infrastructure/experiment.repository.js";
import type { ExecutionAuditLogRepository } from "../../infrastructure/execution-audit-log.repository.js";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import type { ExecutionRecordRepository } from "../../infrastructure/execution-record.repository.js";
import type { ExecutionTreeRepository } from "../../infrastructure/execution-tree.repository.js";
import type { MeshRequestRepository } from "../../infrastructure/mesh-request.repository.js";
import type { A2ATaskRepository } from "../../infrastructure/a2a-task.repository.js";
import type { PausedExecutionRepository } from "../../infrastructure/paused-execution.repository.js";
import type { RateLimitRepository } from "../../infrastructure/rate-limit.repository.js";
import { checkpointSaverContract } from "./checkpoint-saver.contract.js";
import {
  childWithdrawalContract,
  type ChildWithdrawalTarget,
} from "./child-withdrawal.contract.js";
import { childExecutionQueueContract } from "./child-execution-queue.contract.js";
import { reflectionRollupContract } from "./reflection-rollup.contract.js";
import type { ReflectionRollupTarget } from "./reflection-rollup-target.js";
import { rootExecutionQueueContract } from "./root-execution-queue.contract.js";
import { costLedgerContract } from "./cost-ledger.contract.js";
import { executionHistoryContract } from "./execution-history.contract.js";
import { executionAuditLogContract } from "./execution-audit-log.contract.js";
import { scheduleContract } from "./schedule.contract.js";
import { executionStreamContract } from "./execution-stream.contract.js";
import { experimentContract } from "./experiment.contract.js";
import { executionLeaseContract } from "./execution-lease.contract.js";
import { executionRecordContract } from "./execution-record.contract.js";
import {
  executionRecordLeaseContract,
  type ExecutionRecordLeaseTarget,
} from "./execution-record-lease.contract.js";
import { executionTreeContract } from "./execution-tree.contract.js";
import type { FencedEffectTarget } from "./fenced-effect-data.js";
import { registerFencedEffectContract } from "./fenced-effect.contract.js";
import { optOutOf } from "./fencing-gate.js";
import { meshRequestContract } from "./mesh-request.contract.js";
import { a2aTaskContract } from "./a2a-task.contract.js";
import { fileContract } from "./file.contract.js";
import {
  a2aDirectMessageContract,
  type A2ADirectMessageStores,
} from "./a2a-direct-message.contract.js";
import type { FileRepository } from "../../infrastructure/file.repository.js";
import type { OutboundCallTarget } from "./outbound-call-data.js";
import { registerOutboundCallContract } from "./outbound-call.contract.js";
import { pausedExecutionContract } from "./paused-execution.contract.js";
import { rateLimitContract } from "./rate-limit.contract.js";
import type { ContractTarget, StoreInstanceContext } from "./instance-context.js";
import { checkStoreSet, type LeftOutContract } from "./store-conformance-check.js";
import { registerInterleavings, type InterleavingOptions } from "./explorer/register.js";
import { registerInterleavingsOff } from "./explorer/floor.js";
import type { ErasureContractTarget } from "./erasure-data.js";
import { registerErasure } from "./store-set-erasure.js";
import { registerStoreSet } from "./store-set.cases.js";
import type { StoreCapability } from "./store-capability.js";

/**
 * `storeConformance` (#526): one call that runs every contract a store set claims — the same
 * suites the core's in-memory and SQLite stores run, each as `<contract> (<name>)` — and the
 * `store set (<name>)` cases (each fencing store and the records declare their backend, a fencing store the one of its lease store).
 * A set with a lease store must give its fenced-effect, outbound-call and audit-log stores too, or
 * say it has none (`without`): a missing fencing contract fails the file, named
 * (`StoreConformanceError`), before any case runs.
 */

/** One store of the set: how one instance builds it, and optionally its own reset and close. */
export type StoreEntry<TStore> =
  | ((context: StoreInstanceContext) => TStore | Promise<TStore>)
  | Omit<ContractTarget<TStore>, "name">;

/** The stores a set claims, by contract: give each one the set has. */
export interface StoreSet {
  readonly checkpointSaver?: StoreEntry<BaseCheckpointSaver>;
  readonly childExecutionQueue?: StoreEntry<ChildExecutionQueueRepository>;
  /** The child queue with the lease store of its database beside it (#1897). */
  readonly childWithdrawal?: StoreEntry<ChildWithdrawalTarget>;
  /** The durable root queue (#1614). */
  readonly rootExecutionQueue?: StoreEntry<RootExecutionQueueRepository>;
  /** The reflection rollups and the anomaly reservoir (#1664), with how the test marks a tree erased beside them. */
  readonly reflectionRollup?: Omit<ReflectionRollupTarget, "name">;
  readonly costLedger?: StoreEntry<CostLedgerRepository>;
  readonly executionHistory?: StoreEntry<ExecutionHistoryRepository>;
  readonly executionLease?: StoreEntry<ExecutionLeaseRepository>;
  readonly executionAuditLog?: StoreEntry<ExecutionAuditLogRepository>;
  readonly executionRecord?: StoreEntry<ExecutionRecordRepository>;
  /** The records with the lease store of their database (#1614): a build is stamped only at a token still held. */
  readonly executionRecordLease?: StoreEntry<ExecutionRecordLeaseTarget>;
  readonly executionStream?: StoreEntry<ExecutionStreamRepository>;
  /** The online experiments and their sticky pins (#1665). */
  readonly experiment?: StoreEntry<ExperimentRepository>;
  readonly schedule?: StoreEntry<ScheduleRepository>;
  readonly executionTree?: StoreEntry<ExecutionTreeRepository>;
  readonly fencedEffect?: StoreEntry<FencedEffectTarget>;
  readonly meshRequest?: StoreEntry<MeshRequestRepository>;
  /** The A2A tasks (#807). */
  readonly a2aTask?: StoreEntry<A2ATaskRepository>;
  /** The A2A tasks' files (#859). */
  readonly a2aFile?: StoreEntry<FileRepository>;
  /** The direct A2A messages' replies (#860), with the A2A task store beside them. */
  readonly a2aDirectMessage?: StoreEntry<A2ADirectMessageStores>;
  readonly outboundCall?: StoreEntry<OutboundCallTarget>;
  readonly pausedExecution?: StoreEntry<PausedExecutionRepository>;
  readonly rateLimit?: StoreEntry<RateLimitRepository>;
}

/** A store set under test. */
export interface StoreConformanceOptions {
  /** Shown in every suite's title: "PostgreSQL". */
  readonly name: string;
  /** Before each test of a store without a reset of its own: an empty backing store. */
  reset?(): void | Promise<void>;
  readonly stores: StoreSet;
  /**
   * The fencing contracts a set with a lease store has no store of — a set of coordination stores
   * (leases, rate limits, the queue on Redis) says `["fencedEffect", "outboundCall"]`; an
   * application on these leases then lists none of them either (assembly refuses one of another
   * backend). The interleaving explorer then runs on the lease store alone (#694).
   */
  readonly without?: readonly LeftOutContract[];
  /**
   * A store of the set opts out of the atomic lease check (`LeaseCheck.WithoutDoubleChargeProtection`,
   * #543) and the caller says it knows: that store's fencing cases are skipped — never passed —
   * with "store opted out of the lease check: no double-charge protection", and the set shows
   * `gives NO double-charge protection for …`. Without it an opted-out store fails them
   * (`StoreConformanceError`). Such a store must never back payments.
   */
  readonly acceptWithoutDoubleChargeProtection?: boolean;
  /**
   * The interleaving explorer's budget (#533): how deep it searches every schedule and how many
   * seeded walks it takes over the set's fencing stores. Default: 8 steps, 200 walks of 30 steps.
   * Each count is a whole number of at least 1, else the set is refused (#799,
   * `[store-conformance.invalid-interleavings]`). A set with a fenced-effect or outbound-call store
   * runs at least depth 4, 20 walks of 16 steps, else its `store set (<name>)` case
   * `explores its fencing stores at least at the floor …` fails. `false` leaves the explorer out:
   * `interleavings (<name>)` shows one skipped case, and a set with fencing stores fails that floor
   * case — only a set of leases alone (`without` both) may turn it off.
   */
  readonly interleavings?: InterleavingOptions | false;
  /**
   * The erasure proof (#1472): the set's stores over one backing store, and a reader of its raw rows. A canary is planted in
   * every field of every record they can hold, one scope is erased and the rows are read — registered as `erasure (<name>)`.
   * Left out, the set shows one skipped case, `erasure is not proven`, never nothing (#799): a gap a report names.
   */
  readonly erasure?: ErasureContractTarget;
}

/** The target `storeConformance` hands a contract: the set's name, the store's own reset or the set's. */
function targetOf<TStore>(
  options: StoreConformanceOptions,
  store: StoreEntry<TStore>,
): ContractTarget<TStore> {
  const own = typeof store === "function" ? { instance: store } : store;
  const reset = own.reset === undefined ? options.reset?.bind(options) : own.reset.bind(own);
  const close = own.close?.bind(own);
  const capabilities: unknown = Reflect.get(own, "capabilities");
  return {
    name: options.name,
    instance: (context) => own.instance(context),
    ...(reset === undefined ? {} : { reset }),
    ...(close === undefined ? {} : { close }),
    // as given: the contract checks it (#831)
    ...(capabilities === undefined
      ? {}
      : { capabilities: capabilities as readonly StoreCapability[] }),
  };
}

/** Registers one contract's suite when the set gives its store. */
const each = <TStore>(
  options: StoreConformanceOptions,
  store: StoreEntry<TStore> | undefined,
  register: (target: ContractTarget<TStore>) => void,
): ContractTarget<TStore> | undefined => {
  if (store === undefined) return undefined;
  const target = targetOf(options, store);
  register(target);
  return target;
};

/** The reflection rollups' contract (#1664), with the entry's own way to mark a tree erased. */
function registerReflection(
  options: StoreConformanceOptions,
  entry: StoreSet["reflectionRollup"],
): void {
  if (entry === undefined) return;
  each(options, entry, (target) => {
    reflectionRollupContract({
      ...target,
      markTreeErased: (tree) => entry.markTreeErased(tree),
    });
  });
}

/** The names of the contracts a set gives a store of. */
const claimedOf = (stores: StoreSet): string[] =>
  Object.entries(stores).flatMap(([key, store]) => (store === undefined ? [] : [key]));

/** The stores of the mesh and of A2A: what another application asked for or was asked. */
function registerRemoteSides(options: StoreConformanceOptions): void {
  const { stores } = options;
  each(options, stores.meshRequest, meshRequestContract);
  each(options, stores.a2aTask, a2aTaskContract);
  each(options, stores.a2aFile, fileContract);
  each(options, stores.a2aDirectMessage, a2aDirectMessageContract);
}

/** The child queue's own contract, and what it reads of the leases beside it (#1897). */
function registerChildQueue(options: StoreConformanceOptions): void {
  each(options, options.stores.childExecutionQueue, childExecutionQueueContract);
  each(options, options.stores.childWithdrawal, childWithdrawalContract);
}

/**
 * Runs, in its own vitest file, every contract `options.stores` claims and the store set's
 * cases; throws `StoreConformanceError` for a set whose fencing contracts do not hold together.
 */
export function storeConformance(options: StoreConformanceOptions): void {
  const { stores, without = [] } = options;
  const claimed = claimedOf(stores);
  checkStoreSet({ name: options.name, claimed, without, interleavings: options.interleavings });
  each(options, stores.checkpointSaver, checkpointSaverContract);
  registerChildQueue(options);
  each(options, stores.rootExecutionQueue, rootExecutionQueueContract);
  registerReflection(options, stores.reflectionRollup);
  each(options, stores.costLedger, costLedgerContract);
  each(options, stores.executionHistory, executionHistoryContract);
  const executionLease = each(options, stores.executionLease, executionLeaseContract);
  each(options, stores.executionAuditLog, executionAuditLogContract);
  const executionRecord = each(options, stores.executionRecord, executionRecordContract);
  each(options, stores.executionRecordLease, executionRecordLeaseContract);
  each(options, stores.executionStream, executionStreamContract);
  each(options, stores.experiment, experimentContract);
  each(options, stores.schedule, scheduleContract);
  each(options, stores.executionTree, executionTreeContract);
  // the set's own suite shows an opt-out (#543): its contracts do not show it again
  const fencing = optOutOf(options, false);
  const fencedEffect = each(options, stores.fencedEffect, (target) => {
    registerFencedEffectContract(target, fencing);
  });
  registerRemoteSides(options);
  const outboundCall = each(options, stores.outboundCall, (target) => {
    registerOutboundCallContract(target, fencing);
  });
  each(options, stores.pausedExecution, pausedExecutionContract);
  each(options, stores.rateLimit, rateLimitContract);
  registerErasure(options.erasure, stores.experiment !== undefined);
  const interleavings = executionLease === undefined ? undefined : (options.interleavings ?? {});
  registerStoreSet(
    options.name,
    { executionLease, fencedEffect, outboundCall, executionRecord },
    { isAccepted: options.acceptWithoutDoubleChargeProtection === true },
    { claimed, without, interleavings },
  );
  // #799: an explorer turned off is a skipped case, never nothing
  if (executionLease !== undefined && options.interleavings === false)
    registerInterleavingsOff(options.name);
  else if (executionLease !== undefined)
    registerInterleavings(
      options.name,
      { executionLease, fencedEffect, outboundCall },
      {
        ...options.interleavings,
        isOptOutAccepted: options.acceptWithoutDoubleChargeProtection === true,
      },
    );
}
