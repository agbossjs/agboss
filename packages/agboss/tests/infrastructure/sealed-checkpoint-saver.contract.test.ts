/**
 * #1401: the application's sealing checkpointer is a checkpoint saver like any other — the published
 * contract runs on it over the core's in-memory and SQLite savers — and what its store holds is ciphertext.
 */
import type { BaseCheckpointSaver } from "../../src/langchain-adapter/index.js";
import { describe } from "vitest";
import { SealingCheckpointSaver } from "../../src/app/sealed-checkpointer.js";
import { InMemoryCheckpointSaver } from "../../src/infrastructure/in-memory-checkpoint-saver.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { checkpointSaverContract } from "../../src/testing/contracts/index.js";
import { inMemoryTarget, sharedInMemory, sqliteTarget } from "./contracts/store-kinds.js";

const KEYS = { key: "contract-key", previousKey: "contract-previous-key" };

describe("#1401: SealingCheckpointSaver over the in-memory saver passes checkpointSaverContract", () => {
  checkpointSaverContract({
    ...inMemoryTarget<BaseCheckpointSaver>(
      (seam) =>
        new SealingCheckpointSaver(
          sharedInMemory(seam, "sealed-memory", () => new InMemoryCheckpointSaver()),
          KEYS,
        ),
    ),
    name: "sealing saver over the in-memory saver",
  });
});

describe("#1401: SealingCheckpointSaver over the SQLite saver passes checkpointSaverContract", () => {
  checkpointSaverContract({
    ...sqliteTarget<BaseCheckpointSaver>(
      ({ connection }) => new SealingCheckpointSaver(new SqliteCheckpointSaver(connection()), KEYS),
    ),
    name: "sealing saver over the SQLite saver",
  });
});
