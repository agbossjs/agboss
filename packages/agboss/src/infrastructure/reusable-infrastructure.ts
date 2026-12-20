import type { Class } from "../components/injection.js";
import { unwrappedSaverOf } from "../app/compressing-checkpointer.js";
import { OrderedCheckpointSaver } from "../app/leased-checkpointer.js";
import { targetOf } from "../app/store-call-bound.js";
import type { Infrastructure } from "./contracts.js";
import { isSqliteImplementation } from "./sqlite/sqlite-connection.js";

/**
 * The parts a later app of the same test reuses as they are (`recoverApp()`, a second instance):
 * the stores of #261. The shared contracts are created per instance — their in-memory defaults
 * keep their rows in the test's one `InMemoryDatabase`, each instance with its own id — and so is
 * every SQLite implementation: its rows are in the file, each instance opens its own connection.
 */
const REUSED_PARTS = ["checkpointer", "records", "costLedger", "pausedExecutions"] as const;

/** The instances a later app of the same test reuses, by their class. */
export const reusableInfrastructure = (
  infrastructure: Infrastructure,
): ReadonlyMap<Class, unknown> =>
  new Map(
    REUSED_PARTS.flatMap((part) => {
      // the listed checkpointer itself, under the ordered one the instance reads through (#682)
      const reused = infrastructure[part];
      // …and under the proxy that bounded it: the next instance bounds it with its own clock (#928)
      const ordered = unwrappedSaverOf(reused);
      const instance = targetOf(
        ordered instanceof OrderedCheckpointSaver ? ordered.saver : ordered,
      );
      return isSqliteImplementation(instance) ? [] : [[instance.constructor as Class, instance]];
    }),
  );
