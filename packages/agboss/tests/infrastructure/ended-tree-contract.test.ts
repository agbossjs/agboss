/**
 * #1661: the core's lease stores run the contract of the sweep of ended trees' lease rows: what a satellite store that
 * implements `deleteEndedTreeMetadataBefore` runs (the fence row and execution ids stay: an erasure still finds the tree).
 */
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { endedTreeMetadataContract } from "../../src/testing/contracts/index.js";
import { inMemoryTarget, sqliteTarget } from "./contracts/store-kinds.js";

endedTreeMetadataContract({
  ...inMemoryTarget(
    ({ storeClock, application, database }) =>
      new InMemoryExecutionLeaseRepository(storeClock, application, database),
  ),
  name: "in-memory",
});

endedTreeMetadataContract({
  ...sqliteTarget(
    ({ storeClock, application, connection }) =>
      new SqliteExecutionLeaseRepository(connection(), storeClock, application),
  ),
  name: "SQLite",
});
