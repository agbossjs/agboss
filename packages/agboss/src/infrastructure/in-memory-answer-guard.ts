import type { TurnStore } from "../turns/index.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { refusedIfGoneInMemory } from "./in-memory-erasure-late.js";

/**
 * The turns of an in-memory record store, a pause's answer refused in the write's one step when its tree was erased or is
 * being collected (#1689 re-review, `ExecutionError.Erased`): the retention moves an answer from the pause store to this one,
 * and one that lands behind an erasure, or behind the stores' answers to the GC, would be found by nobody.
 */
export const refusingAnswersOfGoneTrees = (
  store: TurnStore,
  database: InMemoryDatabase,
): TurnStore => ({
  ...store,
  async appendPauseAnswer(entry) {
    refusedIfGoneInMemory(database, entry, "savePauseAnswer");
    await store.appendPauseAnswer(entry);
  },
  async markNotTaken(entry) {
    refusedIfGoneInMemory(database, entry, "savePauseAnswer");
    await store.markNotTaken(entry);
  },
});
