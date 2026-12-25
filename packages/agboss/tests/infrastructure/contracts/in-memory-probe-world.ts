/** #1689, #1471: the core's in-memory stores as one world of the tree data probe and the erasure contracts. */
import { inspect } from "node:util";
import { randomIdGenerator } from "../../../src/infrastructure/clock.js";
import { InMemoryCheckpointSaver } from "../../../src/infrastructure/contracts.js";
import { InMemoryChildExecutionQueueRepository } from "../../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionStreamRepository } from "../../../src/infrastructure/execution-stream.repository.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryA2ADirectMessageRepository } from "../../../src/infrastructure/in-memory-a2a-direct-message.repository.js";
import { InMemoryA2ATaskRepository } from "../../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExperimentRepository } from "../../../src/infrastructure/in-memory-experiment.repository.js";
import { InMemoryFencedEffectRepository } from "../../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryFileRepository } from "../../../src/infrastructure/in-memory-file.repository.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryPausedExecutionRepository } from "../../../src/infrastructure/in-memory-paused-execution.repository.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import { InMemoryScheduleRepository } from "../../../src/infrastructure/in-memory-schedule.repository.js";
import { InMemoryMeshRequestRepository } from "../../../src/infrastructure/mesh-request.repository.js";
import type { ErasureContractTarget, RawRow } from "../../../src/testing/contracts/index.js";
import type { TurnStore } from "../../../src/turns/index.js";

const WHOLE = { depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity } as const;
const textOf = (value: unknown): string =>
  value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : inspect(value, WHOLE);

/** Every row the instance keeps: each map of its database, and the tables of its Turn store. */
export function inMemoryRowsOf(
  database: InMemoryDatabase,
  records: InMemoryExecutionRecordRepository,
): readonly RawRow[] {
  const rows: RawRow[] = [];
  for (const [collection, kept] of Object.entries(database) as [string, unknown][])
    if (kept instanceof Map)
      for (const [key, value] of kept as Map<unknown, unknown>)
        rows.push({ collection, cells: { key: textOf(key), value: textOf(value) } });
  const turns = Reflect.get(records, "store") as TurnStore;
  turns.onDatabase?.((file) => {
    for (const { name } of file
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all())
      for (const row of file.prepare(`SELECT * FROM "${String(name)}"`).all())
        rows.push({
          collection: String(name),
          cells: Object.fromEntries(
            Object.entries(row).map(([column, value]) => [column, textOf(value)]),
          ),
        });
  });
  return rows;
}

/** Every in-memory store of one instance over one database: what an application with no storage gets. */
export const inMemoryProbeTarget = (): ErasureContractTarget => ({
  name: "in-memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    const leases = new InMemoryExecutionLeaseRepository(storeClock, application, database);
    const records = new InMemoryExecutionRecordRepository(clock, randomIdGenerator, database);
    return {
      stores: {
        leases,
        records,
        pausedExecutions: new InMemoryPausedExecutionRepository(database),
        executionTrees: new InMemoryExecutionTreeRepository(database),
        checkpointer: new InMemoryCheckpointSaver(database),
        meshRequests: new InMemoryMeshRequestRepository(database),
        a2aTasks: new InMemoryA2ATaskRepository(database),
        a2aFiles: new InMemoryFileRepository(database),
        a2aDirectMessages: new InMemoryA2ADirectMessageRepository(database),
        executionHistory: new InMemoryExecutionHistoryRepository(database),
        childQueue: new InMemoryChildExecutionQueueRepository(clock, application, database),
        rootQueue: new InMemoryRootExecutionQueueRepository(storeClock, application, database),
        experiments: new InMemoryExperimentRepository(database),
        reflectionRollups: new InMemoryReflectionRollupRepository(database),
        executionStreams: new InMemoryExecutionStreamRepository(database),
        fencedEffects: new InMemoryFencedEffectRepository(storeClock, database, leases),
        outboundCalls: new InMemoryOutboundCallRepository(storeClock, database, leases),
        schedules: new InMemoryScheduleRepository(database, storeClock),
      },
      rawRows: () => Promise.resolve(inMemoryRowsOf(database, records)),
    };
  },
});
