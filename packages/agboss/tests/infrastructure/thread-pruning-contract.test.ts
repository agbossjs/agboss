/** #1661: the core's record stores run the contract of the sliding window of an active thread. */
import { randomIdGenerator } from "../../src/infrastructure/clock.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { SqliteExecutionRecordRepository } from "../../src/infrastructure/sqlite/sqlite-execution-record.repository.js";
import { threadPruningContract } from "../../src/testing/contracts/index.js";
import { inMemoryTarget, sharedInMemory, sqliteTarget } from "./contracts/store-kinds.js";

threadPruningContract({
  ...inMemoryTarget((seam) =>
    sharedInMemory(
      seam,
      "records",
      () => new InMemoryExecutionRecordRepository(seam.clock, randomIdGenerator, seam.database),
    ),
  ),
  name: "in-memory",
});

threadPruningContract({
  ...sqliteTarget(
    ({ clock, connection, application }) =>
      new SqliteExecutionRecordRepository(connection(), clock, application, randomIdGenerator),
  ),
  name: "SQLite",
});
