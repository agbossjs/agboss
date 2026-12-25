import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import {
  executionRecordLeaseContract,
  type ExecutionRecordLeaseTarget,
} from "../../src/testing/contracts/index.js";
import {
  sharedInMemory,
  storeTargets,
  type InstanceSeam,
} from "../infrastructure/contracts/store-kinds.js";

/**
 * #1614: a build is stamped only at a token still held — the published cases over the core's records and leases, in memory and on a
 * SQLite file two connections share. Beside the build store's other tests, so the mutation shard of the resume reads them.
 */
const inMemory = (seam: InstanceSeam): ExecutionRecordLeaseTarget => ({
  records: sharedInMemory(
    seam,
    "records",
    () => new InMemoryExecutionRecordRepository(seam.clock, randomIdGenerator, seam.database),
  ),
  leases: new InMemoryExecutionLeaseRepository(seam.storeClock, seam.application, seam.database),
});

const sqlite = ({
  clock,
  storeClock,
  connection,
  application,
}: InstanceSeam): ExecutionRecordLeaseTarget => {
  const shared = connection();
  return {
    records: new SqliteExecutionRecordRepository(shared, clock, application, randomIdGenerator),
    leases: new SqliteExecutionLeaseRepository(shared, storeClock, application),
  };
};

for (const target of storeTargets(inMemory, sqlite)) executionRecordLeaseContract(target);
