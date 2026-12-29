import { StoreError } from "../../src/core/error-families/store-errors.js";
import {
  Clock,
  Injectable,
  SqlitePausedExecutionRepository,
  StoreOutcomeSource,
} from "../../src/index.js";
import type { FaultStoreSet } from "../../src/testing/faults/index.js";
import { SqliteConnection } from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { seconds } from "../../src/units/index.js";
import { faultStores as sqlite } from "./sqlite.fault-stores.js";

/**
 * #1609: the SQLite set whose pause store gives up its first mark of a taken answer by a timeout of its own, once per pod: what
 * MongoDB answers while the transaction of a killed pod still holds the document's lock. Nothing was written.
 */
@Injectable({ deps: [SqliteConnection, Clock] })
class OwnTimeoutPausedExecutionRepository extends SqlitePausedExecutionRepository {
  #hasTimedOut = false;

  override markTakenByTenantIdAndPauseId(tenantId: string, pauseId: string): Promise<void> {
    if (this.#hasTimedOut) return super.markTakenByTenantIdAndPauseId(tenantId, pauseId);
    this.#hasTimedOut = true;
    return Promise.reject(
      new StoreError.CallTimeout({
        ...{ store: "OwnTimeoutPausedExecutionRepository", operation: "markTaken" },
        ...{ timeout: seconds(15), source: StoreOutcomeSource.Command },
      }),
    );
  }
}

export const faultStores: FaultStoreSet = {
  ...sqlite,
  providers: sqlite.providers.map((store) =>
    store === SqlitePausedExecutionRepository ? OwnTimeoutPausedExecutionRepository : store,
  ),
};
