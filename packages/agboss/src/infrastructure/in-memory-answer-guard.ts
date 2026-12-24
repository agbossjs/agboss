import { createSqliteTurnStore, memoryStatusLog, type TurnStore } from "../turns/index.js";
import { type Clock, type IdGenerator, mintedThreadIdsOf } from "./clock.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { refusedIfErasedInMemory, refusedIfGoneInMemory } from "./in-memory-erasure-late.js";

/**
 * The turns of an in-memory record store, a pause's answer refused in the write's one step when its tree was erased or is
 * being collected (#1689 re-review, `ExecutionError.Erased`): the retention moves an answer from the pause store to this one,
 * and one that lands behind an erasure, or behind the stores' answers to the GC, would be found by nobody.
 */
const refusingAnswersOfGoneTrees = (store: TurnStore, database: InMemoryDatabase): TurnStore => ({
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

/**
 * The Turn store of an in-memory record store. Its fence rows are the in-memory lease store's: an erased tree takes no thread,
 * record or stamp (#1614), and one that is being collected no pause answer either.
 */
export const inMemoryTurnStoreOf = (
  database: InMemoryDatabase,
  clock: Clock,
  idGenerator: IdGenerator,
): TurnStore => {
  const store = createSqliteTurnStore(
    ":memory:",
    () => clock.now(),
    mintedThreadIdsOf(idGenerator),
    memoryStatusLog(database.statusTransitions, database.actors.guard),
    (tree, writer) => {
      refusedIfErasedInMemory(database, tree, writer);
    },
  );
  return refusingAnswersOfGoneTrees(store, database);
};
