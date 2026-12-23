/** #1664 AC1: the reflection rollup contract on the core's in-memory store and its SQLite one. */
import { InMemoryReflectionRollupRepository } from "../../src/infrastructure/in-memory-reflection-rollup.repository.js";
import { SqliteReflectionRollupRepository } from "../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import { reflectionRollupContract } from "../../src/testing/contracts/index.js";
import { inMemoryTarget, sqliteTarget } from "./contracts/store-kinds.js";

reflectionRollupContract(
  inMemoryTarget(({ database }) => new InMemoryReflectionRollupRepository(database)),
);

reflectionRollupContract(
  sqliteTarget(({ connection }) => new SqliteReflectionRollupRepository(connection())),
);
