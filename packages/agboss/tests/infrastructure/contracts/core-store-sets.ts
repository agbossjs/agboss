import type { DatabaseSync } from "node:sqlite";
import { InMemoryA2ADirectMessageRepository } from "../../../src/infrastructure/in-memory-a2a-direct-message.repository.js";
import { SqliteA2ADirectMessageRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-direct-message.repository.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/contracts.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import { SqliteScheduleRepository } from "../../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { InMemoryExecutionStreamRepository } from "../../../src/infrastructure/execution-stream.repository.js";
import { InMemoryExperimentRepository } from "../../../src/infrastructure/in-memory-experiment.repository.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryMeshRequestRepository } from "../../../src/infrastructure/mesh-request.repository.js";
import { InMemoryA2ATaskRepository } from "../../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryRateLimitRepository } from "../../../src/infrastructure/rate-limit.repository.js";
import { SqliteCheckpointSaver } from "../../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { SqliteChildExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-child-execution-queue.repository.js";
import { SqliteRootExecutionQueueRepository } from "../../../src/infrastructure/sqlite/sqlite-root-execution-queue.repository.js";
import { SqliteCostLedgerRepository } from "../../../src/infrastructure/sqlite/sqlite-cost-ledger.repository.js";
import { SqliteExecutionHistoryRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-history.repository.js";
import {
  SqliteExecutionAuditLogRepository,
  SqliteExecutionLeaseRepository,
} from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { SqliteExecutionStreamRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-stream.repository.js";
import { SqliteExperimentRepository } from "../../../src/infrastructure/sqlite/sqlite-experiment.repository.js";
import { SqliteExecutionTreeRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-tree.repository.js";
import { SqliteMeshRequestRepository } from "../../../src/infrastructure/sqlite/sqlite-mesh-request.repository.js";
import { SqliteA2ATaskRepository } from "../../../src/infrastructure/sqlite/sqlite-a2a-task.repository.js";
import { SqlitePausedExecutionRepository } from "../../../src/infrastructure/sqlite/sqlite-paused-execution.repository.js";
import { SqliteRateLimitRepository } from "../../../src/infrastructure/sqlite/sqlite-rate-limit.repository.js";
import { StoreCapability, type StoreSet } from "../../../src/testing/contracts/index.js";
import { inMemoryFencedEffects, sqliteFencedEffects } from "./fenced-effect-stores.js";
import { inMemoryOutboundCalls, sqliteOutboundCalls } from "./outbound-call-stores.js";
import { inMemoryReflection, sqliteReflection } from "./reflection-targets.js";
import { inMemoryTarget, sharedInMemory, sqliteTarget } from "./store-kinds.js";

/**
 * The core's two store sets for `storeConformance` (#526 AC2): every built-in in-memory store (two
 * instances over one `InMemoryDatabase`) and every SQLite store (two connections to one temporary
 * file) — each entry a target of its kind, so a test gets a new database or file.
 */

/** Every in-memory store of the core. */
export const inMemoryStores = (): StoreSet => ({
  a2aFile: inMemoryTarget(({ database }) => new InMemoryFileRepository(database)),
  a2aTask: inMemoryTarget(({ database }) => new InMemoryA2ATaskRepository(database)),
  a2aDirectMessage: inMemoryTarget(({ database }) => ({
    messages: new InMemoryA2ADirectMessageRepository(database),
    tasks: new InMemoryA2ATaskRepository(database),
  })),
  checkpointSaver: {
    ...inMemoryTarget((seam) =>
      sharedInMemory(seam, "checkpoints", () => new InMemoryCheckpointSaver()),
    ),
    capabilities: [StoreCapability.LatestByStep],
  },
  childExecutionQueue: inMemoryTarget(
    ({ clock, application, database }) =>
      new InMemoryChildExecutionQueueRepository(clock, application, database),
  ),
  childWithdrawal: inMemoryTarget(({ clock, storeClock, application, database }) => ({
    childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
    leases: new InMemoryExecutionLeaseRepository(storeClock, application, database),
  })),
  rootExecutionQueue: {
    ...inMemoryTarget(
      ({ storeClock, application, database }) =>
        new InMemoryRootExecutionQueueRepository(storeClock, application, database),
    ),
    capabilities: [StoreCapability.WatchQueued],
  },
  reflectionRollup: inMemoryReflection(),
  costLedger: inMemoryTarget((seam) =>
    sharedInMemory(seam, "ledger", () => new InMemoryCostLedgerRepository()),
  ),
  executionHistory: inMemoryTarget(
    ({ database }) => new InMemoryExecutionHistoryRepository(database),
  ),
  executionLease: inMemoryTarget(
    ({ storeClock, application, database }) =>
      new InMemoryExecutionLeaseRepository(storeClock, application, database),
  ),
  executionAuditLog: inMemoryTarget(
    ({ database }) => new InMemoryExecutionAuditLogRepository(database),
  ),
  executionRecord: inMemoryTarget((seam) =>
    sharedInMemory(
      seam,
      "records",
      () => new InMemoryExecutionRecordRepository(seam.clock, randomIdGenerator, seam.database),
    ),
  ),
  executionRecordLease: inMemoryTarget((seam) => ({
    records: sharedInMemory(
      seam,
      "records",
      () => new InMemoryExecutionRecordRepository(seam.clock, randomIdGenerator, seam.database),
    ),
    leases: new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database),
  })),
  executionStream: inMemoryTarget(
    ({ database }) => new InMemoryExecutionStreamRepository(database),
  ),
  experiment: inMemoryTarget(({ database }) => new InMemoryExperimentRepository(database)),
  schedule: inMemoryTarget(
    ({ storeClock, database }) => new InMemoryScheduleRepository(database, storeClock),
  ),
  executionTree: inMemoryTarget(({ database }) => new InMemoryExecutionTreeRepository(database)),
  fencedEffect: inMemoryTarget(inMemoryFencedEffects(false)),
  meshRequest: inMemoryTarget(({ database }) => new InMemoryMeshRequestRepository(database)),
  outboundCall: inMemoryTarget(inMemoryOutboundCalls),
  pausedExecution: {
    ...inMemoryTarget((seam) =>
      sharedInMemory(seam, "paused", () => new InMemoryPausedExecutionRepository()),
    ),
    capabilities: [StoreCapability.WatchAnswered],
  },
  rateLimit: inMemoryTarget(
    ({ clock, application, database }) =>
      new InMemoryRateLimitRepository(clock, application, database),
  ),
});

/** Every SQLite store of the core. */
export const sqliteStores = (): StoreSet => ({
  a2aTask: sqliteTarget(({ connection }) => new SqliteA2ATaskRepository(connection())),
  a2aDirectMessage: sqliteTarget(({ connection }) => ({
    messages: new SqliteA2ADirectMessageRepository(connection()),
    tasks: new SqliteA2ATaskRepository(connection()),
  })),
  checkpointSaver: {
    ...sqliteTarget(({ connection }) => new SqliteCheckpointSaver(connection())),
    capabilities: [StoreCapability.LatestByStep],
  },
  // #1555: the file's other connections wake it (a poll of `data_version`), so its watch cases run
  childExecutionQueue: {
    ...sqliteTarget(
      ({ clock, application, connection }) =>
        new SqliteChildExecutionQueueRepository(connection(), clock, application),
    ),
    capabilities: [StoreCapability.WatchQueued],
  },
  childWithdrawal: sqliteTarget(({ clock, storeClock, application, connection }) => {
    const shared = connection();
    return {
      childQueue: new SqliteChildExecutionQueueRepository(shared, clock, application),
      leases: new SqliteExecutionLeaseRepository(shared, storeClock, application),
    };
  }),
  // the file's other connections wake it (a poll of `data_version`), so its watch cases run
  rootExecutionQueue: {
    ...sqliteTarget(
      ({ storeClock, application, connection }) =>
        new SqliteRootExecutionQueueRepository(connection(), storeClock, application),
    ),
    capabilities: [StoreCapability.WatchQueued],
  },
  reflectionRollup: sqliteReflection(),
  costLedger: sqliteTarget(({ connection }) => new SqliteCostLedgerRepository(connection())),
  executionHistory: sqliteTarget(
    ({ connection }) => new SqliteExecutionHistoryRepository(connection()),
  ),
  executionLease: sqliteTarget(
    ({ storeClock, application, connection }) =>
      new SqliteExecutionLeaseRepository(connection(), storeClock, application),
  ),
  executionAuditLog: sqliteTarget(
    ({ connection }) => new SqliteExecutionAuditLogRepository(connection()),
  ),
  executionRecord: sqliteTarget(
    ({ clock, connection, application }) =>
      new SqliteExecutionRecordRepository(connection(), clock, application, randomIdGenerator),
  ),
  executionRecordLease: sqliteTarget(({ clock, storeClock, connection, application }) => {
    const shared = connection();
    return {
      records: new SqliteExecutionRecordRepository(shared, clock, application, randomIdGenerator),
      leases: new SqliteExecutionLeaseRepository(shared, storeClock, application),
    };
  }),
  executionStream: sqliteTarget(
    ({ connection }) => new SqliteExecutionStreamRepository(connection()),
  ),
  experiment: sqliteTarget(({ connection }) => new SqliteExperimentRepository(connection())),
  schedule: sqliteTarget(
    ({ storeClock, connection }) => new SqliteScheduleRepository(connection(), storeClock),
  ),
  executionTree: sqliteTarget(({ connection }) => new SqliteExecutionTreeRepository(connection())),
  fencedEffect: sqliteTarget(sqliteFencedEffects),
  meshRequest: sqliteTarget(({ connection }) => new SqliteMeshRequestRepository(connection())),
  outboundCall: sqliteTarget(sqliteOutboundCalls),
  pausedExecution: sqliteTarget(
    ({ clock, connection }) => new SqlitePausedExecutionRepository(connection(), clock),
  ),
  rateLimit: sqliteTarget(
    ({ clock, application, connection }) =>
      new SqliteRateLimitRepository(connection(), clock, application),
  ),
});
