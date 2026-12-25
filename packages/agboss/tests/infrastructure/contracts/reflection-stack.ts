import { applicationContextOf } from "../../../src/flow/context/application-context.js";
import type { ErasableStore } from "../../../src/infrastructure/execution-erasure.js";
import {
  InMemoryExecutionLeaseRepository,
  type ExecutionLeaseRepository,
} from "../../../src/infrastructure/execution-lease.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryReflectionRollupRepository } from "../../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import type { ReflectionRollupRepository } from "../../../src/infrastructure/reflection-rollup.repository.js";
import { SqliteExecutionLeaseRepository } from "../../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteReflectionRollupRepository } from "../../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { VirtualClock } from "../../../src/testing/clock.js";
import { storeClockOf } from "../../helpers/store-clock.js";
import { applicationOn, connectionTo, temporarySqlitePath } from "./store-kinds.js";

/** A lease store (the home of the fences and the erasure jobs) and a reflection store on one database (#1664). */
export interface Stack {
  readonly leases: ExecutionLeaseRepository;
  readonly store: ReflectionRollupRepository & ErasableStore;
}

const context = applicationContextOf({
  name: "reflection-erasure",
  version: "1.0.0",
  instanceId: "i-1",
  startedAt: new Date(0),
  profiles: ["test"],
});

export function inMemoryStack(): Stack {
  const database = new InMemoryDatabase();
  return {
    leases: new InMemoryExecutionLeaseRepository(
      storeClockOf(new VirtualClock()),
      context,
      database,
    ),
    store: new InMemoryReflectionRollupRepository(database),
  };
}

export function sqliteStack(): Stack {
  const path = temporarySqlitePath();
  const connection = connectionTo(path);
  return {
    leases: new SqliteExecutionLeaseRepository(
      connection,
      storeClockOf(new VirtualClock()),
      applicationOn(path),
    ),
    store: new SqliteReflectionRollupRepository(connection),
  };
}

export const samplesOf = async (stack: Stack, tenantId: string): Promise<readonly string[]> =>
  (await stack.store.listAnomalies({ tenantId, limit: 100 }))
    .map((sample) => sample.anomalyId)
    .sort();

export const bucketsOf = async (stack: Stack): Promise<number> =>
  (await stack.store.queryBuckets({ scope: "include-canaries" })).length;
