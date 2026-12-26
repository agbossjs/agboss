/**
 * #1401: the application's sealing checkpointer is a checkpoint saver like any other — the published
 * sealed checkpoint saver contract runs on the core's in-memory and SQLite savers.
 */
import type { BaseCheckpointSaver } from "../../src/langchain-adapter/index.js";
import { describe } from "vitest";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { sealedCheckpointSaverContract } from "../../src/testing/contracts/index.js";
import { inMemoryTarget, sharedInMemory, sqliteTarget } from "./contracts/store-kinds.js";

describe("#1401: in-memory saver passes sealedCheckpointSaverContract", () => {
  sealedCheckpointSaverContract({
    ...inMemoryTarget<BaseCheckpointSaver>((seam) =>
      sharedInMemory(seam, "sealed-memory", () => new InMemoryCheckpointSaver()),
    ),
    name: "in-memory saver",
  });
});

describe("#1401: SQLite saver passes sealedCheckpointSaverContract", () => {
  sealedCheckpointSaverContract({
    ...sqliteTarget<BaseCheckpointSaver>(
      ({ connection }) => new SqliteCheckpointSaver(connection()),
    ),
    name: "SQLite saver",
  });
});
