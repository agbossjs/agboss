/**
 * An owner's erasure and the rows only their thread ties to it, on the core's stores: a row that names no owner in a thread the
 * owner holds goes, one that names another owner stays; an execution's history goes with its tree's owner.
 */
import { describe, it } from "vitest";
import { InMemoryA2ADirectMessageRepository } from "../../src/infrastructure/in-memory-a2a-direct-message.repository.js";
import { InMemoryA2ATaskRepository } from "../../src/infrastructure/in-memory-a2a-task.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryFencedEffectRepository } from "../../src/infrastructure/in-memory-fenced-effect.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { InMemoryExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { InMemoryExecutionStreamRepository } from "../../src/infrastructure/execution-stream.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import type { ErasureContractTarget } from "../../src/testing/contracts/erasure-data.js";
import { erasureOwnerlessCases } from "../../src/testing/contracts/erasure-ownerless-cases.js";
import { sqliteErasureTarget } from "./contracts/erasure-world.js";
import { storeClockOf } from "../helpers/store-clock.js";

const inMemoryTarget: ErasureContractTarget = {
  name: "in-memory",
  world: ({ clock, storeClock, application }) => {
    const database = new InMemoryDatabase();
    const leases = new InMemoryExecutionLeaseRepository(storeClock, application, database);
    return {
      stores: {
        leases,
        a2aTasks: new InMemoryA2ATaskRepository(database),
        a2aDirectMessages: new InMemoryA2ADirectMessageRepository(database),
        fencedEffects: new InMemoryFencedEffectRepository(storeClock, database, leases),
        outboundCalls: new InMemoryOutboundCallRepository(storeClock, database, leases),
        rootQueue: new InMemoryRootExecutionQueueRepository(
          storeClockOf(clock),
          application,
          database,
        ),
        executionStreams: new InMemoryExecutionStreamRepository(database),
        executionHistory: new InMemoryExecutionHistoryRepository(database),
      },
      rawRows: () =>
        Promise.resolve(
          Object.entries({
            a2aTasks: database.a2aTasks,
            a2aDirectMessages: database.a2aDirectMessages,
            fencedEffects: database.fencedEffectResults,
            outboundCalls: database.outboundCalls,
            rootQueue: database.rootQueue,
            executionStreams: database.executionStreams,
            executionHistory: database.executionHistory,
          }).flatMap(([collection, rows]) =>
            [...rows.values()].map((row) => ({ collection, cells: { row: JSON.stringify(row) } })),
          ),
        ),
    };
  },
};

describe.each([inMemoryTarget, sqliteErasureTarget()])(
  "rows of an owner's thread ($name)",
  (target) => {
    for (const { name, run } of erasureOwnerlessCases(target)) it(name, run);
  },
);
