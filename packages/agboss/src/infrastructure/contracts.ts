import type { SealKeys } from "../app/sealed-checkpointer.js";
import type { PayloadCodec } from "../storage/payload-codec.js";
import type { ActorKeyring } from "./actor-keys.js";
import { BaseCheckpointSaver } from "../langchain-adapter/checkpoints.js";
import { InMemoryCheckpointSaver } from "./in-memory-checkpoint-saver.js";
import type { Class, InjectionToken } from "../components/injection.js";
import { Clock, IdGenerator, RandomIdGenerator, RUNTIME_CLOCK, SystemClock } from "./clock.js";
import { ConsoleLogger, Logger, SilentLogger } from "./logger.js";
import { CostLedgerRepository, InMemoryCostLedgerRepository } from "./cost-ledger.repository.js";
import {
  ExecutionRecordRepository,
  InMemoryExecutionRecordRepository,
} from "./execution-record.repository.js";
import {
  ExecutionLeaseRepository,
  InMemoryExecutionLeaseRepository,
} from "./execution-lease.repository.js";
import {
  ExecutionTreeRepository,
  InMemoryExecutionTreeRepository,
} from "./execution-tree.repository.js";
import { InMemoryPausedExecutionRepository } from "./in-memory-paused-execution.repository.js";
import { PausedExecutionRepository } from "./paused-execution.repository.js";
import { InMemoryRateLimitRepository, RateLimitRepository } from "./rate-limit.repository.js";
import { InMemoryMeshRequestRepository, MeshRequestRepository } from "./mesh-request.repository.js";
import { A2ATaskRepository } from "./a2a-task.repository.js";
import { InMemoryA2ATaskRepository } from "./in-memory-a2a-task.repository.js";
import { FileRepository, InlineFileRepository } from "./file.repository.js";
import { A2ADirectMessageRepository } from "./a2a-direct-message.repository.js";
import { InMemoryA2ADirectMessageRepository } from "./in-memory-a2a-direct-message.repository.js";
import {
  ExecutionHistoryRepository,
  InMemoryExecutionHistoryRepository,
} from "./execution-history.repository.js";
import { ReflectionRollupRepository } from "./reflection-rollup.repository.js";
import { InMemoryReflectionRollupRepository } from "./in-memory-reflection-rollup.repository.js";
import { ChildExecutionQueueRepository } from "./child-execution-queue.repository.js";
import { InMemoryChildExecutionQueueRepository } from "./in-memory-child-execution-queue.repository.js";
import { RootExecutionQueueRepository } from "./root-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "./in-memory-root-execution-queue.repository.js";
import { FencedEffectRepository } from "./fenced-effect.repository.js";
import { InMemoryFencedEffectRepository } from "./in-memory-fenced-effect.repository.js";
import { ExecutionAuditLogRepository } from "./execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "./in-memory-execution-audit-log.repository.js";
import {
  ExecutionStreamRepository,
  InMemoryExecutionStreamRepository,
} from "./execution-stream.repository.js";
import { ExperimentRepository } from "./experiment.repository.js";
import { InMemoryExperimentRepository } from "./in-memory-experiment.repository.js";
import { OutboundCallRepository } from "./outbound-call.repository.js";
import { InMemoryOutboundCallRepository } from "./in-memory-outbound-call.repository.js";
import { FileRedactor, ModelImageRedactor } from "../files/file-redactor.js";
import { FileTranscriber, ModelFileTranscriber } from "../files/file-transcriber.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { InMemoryScheduleRepository } from "./in-memory-schedule.repository.js";
import { ScheduleRepository } from "./schedule.repository.js";
import { CORE_SERVICES } from "./core-services.js";

/**
 * The infrastructure an application consumes (#261, S28; the shared contracts #265): a framework
 * contract with a built-in default, one per application. Registered only in `@Application({ providers })`; the
 * implementation is found by inheritance — none listed → the default, two → ambiguous.
 */

/** Each contract with its built-in default (in memory: nothing is written to disk). */
export const INFRASTRUCTURE_DEFAULTS: ReadonlyMap<Class, Class> = new Map<Class, Class>([
  [Clock, SystemClock],
  [IdGenerator, RandomIdGenerator],
  [Logger, ConsoleLogger],
  [BaseCheckpointSaver, InMemoryCheckpointSaver],
  [ExecutionRecordRepository, InMemoryExecutionRecordRepository],
  [CostLedgerRepository, InMemoryCostLedgerRepository],
  [PausedExecutionRepository, InMemoryPausedExecutionRepository],
  [ExecutionLeaseRepository, InMemoryExecutionLeaseRepository],
  [ExecutionTreeRepository, InMemoryExecutionTreeRepository],
  [RateLimitRepository, InMemoryRateLimitRepository],
  [MeshRequestRepository, InMemoryMeshRequestRepository],
  [A2ATaskRepository, InMemoryA2ATaskRepository],
  [FileRepository, InlineFileRepository],
  [A2ADirectMessageRepository, InMemoryA2ADirectMessageRepository],
  [ExecutionHistoryRepository, InMemoryExecutionHistoryRepository],
  [ChildExecutionQueueRepository, InMemoryChildExecutionQueueRepository],
  [RootExecutionQueueRepository, InMemoryRootExecutionQueueRepository],
  [ReflectionRollupRepository, InMemoryReflectionRollupRepository],
  [FencedEffectRepository, InMemoryFencedEffectRepository],
  [ExecutionAuditLogRepository, InMemoryExecutionAuditLogRepository],
  [OutboundCallRepository, InMemoryOutboundCallRepository],
  [ExecutionStreamRepository, InMemoryExecutionStreamRepository],
  [ExperimentRepository, InMemoryExperimentRepository],
  [ScheduleRepository, InMemoryScheduleRepository],
  // #899: how a file is transcribed for a model — the built-in calls the agent's vision model
  [FileTranscriber, ModelFileTranscriber],
  // #899: how a file is redacted — the built-in calls the agent's vision model for an image's regions
  [FileRedactor, ModelImageRedactor],
]);

/**
 * The defaults of a test's application (`testWith`): the same, except that an unlisted `Logger` is
 * silent — a test reads the log through a `Logger` its application lists.
 */
export const TEST_INFRASTRUCTURE_DEFAULTS: ReadonlyMap<Class, Class> = new Map<Class, Class>([
  ...INFRASTRUCTURE_DEFAULTS,
  [Logger, SilentLogger],
]);

/** What an application's container creates when nothing listed provides it. */
export const CONTAINER_DEFAULTS: ReadonlyMap<Class, Class> = new Map<Class, Class>([
  ...INFRASTRUCTURE_DEFAULTS,
  ...CORE_SERVICES,
]);

/** The same for a test's application: an unlisted `Logger` is silent. */
export const TEST_CONTAINER_DEFAULTS: ReadonlyMap<Class, Class> = new Map<Class, Class>([
  ...TEST_INFRASTRUCTURE_DEFAULTS,
  ...CORE_SERVICES,
]);

/** Whether `cls` is `contract` or extends it. */
const extendsContract = (cls: Class, contract: Class): boolean =>
  cls === contract || Object.prototype.isPrototypeOf.call(contract.prototype, cls.prototype);

/** The infrastructure contract a class implements, if any. */
export const infrastructureContractOf = (cls: Class): Class | undefined =>
  [...INFRASTRUCTURE_DEFAULTS.keys()].find((contract) => extendsContract(cls, contract));

/**
 * The contracts whose stores are bounded (#928): every infrastructure contract but the time, the ids
 * and the log, which are no store. A set, so that a test's sabotage can empty it and show what the
 * bound is worth; nothing else changes it.
 */
export const BOUNDED_CONTRACTS = new Set<Class>(
  [...INFRASTRUCTURE_DEFAULTS.keys()].filter(
    (contract) => contract !== Clock && contract !== IdGenerator && contract !== Logger,
  ),
);

/**
 * The bounded contracts whose calls have no time limit (#1609): none, but in a pod of the fault suite that a scenario freezes. Such a
 * call waits for its answer whatever happens to its lease; what the store answers is judged like the answer of any bounded call.
 */
export const UNTIMED_CONTRACTS = new Set<Class>();

/**
 * The contracts whose stores keep rows (#1470): every infrastructure contract but the time, the ids,
 * the log and the two file transformers. A store class extending one declares its `static dataMap`.
 */
export const STORE_CONTRACTS: readonly Class[] = [...INFRASTRUCTURE_DEFAULTS.keys()].filter(
  (contract) =>
    contract !== Clock &&
    contract !== IdGenerator &&
    contract !== Logger &&
    contract !== FileTranscriber &&
    contract !== FileRedactor,
);

/** The contract of `cls` whose calls are bounded (#928); `undefined` for any other class. */
export const boundedContractOf = (cls: Class): Class | undefined => {
  const contract = infrastructureContractOf(cls);
  return contract !== undefined && BOUNDED_CONTRACTS.has(contract) ? contract : undefined;
};

/** What an application instance runs on: one instance per contract. */
export interface Infrastructure {
  /** The key an actor's anonymisation works under (#1471), the one the stores' write guards were told; none when the application names no key for it. */
  readonly actorKeyring?: ActorKeyring | undefined;
  /**
   * The keys an operator's directive is sealed with on the tree's fence row (#1529): the checkpoints' own
   * (`piiSecret`, #1401), present exactly when the checkpointer seals; none: only its masked text is kept.
   */
  readonly steerSeal?: SealKeys | undefined;
  /**
   * The application's payload codec (#1689): the compressor of `@DatabaseStorage({ compression })` and every decoder it reads
   * with (the built-in codecs, `additionalDecoders`). The root queue's payloads are compressed with it (`compress → encrypt`);
   * absent when the application names no compression and no decoder: a payload is then stored and read as it is.
   */
  readonly payloadCodec?: PayloadCodec | undefined;
  /**
   * The instance's runtime time (#262, #884): the listed `Clock`, else the system's; a test's
   * `VirtualClock`. What leases, the provider gate, rate limits and every wait read.
   */
  readonly clock: Clock;
  /**
   * The business time (#884): pause deadlines, budgets' windows, memory TTLs, history's times, what a
   * component injecting `Clock` reads. Absent = `clock` (production, `testWith`).
   */
  readonly businessClock?: Clock;
  /** The ids it mints (#313): the listed `IdGenerator`, else random; a test's sequential one. */
  readonly idGenerator: IdGenerator;
  /** Where the framework's log goes: the listed `Logger`, else `ConsoleLogger` (standard error). */
  readonly logger: Logger;
  readonly checkpointer: BaseCheckpointSaver;
  readonly records: ExecutionRecordRepository;
  readonly costLedger: CostLedgerRepository;
  readonly pausedExecutions: PausedExecutionRepository;
  readonly executionLeases: ExecutionLeaseRepository;
  readonly executionTrees: ExecutionTreeRepository;
  readonly rateLimits: RateLimitRepository;
  readonly meshRequests: MeshRequestRepository;
  /** The A2A tasks the application serves (#807): one per root execution, ever. */
  readonly a2aTasks: A2ATaskRepository;
  /** The A2A tasks' files (#859); the built-in default keeps none (they ride inline). */
  readonly a2aFiles: FileRepository;
  /** The direct A2A messages' replies (#860): `A2AReply.Message` skills, by `messageId`. */
  readonly a2aDirectMessages: A2ADirectMessageRepository;
  /** The kept root executions (#401 PR 1): written only with `retention.executionRecords`. */
  readonly executionHistory: ExecutionHistoryRepository;
  /** The children queued for any instance (#333 PR 2, `ChildPlacement.AnyWorker`). */
  readonly childQueue: ChildExecutionQueueRepository;
  /** The roots `app.enqueue` accepted, waiting for a worker (#1614, ADR-0045): durable, in `@DatabaseStorage`. */
  readonly rootQueue: RootExecutionQueueRepository;
  /** The `$0` reflection rollups and the anomaly reservoir that outlive `historyTtl` (#1664). */
  readonly reflectionRollups: ReflectionRollupRepository;
  /** The protected writes of steps (#500): their results and the scopes' marks. */
  readonly fencedEffects: FencedEffectRepository;
  /** The audit log (#501): takeovers and hand-overs, always written. */
  readonly auditLog: ExecutionAuditLogRepository;
  /** The intents of calls that leave the system (#505): recorded before each is sent. */
  readonly outboundCalls: OutboundCallRepository;
  /** The executions' streams (#1613): the timeline of each tree, readable from any instance. */
  readonly executionStreams: ExecutionStreamRepository;
  /** The online experiments and their sticky assignments (#1665, ADR-0048). */
  readonly experiments: ExperimentRepository;
  /** The schedules and the slots that fired (#1615): claimed by one instance at a time, in `@DatabaseStorage`. */
  readonly schedules: ScheduleRepository;
  /**
   * What the holders of leases take and renew them in, and their timers (the background renewal,
   * the local expiry) sleep on — a test's `leases.freeze` gate (#471); absent = `executionLeases` on
   * `clock`. Readiness pings `executionLeases` itself.
   */
  readonly leasing?: Leasing;
}

/** The lease store and clock the holders of leases use (#471). */
export interface Leasing {
  readonly repository: ExecutionLeaseRepository;
  readonly clock: Clock;
}

/** What `leasingOf` reads. */
export type LeasingParts = Pick<Infrastructure, "leasing" | "executionLeases" | "clock">;

/** The lease store and clock of an instance's lease holders. */
export const leasingOf = (infrastructure: LeasingParts): Leasing =>
  infrastructure.leasing ?? {
    repository: infrastructure.executionLeases,
    clock: infrastructure.clock,
  };

/** The infrastructure from the application's container (a listed class, else the default). */
export const infrastructureOf = (
  resolve: (contract: Class | InjectionToken<unknown>) => unknown,
): Infrastructure => ({
  clock: resolve(RUNTIME_CLOCK) as Clock,
  businessClock: resolve(Clock) as Clock,
  idGenerator: resolve(IdGenerator) as IdGenerator,
  logger: resolve(Logger) as Logger,
  // each contract resolves to an instance of a class that extends it (registrations by inheritance)
  // its latest checkpoint the one written last, whatever the wall clock did (#682)
  checkpointer: new OrderedCheckpointSaver(resolve(BaseCheckpointSaver) as BaseCheckpointSaver),
  records: resolve(ExecutionRecordRepository) as ExecutionRecordRepository,
  costLedger: resolve(CostLedgerRepository) as CostLedgerRepository,
  pausedExecutions: resolve(PausedExecutionRepository) as PausedExecutionRepository,
  executionLeases: resolve(ExecutionLeaseRepository) as ExecutionLeaseRepository,
  executionTrees: resolve(ExecutionTreeRepository) as ExecutionTreeRepository,
  rateLimits: resolve(RateLimitRepository) as RateLimitRepository,
  meshRequests: resolve(MeshRequestRepository) as MeshRequestRepository,
  a2aTasks: resolve(A2ATaskRepository) as A2ATaskRepository,
  a2aFiles: resolve(FileRepository) as FileRepository,
  a2aDirectMessages: resolve(A2ADirectMessageRepository) as A2ADirectMessageRepository,
  executionHistory: resolve(ExecutionHistoryRepository) as ExecutionHistoryRepository,
  childQueue: resolve(ChildExecutionQueueRepository) as ChildExecutionQueueRepository,
  rootQueue: resolve(RootExecutionQueueRepository) as RootExecutionQueueRepository,
  reflectionRollups: resolve(ReflectionRollupRepository) as ReflectionRollupRepository,
  fencedEffects: resolve(FencedEffectRepository) as FencedEffectRepository,
  auditLog: resolve(ExecutionAuditLogRepository) as ExecutionAuditLogRepository,
  outboundCalls: resolve(OutboundCallRepository) as OutboundCallRepository,
  executionStreams: resolve(ExecutionStreamRepository) as ExecutionStreamRepository,
  experiments: resolve(ExperimentRepository) as ExperimentRepository,
  schedules: resolve(ScheduleRepository) as ScheduleRepository,
});

export { reusableInfrastructure } from "./reusable-infrastructure.js";

export { InMemoryCheckpointSaver };

/** The business time of an instance (#884): its `businessClock`, else the one clock it has. */
export const businessClockOf = (
  infrastructure: Pick<Infrastructure, "clock" | "businessClock">,
): Clock => infrastructure.businessClock ?? infrastructure.clock;
