import { sharedTurnStore } from "../../turns/index.js";
import { mintedThreadIdsOf, type Clock, type IdGenerator, type StoreClock } from "../clock.js";
import { TurnStoreRecordRepository } from "../execution-record.repository.js";
import type { SqliteConnection } from "./sqlite-connection.js";
import { queuedSnapshotsOn } from "./sqlite-queued-snapshots.js";
import { stampGuardsOn } from "./sqlite-served-builds.js";
import { sqliteEndGuardOf } from "./sqlite-stop.js";

/** Opens the SQLite-backed `TurnStoreRecordRepository` on `connection` with its erasure and end guards. */
export function sqliteTurnRecordsOf(
  connection: SqliteConnection,
  clock: Clock,
  idGenerator: IdGenerator,
  /** The leases' clock, as the lease store has it: a build's lease token is checked by it (#1614). */
  storeClock: Pick<StoreClock, "now"> = connection.storeClock,
): TurnStoreRecordRepository {
  return new TurnStoreRecordRepository(
    // the idle-thread sweep awaits between its statements: each group is served again (#1317)
    // the migration is synchronous startup work: it waits for another process's lock (#1317)
    connection.startupWork(() =>
      sharedTurnStore(connection.database, () => clock.now(), mintedThreadIdsOf(idGenerator), {
        served: (work) => connection.serve(work),
        queuedSnapshots: () => queuedSnapshotsOn(connection.database),
        ...stampGuardsOn(connection.database, storeClock),
      }),
    ),
    // the lease rows of this file, read inside the finish's own `BEGIN IMMEDIATE` (#1341b)
    sqliteEndGuardOf(connection.database),
  );
}
