import type { ErasureScope, StoreErasure } from "./execution-erasure.js";
import type { InMemoryDatabase } from "./in-memory-database.js";
import { inScopeOf } from "./in-memory-erase.js";

/**
 * The sticky pins of experiments (#1665) in an erasure: a thread's, an owner's or a tenant's assignment goes with it; the
 * experiments themselves name no person and stay.
 */
export function erasedExperimentPins(
  database: InMemoryDatabase,
  scope: ErasureScope,
): StoreErasure {
  const isIn = inScopeOf(database, scope);
  let erased = 0;
  for (const [key, pin] of [...database.experimentPins])
    if (isIn(pin)) {
      database.experimentPins.delete(key);
      erased += 1;
    }
  return {
    erased: { agboss_experiment_sticky_pins: erased },
    tombstoned: {},
    cleared: {},
    notSelected: [],
  };
}
